#!/usr/bin/env python3
"""
把本地 Telethon session 导出成 StringSession 字符串，供 Cloudflare Containers 版使用。

用法：
  python relay/export_session.py            # 打印到终端
  python relay/export_session.py --set      # 写入容器版 Worker 的 secret（需要 wrangler）

输出的字符串等价于登录凭据，等同账号密码：
  - 只粘贴到 Cloudflare Worker secret，不要提交到仓库、不要发到聊天里
  - 可用 `npx wrangler secret put TG_SESSION` 写入
"""
import argparse
import asyncio
import json
import subprocess
import sys
from pathlib import Path

from telethon import TelegramClient
from telethon.sessions import StringSession

HERE = Path(__file__).resolve().parent
CONFIG = HERE / "config.json"
SESSION = HERE / "session"


async def export():
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    client = TelegramClient(str(SESSION), int(cfg["api_id"]), cfg["api_hash"])
    await client.connect()
    if not await client.is_user_authorized():
        await client.disconnect()
        sys.exit("本地 session 未登录，请先运行 python relay/login.py send / code")
    value = StringSession.save(client.session)
    me = await client.get_me()
    await client.disconnect()
    return value, me.first_name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--set",
        action="store_true",
        help="写入容器版 Worker 的 secret TG_SESSION（--config wrangler.container.jsonc）",
    )
    args = ap.parse_args()
    value, name = asyncio.run(export())

    if args.set:
        proc = subprocess.run(
            [
                "npx", "wrangler", "secret", "put", "TG_SESSION",
                "--config", "wrangler.container.jsonc",
            ],
            input=value + "\n",
            text=True,
            cwd=str(HERE.parent),
        )
        if proc.returncode != 0:
            sys.exit("写入 secret 失败")
        print(f"✅ 已把 {name} 的登录态写入 telegram-relay-container 的 TG_SESSION")
    else:
        print(f"# {name} 的 StringSession（{len(value)} 字符）")
        print("# 写入命令: python relay/export_session.py --set")
        print("# 或: npx wrangler secret put TG_SESSION --config wrangler.container.jsonc")
        print(value)


if __name__ == "__main__":
    main()
