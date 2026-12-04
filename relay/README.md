# Telethon 用户账号中继器（源频道零权限 + 文件完整直达）

Cloudflare Workers 只能用 Bot API，Bot 不是源频道成员时 `copyMessage` 会失败，
预览页也拿不到 APK 附件本体。这个中继器复刻原项目 [Heavrnl/TelegramForwarder](https://github.com/Heavrnl/TelegramForwarder)
的机制：用 **API_ID / API_HASH 登录你的 Telegram 用户账号**监听源频道，
通过 `forward_messages` 服务端直达转发——**源频道不需要加 Bot，文件/媒体/按钮完整保留**。

## 和 Cloudflare Worker 的分工

| 通道 | 源频道权限 | 文件直达 | 延迟 | 运行环境 |
|---|---|---|---|---|
| Worker Webhook | 需 Bot 管理员 | ✅ 完整 | 实时 | Cloudflare |
| Worker 预览页轮询 | 零权限 | ⚠️ 仅直链 | ~1 分钟 | Cloudflare |
| **本中继器（Telethon）** | **零权限（用户账号在频道里即可）** | ✅ 完整 | 实时 | 本机 / VPS |

## 快速开始

```bash
# 1. 安装依赖
pip install -r relay/requirements.txt

# 2. 从 https://my.telegram.org/apps 获取 API_ID 和 API_HASH
#    然后创建配置
cp relay/config.example.json relay/config.json

# 3. 编辑 relay/config.json，填写：
#    - api_id / api_hash / phone（手机号带国家区号，如 +8613800138000）
#    - rules：源频道 -> 目标频道（可用 @username 或数字 ID）

# 4. 两步登录（验证码只在你本机输入，不经过任何聊天或日志）
python relay/login.py send            # 请求验证码
python relay/login.py code 12345     # 换成你收到的验证码
#    若账号开了两步验证：python relay/login.py code 12345 --password 你的云密码

# 5. 常驻运行
python relay/relay.py
```

验证码的送达方式取决于账号设置：`send` 命令会打印类型，例如 `SentCodeTypeApp`
表示验证码在你**已登录该账号的 Telegram 应用内**（Telegram 官方通知聊天），
不是短信；`SentCodeTypeSms` 才是短信。

session 保存在 `relay/session.session`（已 gitignore），登录一次后不用再输验证码。
登录过程的临时凭据 `relay/.auth.json` 也被 gitignore，登录成功后自动删除。

## 配置项说明

```json
{
  "api_id": "从 my.telegram.org 获取",
  "api_hash": "从 my.telegram.org 获取",
  "phone": "+86你的手机号",
  "rules": [
    {
      "name": "规则名",
      "enabled": true,
      "sources": ["@源频道", "-1001234567891"],
      "targets": ["@目标频道", "-1001234567892"]
    }
  ],
  "settings": {
    "forward_mode": "copy",
    "block_spam": true,
    "max_size_mb": 20,
    "ad_keywords": ["频道推荐", "互推", "彩票", "8T娱乐城"]
  }
}
```

- `forward_mode`:
  - `copy`（默认）→ `forward_messages`，服务端直达，保留原文件，速度快，带「转发自」标记
  - `send` → 重新发送，无转发标记，但媒体要重新上传
- `ad_keywords` / `block_spam`: 精准广告特征词拦截（忽略空格标点变形），和 Worker 的词库一致
- `max_size_mb`: 预留的大小上限配置

## 部署为常驻服务

本机直接跑适合测试；长期运行建议放 VPS 或用 systemd / pm2 / Docker 守护：

```bash
# systemd 示例
[Unit]
Description=Telegram Relayer
After=network.target

[Service]
WorkingDirectory=/path/to/Telegram-Forwarder-on-Cloudflare-Workers
ExecStart=/usr/bin/python3 relay/relay.py
Restart=always

[Install]
WantedBy=multi-user.target
```

## 安全提示

- `relay/config.json`（含手机号）和 `relay/session.session`（含登录凭据）**已 gitignore，绝不要提交**
- API_ID / API_HASH 是你的账号凭据，不要发给别人
- 用户账号转发会显示「转发自」来源；如需隐藏，用 `forward_mode: send`

## 与 Worker 同时使用

可以两边都开：Worker 负责无需用户账号的公开频道轮询和 Bot 命令，中继器负责文件完整直达。
用户账号转发和 Worker 转发是两条独立链路，避免对同一对源/目标同时开启，否则会重复。
