#!/usr/bin/env python3
"""
Cloudflare Containers 版中继器：源频道零权限 + 文件完整直达，全部跑在 Cloudflare 上。

与 relay/relay.py 的区别：
  - 登录态来自环境变量 TG_SESSION（Telethon StringSession），容器无状态、可随时重启
  - 配置来自环境变量 TG_RELAY_CONFIG（JSON），不落盘
  - 额外起一个 HTTP :8080 供 Worker / Durable Object alarm 保活与健康检查
  - 用 get_difference / iter_messages 兜底补齐容器休眠期间漏掉的消息

环境变量：
  TG_API_ID / TG_API_HASH   从 my.telegram.org 获取
  TG_SESSION                StringSession 字符串（由 relay/export_session.py 生成）
  TG_RELAY_CONFIG           规则 JSON：{"rules":[...], "settings":{...}}
  RELAY_STATE_URL           Worker 根地址（D1 进度端点）
  RELAY_STATE_TOKEN         BOT_SECRET
"""
import asyncio
import json
import logging
import os
import re
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import quote

from telethon import TelegramClient, events
from telethon.sessions import StringSession

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
log = logging.getLogger("relay-cf")

API_ID = int(os.environ["TG_API_ID"])
API_HASH = os.environ["TG_API_HASH"]
SESSION = os.environ["TG_SESSION"]
CFG = json.loads(os.environ.get("TG_RELAY_CONFIG", "{}"))
STATE_URL = os.environ.get("RELAY_STATE_URL", "").rstrip("/")
STATE_TOKEN = os.environ.get("RELAY_STATE_TOKEN", "")


def normalize(text):
    return re.sub(r"[^\w\u4e00-\u9fff]", "", (text or "").lower())


def is_ad(text, keywords):
    n = normalize(text)
    for kw in keywords:
        if kw and normalize(kw) in n:
            return kw
    return None


def http_json(method, url, payload=None):
    """进度存到 Cloudflare D1，容器磁盘是临时的，不能依赖本地文件。"""
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Content-Type": "application/json",
            "User-Agent": "telegram-forwarder-container/1.0",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode() or "{}")


def get_last_id(source):
    if not STATE_URL or not STATE_TOKEN:
        return 0
    url = f"{STATE_URL}/relay/state?token={quote(STATE_TOKEN)}&source={quote(source)}"
    try:
        return int(http_json("GET", url).get("last_id", 0)) or 0
    except Exception as e:
        log.warning("state read failed (%s): %s", source, e)
        return 0


def set_last_id(source, last_id):
    if not STATE_URL or not STATE_TOKEN:
        return
    url = f"{STATE_URL}/relay/state?token={quote(STATE_TOKEN)}"
    try:
        http_json("POST", url, {"source": source, "last_id": int(last_id)})
    except Exception as e:
        log.warning("state write failed (%s): %s", source, e)


class HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "listening": True}).encode())

    def log_message(self, *_args):
        pass


def start_health_server():
    server = ThreadingHTTPServer(("0.0.0.0", 8080), HealthHandler)
    Thread(target=server.serve_forever, daemon=True).start()
    log.info("health server on :8080")


async def main():
    settings = CFG.get("settings", {})
    keywords = settings.get("ad_keywords", [])
    block_spam = settings.get("block_spam", True)
    mode = settings.get("forward_mode", "copy")

    source_map = {}
    for rule in CFG.get("rules", []):
        if not rule.get("enabled", True):
            continue
        targets = [resolve(t) for t in rule.get("targets", [])]
        for src in rule.get("sources", []):
            sid = resolve(src)
            source_map.setdefault(sid, [])
            for t in targets:
                if t not in source_map[sid]:
                    source_map[sid].append(t)

    if not source_map:
        raise RuntimeError("TG_RELAY_CONFIG 里没有启用任何规则")

    client = TelegramClient(StringSession(SESSION), API_ID, API_HASH)
    await client.connect()
    if not await client.is_user_authorized():
        raise RuntimeError("TG_SESSION 无效或已过期，请重新导出")

    me = await client.get_me()
    log.info("用户账号已登录: %s", me.first_name)

    entities = {}
    for sid in source_map:
        try:
            entities[sid] = await client.get_entity(sid)
            log.info("源频道: %s", getattr(entities[sid], "title", sid))
        except Exception as e:
            log.error("源频道解析失败 %s: %s", sid, e)

    # 进度存 D1：容器重启/休眠后仍能接续，并补齐漏掉的消息
    # 首次（无基线）只记录当前最新 ID，不补发历史，避免上线刷屏
    async def catch_up():
        for sid, entity in entities.items():
            key = str(getattr(entity, "id", sid))
            last = get_last_id(key)
            try:
                pending = []
                async for m in client.iter_messages(entity, limit=30):
                    if last and m.id <= last:
                        break
                    pending.append(m)
                if not last:
                    newest = max((m.id for m in pending), default=0)
                    if newest:
                        set_last_id(key, newest)
                    log.info("%s 首次基线 -> %s（跳过历史）", key, newest)
                    continue
                for m in reversed(pending):
                    await forward(client, entity, m, source_map[sid], mode, keywords, block_spam)
                    set_last_id(key, m.id)
                if pending:
                    log.info("补齐 %s 漏掉的 %d 条", key, len(pending))
            except Exception as e:
                log.warning("catch_up %s failed: %s", key, e)

    @client.on(events.NewMessage(chats=list(entities.values())))
    async def handler(event):
        chat = await event.get_chat()
        keys = [event.chat_id]
        username = getattr(chat, "username", None)
        if username:
            keys.append("@" + username)
        targets = []
        for k in keys:
            for t in source_map.get(k, []):
                if t not in targets:
                    targets.append(t)
        if not targets:
            return
        await forward(client, chat, event.message, targets, mode, keywords, block_spam)
        key = str(getattr(chat, "id", event.chat_id))
        set_last_id(key, event.message.id)

    await catch_up()
    log.info("开始监听 %d 个源频道", len(entities))
    await client.run_until_disconnected()


def resolve(value):
    v = str(value).strip()
    return int(v) if re.fullmatch(r"-?\d+", v) else v


async def forward(client, source, message, targets, mode, keywords, block_spam):
    if not hasattr(message, "message"):
        return
    text = message.message or getattr(message, "caption", None) or ""
    hit = is_ad(text, keywords)
    if hit and block_spam:
        log.info("拦截广告词「%s」", hit)
        return
    for target in targets:
        try:
            if mode == "send":
                await client.send_message(target, message)
            else:
                await client.forward_messages(target, message.id, source)
            log.info("已转发 msg=%s -> %s", message.id, target)
        except Exception as e:
            log.exception("转发失败 %s: %s", target, e)


if __name__ == "__main__":
    start_health_server()
    asyncio.run(main())
