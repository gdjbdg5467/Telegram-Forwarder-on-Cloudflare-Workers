#!/usr/bin/env python3
"""
Telethon 用户账号中继器 —— 源频道零权限 + 文件完整直达。

原理：用 API_ID / API_HASH 登录你的 Telegram 用户账号（和原项目一样），
用户账号只要"订阅了源频道"就能收到消息，用 forward_messages 服务端直达
把文件/媒体/文本原样转发到目标，不需要源频道加 Bot。

用法：
  1. pip install telethon
  2. cp relay/config.example.json relay/config.json
  3. 编辑 config.json，填 api_id / api_hash / phone 和转发规则
  4. python relay/login.py send          # 请求验证码
     python relay/login.py code <验证码> # 完成登录（验证码不经过聊天/日志）
  5. python relay/relay.py               # 常驻监听

说明：
  - session 保存在 relay/session（含登录凭据，已 gitignore，切勿提交）
  - forward_mode: copy = forward_messages（服务端直达，保留文件，带"转发自"标记）
                  send = 重新发送（无转发标记，但媒体会重新上传）
  - 可同时使用 Cloudflare Worker 的轮询通道，两者用 processed 去重互不冲突
"""
import argparse
import asyncio
import json
import logging
import os
import re
import sys
from pathlib import Path

try:
    from telethon import TelegramClient, events
    from telethon.tl import types
except ImportError:
    print("缺少 telethon，请先运行: pip install telethon")
    sys.exit(1)

HERE = Path(__file__).resolve().parent
CONFIG_PATH = HERE / "config.json"
SESSION_PATH = HERE / "session"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("relay")


def load_config():
    if not CONFIG_PATH.exists():
        print(f"找不到 {CONFIG_PATH}，请先 cp relay/config.example.json relay/config.json 并填写")
        sys.exit(1)
    with CONFIG_PATH.open(encoding="utf-8") as f:
        cfg = json.load(f)
    for key in ("api_id", "api_hash", "phone"):
        value = str(cfg.get(key, ""))
        if not value or "YOUR_" in value:
            hint = "（手机号要带国家区号，例如 +8613800138000）" if key == "phone" else ""
            print(f"config.json 里的 {key} 还没填{hint}")
            sys.exit(1)
    phone = str(cfg["phone"])
    if not re.fullmatch(r"\+\d{8,15}", phone):
        print(f"config.json 里的 phone 格式不对: {phone!r}")
        print("  需要带国家区号的纯数字，例如 +8613800138000")
        sys.exit(1)
    return cfg


def normalize(text: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fff]", "", (text or "").lower())


def is_ad(text: str, keywords: list[str]) -> str | None:
    n = normalize(text)
    for kw in keywords:
        if kw and normalize(kw) in n:
            return kw
    return None


def resolve_chat_id(value):
    v = str(value).strip()
    if re.fullmatch(r"-?\d+", v):
        return int(v)
    return v


async def build_client(cfg):
    client = TelegramClient(
        str(SESSION_PATH),
        int(cfg["api_id"]),
        cfg["api_hash"],
    )
    return client


async def login(cfg):
    client = await build_client(cfg)
    await client.start(phone=cfg["phone"])
    me = await client.get_me()
    print(f"✅ 登录成功: {me.first_name} (@{getattr(me, 'username', '-')})")
    print(f"   session 已保存到 {SESSION_PATH}.session，之后运行不需要再登录")
    await client.disconnect()


def message_text(event):
    msg = event.message
    if not hasattr(msg, "message"):
        return ""
    return (msg.message or getattr(msg, "caption", None) or "")


async def forward_one(client, source_event, target, mode):
    from_chat = source_event.chat_id
    msg_id = source_event.message.id
    if mode == "send":
        # 重新发送：无"转发自"标记，但媒体重新上传
        await client.send_message(target, source_event.message)
    else:
        # 服务端直达：保留原文件，速度最快（默认）
        await client.forward_messages(target, msg_id, from_chat)


async def run(cfg):
    settings = cfg.get("settings", {})
    mode = settings.get("forward_mode", "copy")
    keywords = settings.get("ad_keywords", [])
    block_spam = settings.get("block_spam", True)
    max_mb = settings.get("max_size_mb", 20)
    rules = [r for r in cfg.get("rules", []) if r.get("enabled", True)]

    # 构建 source -> [targets] 映射
    source_map = {}
    for rule in rules:
        targets = [resolve_chat_id(t) for t in rule.get("targets", [])]
        for src in rule.get("sources", []):
            sid = resolve_chat_id(src)
            source_map.setdefault(sid, [])
            for t in targets:
                if t not in source_map[sid]:
                    source_map[sid].append(t)

    if not source_map:
        print("config.json 里没有启用任何转发规则")
        sys.exit(1)

    client = await build_client(cfg)
    await client.start(phone=cfg["phone"])
    me = await client.get_me()
    log.info("用户账号已登录: %s", me.first_name)

    # 解析源频道实体，确保用户账号能访问
    resolved = {}
    for sid in source_map:
        try:
            entity = await client.get_entity(sid)
            resolved[sid] = entity
            log.info("源频道解析成功: %s -> %s", sid, getattr(entity, "title", sid))
        except Exception as e:
            log.error("源频道解析失败 %s: %s", sid, e)

    @client.on(events.NewMessage(chats=list(resolved.values())))
    async def handler(event):
        chat = await event.get_chat()
        sid = event.chat_id
        try:
            # 用 chat_id 或其 username 匹配规则
            keys = [sid]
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

            text = message_text(event)
            ad_hit = is_ad(text, keywords)
            if ad_hit and block_spam:
                log.info("拦截广告词「%s」: %s", ad_hit, text[:50])
                return

            # 媒体组（相册）：等一小会儿拿齐再转发
            if event.message.grouped_id:
                await asyncio.sleep(0.5)

            for target in targets:
                await forward_one(client, event, target, mode)
                log.info("已转发 msg=%s -> %s", event.message.id, target)
        except Exception as e:
            log.exception("转发失败: %s", e)

    log.info("开始监听 %d 个源频道，转发模式=%s", len(resolved), mode)
    await client.run_until_disconnected()


def main():
    parser = argparse.ArgumentParser(description="Telethon 用户账号中继器")
    parser.add_argument("--login", action="store_true", help="仅登录并保存 session")
    args = parser.parse_args()

    cfg = load_config()
    if args.login:
        asyncio.run(login(cfg))
    else:
        asyncio.run(run(cfg))


if __name__ == "__main__":
    main()
