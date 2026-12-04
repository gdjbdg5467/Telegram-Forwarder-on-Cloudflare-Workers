#!/usr/bin/env python3
"""
一次性用户账号中继（为 GitHub Actions 设计）：全云端、免费、无需常开机器。

每次运行：
  1. 从 Cloudflare Worker 的 D1 读取每个源频道上次处理到的消息 ID
  2. Telethon 用 StringSession 登录用户账号，拉取之后的新消息
  3. 广告特征词过滤
  4. forward_messages 服务端直达（APK/图片/视频/按钮完整保留，源频道零权限）
  5. 把新的进度写回 D1

环境变量：
  TG_API_ID / TG_API_HASH    my.telegram.org
  TG_SESSION                 StringSession 字符串（GitHub Secret）
  TG_RELAY_CONFIG            规则 JSON
  RELAY_STATE_URL            Worker 根地址，例如 https://xxx.workers.dev
  RELAY_STATE_TOKEN          BOT_SECRET（GitHub Secret）
  RELAY_BOOTSTRAP=1          首次运行只建立基线、不补发历史（防刷屏）
"""
import asyncio
import json
import os
import re
import urllib.request
from urllib.parse import quote

from telethon import TelegramClient
from telethon.sessions import StringSession

API_ID = int(os.environ["TG_API_ID"])
API_HASH = os.environ["TG_API_HASH"]
SESSION = os.environ["TG_SESSION"]
STATE_URL = os.environ["RELAY_STATE_URL"].rstrip("/")
STATE_TOKEN = os.environ["RELAY_STATE_TOKEN"]
CFG = json.loads(os.environ.get("TG_RELAY_CONFIG", "{}"))
BOOTSTRAP = os.environ.get("RELAY_BOOTSTRAP", "") == "1"

MAX_PER_SOURCE = 30


def http_json(method, url, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Content-Type": "application/json",
            "User-Agent": "telegram-forwarder-relay/1.0",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode())


def get_state(source):
    url = f"{STATE_URL}/relay/state?token={quote(STATE_TOKEN)}&source={quote(source)}"
    try:
        return int(http_json("GET", url).get("last_id", 0)) or 0
    except Exception as e:
        print(f"  state read failed ({source}): {e}")
        return 0


def put_state(source, last_id):
    url = f"{STATE_URL}/relay/state?token={quote(STATE_TOKEN)}"
    try:
        http_json("POST", url, {"source": source, "last_id": last_id})
    except Exception as e:
        print(f"  state write failed ({source}): {e}")


def normalize(text):
    return re.sub(r"[^\w\u4e00-\u9fff]", "", (text or "").lower())


def is_ad(text, keywords):
    n = normalize(text)
    for kw in keywords:
        if kw and normalize(kw) in n:
            return kw
    return None


def resolve(value):
    v = str(value).strip()
    return int(v) if re.fullmatch(r"-?\d+", v) else v


def build_source_map():
    mapping = {}
    for rule in CFG.get("rules", []):
        if not rule.get("enabled", True):
            continue
        targets = [resolve(t) for t in rule.get("targets", [])]
        for src in rule.get("sources", []):
            key = str(src)
            mapping.setdefault(key, [])
            for t in targets:
                if t not in mapping[key]:
                    mapping[key].append(t)
    return mapping


async def main():
    settings = CFG.get("settings", {})
    keywords = settings.get("ad_keywords", [])
    block_spam = settings.get("block_spam", True)
    source_map = build_source_map()
    if not source_map:
        raise RuntimeError("TG_RELAY_CONFIG 里没有启用任何规则")

    client = TelegramClient(StringSession(SESSION), API_ID, API_HASH)
    await client.connect()
    if not await client.is_user_authorized():
        raise RuntimeError("TG_SESSION 无效，请重新导出")
    me = await client.get_me()
    print(f"logged in as {me.first_name} (@{getattr(me, 'username', '-')})")

    total = 0
    for source_key, targets in source_map.items():
        entity = await client.get_entity(resolve(source_key))
        sid = str(getattr(entity, "id", source_key))
        last = get_state(sid)

        # 收集新消息（按 ID 升序）
        pending = []
        async for msg in client.iter_messages(entity, min_id=last, reverse=True):
            pending.append(msg)
            if len(pending) >= MAX_PER_SOURCE:
                break

        if not pending:
            print(f"{sid}: no new messages")
            continue

        newest = pending[-1].id
        if BOOTSTRAP:
            put_state(sid, newest)
            print(f"{sid}: bootstrap baseline -> {newest} (skipped {len(pending)} historical)")
            continue

        sent = 0
        for msg in pending:
            # 服务消息（成员加入、频道改名等）没有 text/caption，也不该转发
            if not hasattr(msg, "message"):
                continue
            text = msg.message or getattr(msg, "caption", None) or ""
            hit = is_ad(text, keywords)
            if hit and block_spam:
                print(f"  [{sid}/{msg.id}] blocked ad keyword: {hit}")
                continue
            for target in targets:
                try:
                    await client.forward_messages(target, msg.id, entity)
                    sent += 1
                except Exception as e:
                    print(f"  [{sid}/{msg.id}] forward to {target} failed: {e}")
        put_state(sid, newest)
        total += sent
        print(f"{sid}: {len(pending)} new, {sent} forwarded, baseline -> {newest}")

    await client.disconnect()
    print(f"done. total forwarded = {total}")


if __name__ == "__main__":
    asyncio.run(main())
