#!/usr/bin/env python3
"""
两步式登录工具（验证码不经过任何聊天/日志）。

  python relay/login.py send          # 第 1 步：向 Telegram 请求验证码
  python relay/login.py code 12345    # 第 2 步：输入你手机上收到的验证码

若账号开启了两步验证：
  python relay/login.py code 12345 --password 你的云密码
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path

from telethon import TelegramClient
from telethon.errors import SessionPasswordNeededError

HERE = Path(__file__).resolve().parent
CONFIG = HERE / "config.json"
AUTH = HERE / ".auth.json"
SESSION = HERE / "session"


def load_cfg():
    if not CONFIG.exists():
        sys.exit(f"找不到 {CONFIG}")
    with CONFIG.open(encoding="utf-8") as f:
        return json.load(f)


def client_of(cfg):
    return TelegramClient(str(SESSION), int(cfg["api_id"]), cfg["api_hash"])


async def send(cfg):
    c = client_of(cfg)
    await c.connect()
    if await c.is_user_authorized():
        me = await c.get_me()
        print(f"已经登录过了: {me.first_name} (@{getattr(me, 'username', '-')})")
        await c.disconnect()
        return
    sent = await c.send_code_request(cfg["phone"])
    AUTH.write_text(
        json.dumps({"phone": cfg["phone"], "phone_code_hash": sent.phone_code_hash}),
        encoding="utf-8",
    )
    kind = type(sent.type).__name__
    print(f"✅ 验证码已请求，类型: {kind}")
    print("   短信/Telegram 应用内通知 / 语音，取决于该账号设置")
    print("   现在运行: python relay/login.py code <你收到的验证码>")
    await c.disconnect()


async def verify(cfg, code, password):
    if not AUTH.exists():
        sys.exit("请先运行: python relay/login.py send")
    data = json.loads(AUTH.read_text(encoding="utf-8"))
    c = client_of(cfg)
    await c.connect()
    try:
        await c.sign_in(
            phone=data["phone"],
            code=str(code).strip(),
            phone_code_hash=data["phone_code_hash"],
        )
    except SessionPasswordNeededError:
        if not password:
            await c.disconnect()
            sys.exit("该账号开启了两步验证，请加 --password <云密码> 重试")
        await c.sign_in(password=password)
    me = await c.get_me()
    print(f"✅ 登录成功: {me.first_name} (@{getattr(me, 'username', '-')})")
    print(f"   session 已保存到 {SESSION}.session")
    print("   现在可运行: python relay/relay.py")
    AUTH.unlink(missing_ok=True)
    await c.disconnect()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["send", "code"])
    ap.add_argument("code", nargs="?")
    ap.add_argument("--password")
    args = ap.parse_args()
    cfg = load_cfg()
    if args.action == "send":
        asyncio.run(send(cfg))
    else:
        if not args.code:
            sys.exit("用法: python relay/login.py code <验证码>")
        asyncio.run(verify(cfg, args.code, args.password))


if __name__ == "__main__":
    main()
