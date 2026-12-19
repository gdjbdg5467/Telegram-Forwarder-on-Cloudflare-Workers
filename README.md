# Telegram Forwarder on Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/gdjbdg5467/Telegram-Forwarder-on-Cloudflare-Workers)

把 [Heavrnl/TelegramForwarder](https://github.com/Heavrnl/TelegramForwarder) 的**转发规则模型与 Bot 交互**移植到 Cloudflare Workers，部署方式参考 [pupilcc/telegram-watchdog](https://github.com/pupilcc/telegram-watchdog)（Hono + Grammy + D1 + Webhook），并移植了该项目的 **AI 垃圾信息检测 + 自动白名单** 机制。

> 按需求**移除了 RSS 订阅 / RSS 输出、多平台推送、AI 内容处理（翻译/总结/去重）**，只保留 Telegram 内部转发；AI 垃圾检测保留并改为使用 Cloudflare Workers AI。

> ✅ **当前生产方案：Worker 预览页轮询**（Cron 每分钟抓取公开频道预览页），零权限、纯 Cloudflare、约 1 分钟延迟。源频道不需要加 Bot；文本/链接/图片/视频可完整转发，APK 在正文带公开下载直链时可重传至最高 50 MB（流式 multipart），否则明确标注「附件未随转发」。详见下方「源频道零权限转发」章节。

> 💡 **要让源频道零权限 + APK 等文件完整直达**：见 [`relay/`](relay/README.md) —— 用 API_ID / API_HASH 登录用户账号（复刻原项目 Telethon 机制），服务端 `forward_messages` 直达，源频道不用加 Bot。
>
> ☁️ **想连中继器也全部跑在 Cloudflare 上**：见 [`cf-container/`](cf-container/README.md)（Cloudflare Containers + Durable Object 保活）。注意 **Containers 仅 Workers Paid 计划可用**；普通 Worker 因运行时模型限制跑不了 Telethon 的 MTProto 长连接。
>
> 🆓 **备选（当前未启用）**：[`relay/ACTIONS.md`](relay/ACTIONS.md) 的 GitHub Actions 一次性 Telethon 任务，全云端免费、文件完整直达，但 schedule 最细 5 分钟且高峰排队（实际 5–15 分钟），延迟不可接受，已停用并改用预览页轮询。workflow 与文档保留作备选。

## 🚀 一键安装到 Cloudflare

### 方式 A：Deploy to Cloudflare 按钮（推荐）

点 README 顶部的 **Deploy to Cloudflare** 按钮，Cloudflare 会自动：

1. Fork 本仓库到你的 GitHub / GitLab
2. 读取 `wrangler.jsonc` 并**自动创建 D1 数据库、回填 database_id**
3. 通过 Workers Builds 构建部署（部署脚本会自动执行 `wrangler d1 migrations apply DB --remote` 建表）
4. 在配置页让你填 `BOT_TOKEN` / `BOT_SECRET` / `LLM_KEY` / `ADMIN_UID`（每项都有说明）

部署完成后还需两步：

```bash
# 1. 把 Webhook 指向你的 Worker（BOT_SECRET 与 Worker secret 保持一致）
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://<你的worker域名>/webhook","secret_token":"<BOT_SECRET>","allowed_updates":["message","channel_post","callback_query"]}'

# 2. 注册命令菜单（可选）
#    在 Telegram 私聊发 /help 可查看全部命令
```

### 方式 B：本地命令行脚本

```bash
git clone https://github.com/gdjbdg5467/Telegram-Forwarder-on-Cloudflare-Workers.git
cd Telegram-Forwarder-on-Cloudflare-Workers
npm install
npx wrangler login                       # 或用 CF_API_TOKEN 环境变量
BOT_TOKEN=你的BotToken ADMIN_UID=你的TelegramID npm run setup
```

`npm run setup` 会自动完成：**D1 建库建表 → 生成 `wrangler.jsonc` → 部署 Worker → 写入 secrets → 注册 Webhook 与命令菜单**。可选环境变量：`BOT_SECRET`（不传自动生成）、`LLM_KEY`、`WORKER_NAME`、`DB_NAME`、`SKIP_WEBHOOK=1`。

> 仓库里的 `wrangler.jsonc` 只含占位符（`YOUR_*`），Cloudflare 按钮会自动替换账号 ID 和数据库 ID；方式 B 的脚本会在本地生成真实配置。真实 ID 不会进入仓库。

## 当前部署状态（示例，已脱敏）

> 下列为参考配置；账号 ID、邮箱、Bot ID 等敏感值已用占位符替换。真实值由 `npm run setup` 自动生成在本机 `wrangler.jsonc`。

| 项目 | 值 |
|---|---|
| Cloudflare 账号 | `<YOUR_CLOUDFLARE_ACCOUNT_ID>` |
| Worker | `telegram-forwarder-cf` |
| Worker 地址 | `https://<worker-name>.<subdomain>.workers.dev` |
| D1 数据库 | `telegram-forwarder` / `<YOUR_D1_DATABASE_ID>` |
| 远程表 | `rules`、`user_trust`、`settings`、`chats`、`processed`（已建好） |
| 已配置 secrets | `BOT_TOKEN`、`BOT_SECRET`、`LLM_KEY` |
| Telegram Bot | @<YOUR_BOT_USERNAME>（ID `<YOUR_BOT_ID>`） |
| 管理员 | `ADMIN_UID = <YOUR_TELEGRAM_ID>`（已绑定，`/claim` 自动失效） |
| Webhook | 已注册 → `https://<worker-name>.<subdomain>.workers.dev/webhook`，`allowed_updates = message / channel_post / callback_query` |
| Bot 命令菜单 | 已通过 `setMyCommands` 注册 54 条命令（含 `/diag`、`/poll`、`/sync`） |
| 当前规则 | `#4 示例资源频道 → 示例目标频道`（源 `-1001234567891` @example_source）、`#5 示例模块更新频道 → 示例目标频道`（源 `-1001234567893`）、`#6 示例网盘资源频道 → Bot + 示例目标频道`（源 `-1001234567894` @example_cloud，目标 `<YOUR_TELEGRAM_ID>` + `<TARGET_CHANNEL_ID>`）。均为无关键词、50MB 媒体闸门、AI 检测开启 |
| 源频道权限 | **三个源频道 Bot 都不是成员**（`sendChatAction` 返回 `bot is not a member`），全部改走「公开预览页轮询」通道，无需给源频道加 Bot；详见下方「源频道零权限转发」 |
| Cron / 轮询 | `triggers.crons = ["* * * * *"]` 每分钟抓取公开频道预览页；首次只建立基线不补发历史。`GET /poll?token=<BOT_SECRET>` 可手动同步，`?replay=1` 回退基线复测 |
| 当前 Worker 版本 | `95abf0d4-6210-4ed1-973c-52d60e3c835f` |
| AI 服务 | Cloudflare Workers AI，`@cf/ibm-granite/granite-4.0-h-micro` |
| 健康端点 | `GET /` → `Telegram Forwarder on Cloudflare Workers: OK` |
| 状态端点 | `GET /status?token=<BOT_SECRET>` → 绑定、Bot Token、AI、管理员状态 |
| 自检端点 | `GET /aitest?token=<BOT_SECRET>[&text=...]` → 返回 AI 判定 |
| 建表端点 | `GET /init?token=<BOT_SECRET>` |

`BOT_SECRET`（webhook 口令 + `/claim` 口令 + 自检端点口令）已通过 `wrangler secret put` 写入 Worker，**不再保存在代码库任何文件中**。本地开发时自行生成随机值填入 `.dev.vars`，并确保 `setWebhook` 的 `secret_token` 与之一致。

> 安全说明：README、`.dev.vars.example` 以及 `.wrangler/` 下的临时验证脚本中的明文凭据已全部清理。重新配置时需同步更新 Worker secret 与 Telegram `setWebhook` 的 `secret_token`；若这些值曾出现在公开仓库，应轮换 `BOT_SECRET` 与 Bot Token。

`LLM_KEY` 是为本项目单独创建的**最小权限令牌** `telegram-forwarder-ai`，策略仅 `Workers AI Read`，作用域限定在该账号，无法读取/修改 Workers、D1 等其它资源。主账号令牌没有写进 Worker。

### 已完成：Telegram 接入与端到端验证

`BOT_TOKEN` 已通过 Cloudflare API 写入 Worker secret（**未写进代码库任何文件**），Webhook 已注册。实测结果：

| 验证项 | 结果 |
|---|---|
| `getMe` | `@<YOUR_BOT_USERNAME>`，有效 |
| `setWebhook` | `Webhook was set` |
| `getWebhookInfo` | URL 正确，`pending_update_count = 0`，无 `last_error_*` |
| `/status` | `botTokenConfigured: true`、`aiConfigured: true`、`d1Bound: true`、`adminUid: <YOUR_TELEGRAM_ID>` |
| `/aitest` 广告样本 | 广告词原词/加空格变形 → `SPAM: 命中广告特征词「…」`；正常软件推荐 → `CLEAN` |
| 伪造 `channel_post` 推送到 `/webhook` | 正确口令 → `200`；错误口令 → `401`（secret 校验生效） |
| `sendMessage` 给管理员 | 部署完成通知已送达（message_id 12） |
| `setMyCommands` | 55 条命令注册成功（含 `/diag`、`/poll`、`/sync`、`/adkw`） |
| `/bind` 中文频道名 | 按名称解析成功；重复绑定给出「已存在相同的转发规则」提示；`forward_origin` 可登记新频道 |
| `/settings` 内联菜单 | 主设置 / 媒体设置 / 其他设置 / AI 设置，`callback_query` 切换后配置正确落库 |
| 全量命令与导入导出 | `/help` `/switch` `/list_rule` `/add_regex` `/export_keyword` `/export_replace` `/import_*` `/changelog` 等全部 200 |
| 伪造源频道 `channel_post` | 200 且 `processed` 表写入去重记录；真实频道消息持续被 webhook 处理 |
| Worker 运行日志 | 无 `Delivery failed` / `BotError` / 实体解析错误 |

> ⚠️ **必须处理隐私模式**：该 Bot 的 `can_read_all_group_messages = false`。在普通群里它只能收到斜杠命令、回复和 @提及，**收不到普通群消息**，转发不会触发。二选一：
> 1. 把 Bot 设为群/频道**管理员**（推荐，频道必须这么做；@example_cloud 已确认为 administrator）；
> 2. 到 @BotFather 执行 `/setprivacy` → 选择 @<YOUR_BOT_USERNAME> → `Disable`，然后把 Bot 移出群再重新拉入才会生效。

### ✅ 源频道零权限转发（公开预览页轮询，18:10 新增）

你要求的「源频道不加 Bot、只有目标频道需要 Bot 管理员」现在已实现。原项目靠 Telethon 用户账号监听；Workers 跑不了 MTProto，但**公开频道**有 `https://t.me/s/<username>` 预览页，可用 Cron 定时抓取补齐，完全不需要源频道给 Bot 任何权限。

**双通道架构**：

| 通道 | 触发方式 | 适用源 | 特点 |
|---|---|---|---|
| Webhook（实时） | Telegram 推送 `channel_post` | Bot 是管理员的群组/频道 | 实时、`copyMessage` 无损保留媒体与按钮 |
| 预览页轮询（Cron） | 每分钟抓 `t.me/s/<username>` | **Bot 非成员的公开频道** | 源频道零权限；约 1 分钟延迟；媒体按直链重新下载上传 |

两条通道共用 `processed` 表去重：之后若给源频道加了 Bot，实时通道先命中，轮询自动跳过同一条消息，不会双发。

**实测结果**：

| 用例 | 结果 |
|---|---|
| 小 APK（4.9 MB） | 自动转发到目标频道，从 GitHub Release 直链下载后 `sendDocument` 完整重传 ✅ |
| 25.9 MB APK | 调大 `media.maxSizeMB` 后用定长流式 multipart 完整重传，目标频道收到真实 APK 文件 ✅ |
| Cron 自动运行 | `processed` 由 Cron 在手动调用之前写入；日志 `outcome: ok` / `exceptions: []` ✅ |
| 上线后补投 | 源频道刚发的新帖一次性追上，去重后无重复 |

**能还原什么**：正文（换行、链接、Unicode 实体）、图片（预览页 `cdn*.telesco.pe` 直链下载后重传）、视频（预览页带 token 的 `mp4` 直链）、附件（正文中的 GitHub Release 等公开下载直链，最高 50 MB）、附件名与大小、原帖链接；关键词 / 正则 / 替换 / 扩展名 / 大小闸门 / AI 检测全部复用同一套规则配置。

**大文件说明（参考 HX-CF-Drive）**：Telegram 普通 Bot API 的 `multipart/form-data` 上传上限是 **50 MB**，`getFile` 下载上限是 **20 MB**，按 HTTP URL 发送文件限制更小（约 20 MB，且 `sendDocument` 通常只支持 PDF/ZIP）。HX-CF-Drive 用 19 MiB 分片 + 私有频道清单实现网盘式大文件存储，但这套机制**不能凭空拿到 Telegram 预览页里只显示文件名/大小的 APK 本体**。本项目借鉴它的「定长流式 multipart」写法：对正文里有公开下载直链的文档，Worker 用 `FixedLengthStream` 边下载边推给 Telegram，不缓冲整文件，上限为 50 MB。超过 50 MB 或没有公开直链的附件，仍只能标注「附件未随转发」；要完整保留这类消息，必须走实时 `copyMessage`（源频道加 Bot）或用户账号中继。

**代价与边界**：约 1 分钟延迟；预览页只保留最近约 20 条，长时间停机可能漏消息；相册、投票、原生 inline 按钮、受保护内容无法还原。

**媒体支持情况**：

| 类型 | 轮询通道能否转发 | 说明 |
|---|---|---|
| 文本 / 链接 | ✅ | 完整保留 |
| 图片 | ✅ | 预览页给 `cdn*.telesco.pe` 直链，下载后重新上传（上限 10 MB） |
| 视频 | ✅ | 预览页给 `<video src="...mp4?token=...">` 直链，抓取后立刻使用（token 有时效）；受 20 MB 闸门约束 |
| 文档 / APK | ⚠️ | 正文带 `/releases/download/` 或 `.apk` 等真实下载直链时可重传，最高 50 MB（定长流式 multipart）；否则明确标注「附件未随转发」，不会猜测下载错误文件 |
| 语音 / 视频笔记 / 贴纸 / 相册 / 投票 / inline 按钮 | ❌ | 预览页不提供可下载内容 |

预览页的 `document_wrap` 的 `href` 只指向帖子本身而非文件二进制，所以「只挂在 Telegram 消息上、正文没给下载地址」的附件（例如某些合辑频道的 APK）拿不到本体。此时消息里会明确写「📎 附件未随转发：文件名（大小）（无公开下载直链，点原帖获取）」，不会伪装成已转发的文件。要完整保留这类附件，请给源频道加 Bot 管理员走实时 `copyMessage` 通道。

私有频道 / 群组没有公开预览页，仍需把 Bot 设为管理员走实时通道。首次运行只写基线不补发历史，避免上线刷屏。

**自助工具**：

- `/diag` —— 列出每个源的 Bot 权限、已处理数、轮询基线与心跳（判断 Cron 是否在跑）
- `/poll` / `/sync` —— 立即手动同步一次
- `GET /poll?token=<BOT_SECRET>` —— HTTP 手动同步，返回逐源 JSON 报告
- `GET /poll?token=<BOT_SECRET>&replay=1` —— 回退基线复测最近一条（已处理的仍会被去重）

<details>
<summary>历史排查记录（17:20，「必须加 Bot」的旧结论已被上面的轮询方案取代）</summary>

当时 `processed` 表 93 条全部来自旧源 `-1001234567894`（规则 #1），两个新源 0 条；`getChatMember` 返回 `member list is inaccessible`；伪造 `channel_post` 自检能命中规则 #4 并成功投递，证明过滤链与转发本身正常，唯一缺口是 Telegram 未推送源频道消息。后续用 `sendChatAction` 复测，三个源频道均明确返回 `Forbidden: bot is not a member of the channel chat`。

</details>

**关于 15:32 那两条「示例资源频道」消息**：核查预览页与频道历史后确认，`#FuckDevicePolicy` 那条原文是 `@example_modules/11890`（12/03 20:06 UTC），11 小时 23 分后才以**频道自身名义、无转发标记**出现在目标频道 `example_target/1151`；`@example_source` 在 07:20–07:40 UTC 没有任何发帖（当天三条在 08:50 / 08:52 / 08:59 UTC），其全历史 10–37 也没有这两条内容；`processed` 表当时两个新源 0 条。也就是说那两条不是这套 Worker 转发的，而是外部（另一个 bot / 人工复制）搬过去的旧消息。现在轮询通道已让真正的自动转发生效。

### 本次改造：全量对齐 TelegramForwarder（15:35）

- **规则模型**：关键词改为「普通/正则 × 黑/白」四象限（对齐原项目 `keywords` 表的 `is_regex` / `is_blacklist`）；四种过滤模式与名单反转严格按 `utils/common.py::check_keywords` 实现；新增 `add_mode`（关键字添加模式）、`is_replace`（替换模式开关）、`message_mode`（Markdown/HTML）、`is_preview`（开/关/跟随原消息）、自定义模板 `{name}` `{id}` `{time}` `{original_link}`、媒体设置全项、`enable_sync` 规则同步。
- **Bot 交互**：`/settings` 改为 **inline keyboard 菜单**（主设置 / 媒体设置 / 其他设置 / AI 设置），支持点击切换、复制规则、选择同步目标、删除规则；新增 `/switch`、`/list_rule`、`/delete_rule`、`/copy_rule`、`/add_regex`、`/add_all`、`/add_regex_all`、`/remove_keyword_by_id`、`/remove_all_keyword`、`/clear_all_*`、`/copy_*`、`/replace_all`、`/export_*`、`/import_*`、`/changelog` 等原项目全量命令。
- **按聊天名称绑定**（本次报错的根因）：原项目用 Telethon 用户账号遍历 `iter_dialogs()` 按名称匹配，Bot API 没有该能力。新增 D1 `chats` 表作为聊天索引：Bot 每收到消息就登记 ID/标题；规则里出现过的聊天由 `getChat` 补齐；**把某频道任意一条消息转发给 Bot 私聊即可登记它的中文名**，之后 `/bind 示例分享频道` 就能用。不再报 `chat not found`。
- **`/bind` 语义对齐原项目**：每次新建一条「源 → 目标」规则，相同组合已存在时回复「已存在相同的转发规则……如需修改请使用 /settings」；并拒绝源=目标的自绑定（防转发循环）。`/addtarget` 仍保留「在源聊天里追加目标」语义。
- **`/setrule` 兼容原项目字段名**：可直接提交 `forward_mode`、`add_mode`、`is_replace`、`max_media_size`、`enable_media_type_filter`、`media_allow_text` 等，自动映射到内部字段。
- 修复 `/template` 的 `Unsupported start tag "json"` 500 错误（HTML 转义）、`/id` 的 MarkdownV2 解析失败（改纯文本）；频道内命令回复统一私发管理员。

### 收尾修复与最终验证

- **补齐 `callback_query`**：Webhook 原先只允许 `message` / `channel_post`，真实 Telegram 点击 `/settings`、`/switch` 的内联按钮根本不会送达 Worker。已重新 `setWebhook` 加入 `callback_query`，实测 `/settings` 与 `st:*` 回调全部 200。
- **修复失效的活动规则**：`settings.active_rule:<YOUR_TELEGRAM_ID>` 曾指向已删除的 #1，导致管理员私聊里的 `/add`、`/settings`、`/export_keyword` 全部找不到规则。已指向有效的 #5，并在 `contextRule` 增加「回退到首条规则」兜底，避免以后删规则再次出现同样问题。
- **修复 `parseMode` 被静默覆盖**：`parseRule` 原先无条件把 `parseMode` 改成 `MarkdownV2`，使显式保存的纯文本 `""` 只要被读取一次就丢失，源文本里的 `. - ( )` 等字符会触发实体解析失败。现改为仅当配置未显式声明 `parseMode` 时才按 `messageMode` 派生；两条生产规则已恢复为一致的纯文本配置。
- **增加 Bot 全局错误边界**：过期按钮导致的 `answerCallbackQuery` 失败不再让 Webhook 返回 500 并被 Telegram 反复重投，错误仍完整写入日志。
- **确认导出文件链路**：`/export_keyword` 在 Workers 环境下通过 `InputFile` + `sendDocument` 真实发出 `.txt`（webhook 200、运行日志无异常）；验证后已清空临时关键词并精确还原规则配置，前后仅关键词字段发生预期变化。
- **验证结果**：`npm run check` 通过，`npm run test` 65 项断言全部通过，Worker 运行日志无 `Bot handler error` / `Delivery failed` / 实体解析错误。

### 精准广告拦截（替代无差别 AI 判定）

原先的提示词把「商业广告/未经允许的推广」都算垃圾，会把正常的软件/模块推荐一并拦掉。现在改为**广告特征词精准拦截**：

- **第一层（硬匹配）**：词库命中即判 `SPAM`，不调用 AI。归一化忽略大小写、空格与标点，所以 `8T 娱乐 城`、`互 推｜频道 推荐` 都能命中。
- **第二层（AI 变形识别）**：未硬命中时才调 AI，提示词只列广告特征词，并明确要求「软件/模块介绍、更新日志、下载链接、技术教程一律 CLEAN，不确定时放行」。
- **默认词库**（17 个，含你给的 5 个）：频道推荐、互推、快搜、彩票、8T娱乐城、娱乐城、博彩、百家乐、老虎机、棋牌游戏、注册送、返水、加群领、推广群、互换群、涨粉、刷粉。
- **自助管理**：`/adkw list` 查看；`/adkw add 词1,词2` 添加；`/adkw del 词` 删除；`/adkw reset` 恢复默认。词库存 D1 `settings.ad_keywords`，Webhook 与轮询两条通道实时共用。
- **实测样例**：`全频道互推，快搜推广，彩票8T娱乐城…` → `SPAM: 命中广告特征词「互推」`；`8T 娱乐 城 - 注册即送` → `SPAM: 命中广告特征词「8T娱乐城」`；`#MultiRoute 模块：… 更新日志…` → `CLEAN`。

## 已实现功能

| 功能 | 说明 |
|---|---|
| 多源转发 | 一条规则可绑定多个源聊天、多个目标聊天；可同时运行多条规则 |
| **聊天内绑定** | 在目标聊天发 `/bind <源>`（新建规则），或在源聊天发 `/addtarget <目标>`（追加目标）；参数支持 数字ID / @username / t.me 链接 / **中文频道名** / `me` |
| **四类关键词** | 普通黑 / 普通白 / 正则黑 / 正则白，独立存储；`/add` 按「当前关键字添加模式」决定黑白，`/add_regex` 添加正则 |
| **四种过滤模式** | 仅黑名单 / 仅白名单 / 先黑后白 / 先白后黑，加反转黑名单 / 反转白名单（语义与 `check_keywords` 一致） |
| **/settings 内联菜单** | 主设置（启用规则、添加模式、过滤模式、替换模式、消息格式、预览、原始发送者/链接/时间、反转名单、同步开关）、媒体设置（类型/扩展名/大小/超限提醒/放行文本）、其他设置（清空、复制、删除、同步目标）、AI 设置 |
| 正则匹配与替换 | `regexMatch` 准入正则；`replacements` 顺序执行，支持 `.*` 全文替换；`/replace` 自动开启替换模式 |
| 内容修改 | 正则替换、去链接/提及、前后缀、原项目风格模板 `{name}` `{id}` `{time}` `{original_link}` |
| 规则同步 | 开启后对当前规则的改动自动同步到选定规则（除启用状态与同步开关） |
| 导入导出 | `/export_keyword` `/export_replace` 发送 .txt 文件；发送文件并在 caption 写 `/import_keyword` 等即导入 |
| 媒体过滤 | 类型（photo/video/document/audio/voice…）、扩展名黑白名单、大小、超限提醒、放行文本 |
| **媒体大小控制** | 统一识别媒体并判定大小，默认 20 MB，`MAX_SIZE_MB` 全局或按规则覆盖；轮询通道的公开直链文档可按规则调到最高 50 MB（Bot API multipart 上限） |
| **AI 垃圾信息检测** | 移植 telegram-watchdog：内置提示词、SPAM/CLEAN 判定、告警转发、自动白名单、手动信任管理 |
| 管理员绑定 | 当前已固定 `ADMIN_UID=<YOUR_TELEGRAM_ID>`；留空时 `/claim <BOT_SECRET>` 自助绑定 |

> **重要差异**：原项目使用 Telethon 用户账号监听，无需 Bot 进群。Cloudflare Workers 无法维持 MTProto 长连接，因此本实现使用 Telegram Bot API：需要把 Bot 加入源群/源频道并给予读取全部消息的权限（频道必须是管理员；群组需管理员或关闭隐私模式）。转发本身使用 `copyMessage`，不受"禁止转发/复制"限制，也不会重新上传媒体文件。

## 技术栈

- Hono（路由）+ Grammy（Telegram Bot API Webhook）
- Cloudflare D1（转发规则、用户信任度、设置、消息去重）
- Cloudflare Workers AI（OpenAI 兼容 `/v1/chat/completions`，用 `fetch` 直接调用，无 Node SDK）
- `@typesafe-ai/sdk`（可选，`SPAM_PROVIDER=jev`）
- TypeScript，Worker 入口 `src/index.ts`

## 从零重新部署（换账号时）

```bash
npm install
npx wrangler d1 create telegram-forwarder          # 把 database_id 填进 wrangler.jsonc
# 填 account_id / vars，并设置 secrets
npx wrangler secret put BOT_TOKEN
npx wrangler secret put BOT_SECRET
npx wrangler secret put LLM_KEY
npm run db:remote                                  # 或访问 /init?token=<BOT_SECRET>
npm run deploy
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<Worker域名>/webhook&secret_token=<BOT_SECRET>"
```

配置说明：

| 变量 | 位置 | 说明 |
|---|---|---|
| `ADMIN_UID` | `vars` | 管理员数字 ID；留空则用 `/claim` 绑定（推荐） |
| `ADMIN_GID` | `vars` | 可选，管理群 ID；垃圾告警转发到这里，留空则发给管理员私聊 |
| `MAX_SIZE_MB` | `vars` | 默认 20 |
| `SPAM_PROVIDER` | `vars` | `llm`（默认）或 `jev` |
| `LLM_API` | `vars` | OpenAI 兼容 Base URL；当前为 `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1` |
| `LLM_MODEL` | `vars` | 当前为 `@cf/ibm-granite/granite-4.0-h-micro` |
| `BOT_TOKEN` | secret | @BotFather 获取 |
| `BOT_SECRET` | secret | webhook / `/init` / `/aitest` / `/claim` 校验口令 |
| `LLM_KEY` | secret | 有 `Workers AI Read` 权限的 Cloudflare API Token；或 OpenAI Key |
| `JEV_KEY` | secret | 仅 `jev` 模式需要 |

**改用 OpenAI / 其它兼容接口**：把 `LLM_API` 改回 `https://api.openai.com/v1`、`LLM_MODEL` 改成 `gpt-4o-mini`、`LLM_KEY` 换成对应 API Key 后重新 `npm run deploy` 即可，代码无需改动。未配置密钥时 AI 检测会**自动跳过（fail-open）**，消息按其它过滤规则正常转发。

日志排错：`CLOUDFLARE_API_TOKEN=<token> npx wrangler tail telegram-forwarder-cf`。

## 快速使用（推荐：在聊天里直接操作）

当前有两条生产规则，目标都是 `-1001234567892`（频道「示例目标频道」@example_target），Bot 在该目标频道已是管理员，具备发帖与删帖权限：

| 规则 | 源聊天 | 说明 |
|---|---|---|
| `#4 示例资源频道 → 示例目标频道` | `-1001234567891`（@example_source） | 纯文本格式、无关键词、20MB 闸门、AI 检测开启 |
| `#5 示例模块更新频道 → 示例目标频道` | `-1001234567893` | 同上；也是当前管理员私聊与频道的活动规则 |
| `#6 示例网盘资源频道 → Bot + 示例目标频道` | `-1001234567894`（@example_cloud，Bot 是管理员） | **当前唯一实际能收到消息的规则**，目标同时为 Bot 私聊与 @example_target 频道；配置与 #5 一致 |

> 历史核查：全量对齐前能正常转发的是规则 #1（源 `-1001234567894`，93 条处理记录，14:58–16:16）。该规则后来消失，此后旧源又发了 51 条消息但无规则匹配；#4 / #5 的两个源**从未有过成功转发记录**。因此「之前能转发」不是因为旧版规则模型更厉害，而是因为那条规则的源频道 Bot 有管理员权限。2026-12-04 17:20 已按「规则实现不动」原则补回等效规则 #6（代码与 #4/#5 均未改动）；18:10 又新增公开预览页轮询通道，三个源在 Bot 完全不是成员的情况下都能自动转发，无需再给源频道加 Bot。

用 `/switch` 可切换当前要编辑的规则。如需改回私聊或多个目标：在源聊天发 `/addtarget @其它目标` 追加，或用 `/setrule <ID> {"targets":["<YOUR_TELEGRAM_ID>"]}`。

### 1. 在聊天里绑定，支持中文频道名

| 发送位置 | 命令 | 效果 |
|---|---|---|
| **目标**聊天里 | `/bind https://t.me/tgnews` | 当前聊天 = 目标，参数 = 源；**新建一条规则** |
| **目标**聊天里 | `/bind 示例分享频道` | 按中文名称解析（原项目 `iter_dialogs()` 等价实现） |
| **源**聊天里 | `/addtarget @my_target` | 当前聊天 = 源，参数 = 目标；追加到当前规则 |

- 参数支持 数字 ID / `@username` / `t.me` 链接 / **聊天名称** / `me`，多个用逗号分隔
- **用中文名之前先让 Bot 认识这个聊天**（二选一）：
  1. 把该频道**任意一条消息转发给 Bot 私聊** → Bot 自动登记名称与 ID（推荐，Bot 无需进该频道）；
  2. 把 Bot 加进该频道并设为管理员，发一条消息后即登记。
- D1 `chats` 表保存 `chat_id ↔ name`；规则里出现过的聊天会由 `getChat` 自动补进索引
- 相同「源 → 目标」组合重复绑定时，回复「已存在相同的转发规则……如需修改请使用 /settings 命令」
- 源与目标相同会拒绝（防止转发循环）
- 在**频道**里发命令时，回复私发到管理员，不会在频道公开刷屏

### 2. /settings 内联菜单（对齐原项目）

发 `/settings`（或 `/s`）会列出规则，点进规则后是按钮菜单，点击即切换并立即保存：

| 菜单 | 可切换项 |
|---|---|
| 主设置 | 应用当前规则、是否启用规则、当前关键字添加模式、过滤模式、附带发送者名称和 ID 过滤、替换模式、消息格式、预览模式、原始发送者/链接/时间、反转黑名单/白名单、同步到其他规则 |
| 媒体设置 | 媒体类型过滤、要屏蔽的媒体类型（多选）、大小过滤与限制（1~200MB）、超限提醒、扩展名过滤与黑白模式、常见扩展名多选、放行文本 |
| 其他设置 | 清空关键字/替换规则、复制其它规则设置、删除规则、选择同步目标规则 |
| AI 设置 | AI 垃圾检测开关、是否拦截垃圾消息 |

另有 `/switch`（`/sw`）用按钮切换「当前聊天正在管理的规则」，`/use <ID>` 直接指定。

### 3. 全量命令（对齐 README 命令列表）

```text
【基础】 /start /help(/h) /changelog(/cl)
【绑定】 /bind(/b) /addtarget(/at) /settings(/s) [规则ID] /switch(/sw) /use <ID>
【规则】 /list_rule(/lr) /rules /delete_rule(/dr) <ID...> /copy_rule(/cr) <源ID> [目标ID]
        /newrule /rule /setrule /template /enablerule /delrule /id
【关键字】 /add(/a) /add_regex(/ar) /add_all(/aa) /add_regex_all(/ara) /add_white(/aw)
          /list_keyword(/lk) /remove_keyword(/rk) /remove_keyword_by_id(/rkbi)
          /remove_all_keyword(/rak) /clear_all_keywords(/cak)
          /clear_all_keywords_regex(/cakr) /copy_keywords(/ck)
          /copy_keywords_regex(/ckr) /filtermode(/fm) /invert
【替换】 /replace(/r) /replace_all(/ra) /list_replace(/lrp) /remove_replace(/rr)
        /clear_all_replace(/car) /copy_replace(/crp)
【导入导出】 /export_keyword(/ek) /export_replace(/er)
             /import_keyword(/ik) /import_regex_keyword(/irk) /import_replace(/ir)
             （发送 .txt 文件，caption 里写命令；导出格式：关键字「词 1/0」、替换「正则<TAB>内容」）
【AI 检测】 /aitest /aiconfig /adkw /trust /untrust /trustlist /deltrust
【诊断】   /diag(/check) 列出各源 Bot 权限、已处理数、轮询基线与心跳、Webhook 状态
【轮询】   /poll(/sync) 立即同步公开频道；/poll?token=<BOT_SECRET> 为 HTTP 手动入口
```

- `/add` 加到哪份名单由**当前关键字添加模式**决定（`/settings` 里切换，默认黑名单），`/add_white` 强制白名单
- `/add_regex` / `/add_all` / `/replace_all` / `/remove_all_keyword` 等语义与原项目一致
- `/list_keyword` 输出带 ID，可用 `/remove_keyword_by_id 1 3` 精确删除
- `/copy_rule` 复制全部设置（关键字、正则、替换、媒体、模板等）；开启同步后当前规则的改动会自动同步到目标规则

| `/filtermode` 参数 | 含义 |
|---|---|
| `blacklist` | 仅黑名单（默认） |
| `whitelist` | 仅白名单 |
| `blacklist_first` | 先黑后白 |
| `whitelist_first` | 先白后黑 |
| `off` | 关闭组合模式，退回旧版单层 `keywordMode/keywords` |

### 4. 传统方式（仍可用）

```text
/newrule 示例目标频道 -1001234567894 -1009876543210   # 完整
/newrule 示例目标频道 -1001234567894                  # 目标=当前聊天
/newrule -1001234567894                              # 目标=当前聊天，名称自动
/rules  /rule [ID]  /template  /id
/setrule 1 {"media":{"maxSizeMB":10}}
/setrule 1 {"forward_mode":"whitelist","is_replace":true,"max_media_size":10}
/enablerule 1 0   /delrule 1   /use 2
```

`/setrule` 支持**局部更新**，也可直接使用原项目字段名（`forward_mode`、`add_mode`、`is_replace`、`is_preview`、`message_mode`、`is_original_sender`、`max_media_size`、`media_allow_text` 等）。

### 5. 源聊天需要的权限（二选一）

- **公开频道**：什么都不用做。Bot 不是成员也能通过预览页轮询转发（约 1 分钟延迟）。只要 `/bind` 时能查到 `@username` 并登记进 `chats` 表即可。
- **私有频道 / 群组 / 想要实时无损**：把 Bot 设为**管理员**（频道），或设为管理员 / 在 @BotFather 关闭隐私模式（普通群）。此时 Telegram 会推送 `channel_post`，走 `copyMessage` 实时通道。
- 加进群后发 `/id` 可拿到聊天 ID。用 `/diag` 可以查看每个源当前走哪条通道、轮询心跳是否正常。

## 原项目规则模型的落地范围

**已照搬**：四类关键词（普通/正则 × 黑/白）、四种组合过滤模式、名单反转、关键字添加模式、替换模式与 `.*` 全文替换、媒体类型/扩展名/大小/超限提醒/放行文本、原始发送者/链接/时间与自定义模板、消息格式与预览三态、启用开关、同步规则、按聊天名称绑定、规则选择（应用当前规则）、`/settings` 内联菜单、全量命令与导入导出。

**无法照搬**（Cloudflare Workers + Bot API 的硬限制，不是遗漏）：

| 原项目设置 | 原因 |
|---|---|
| 处理模式「编辑原消息」 | Bot API 不能改别人发的消息 |
| 转发模式「用户模式」 | Workers 无法维持 MTProto 用户会话；**公开频道已用预览页轮询部分等效**（零权限但有约 1 分钟延迟与媒体有损） |
| 延时处理 / 删除原始消息 / 评论区直达按钮 | 需要用户账号或 Bot 无对应 API |
| 链接转发（发消息链接即转发） | Bot 无法读取任意聊天历史消息；预览页轮询只能覆盖公开频道最近约 20 条 |
| UFB 联动、RSS、Apprise 推送 | 按需求剔除 |
| AI 处理（翻译/总结/去重/定时总结） | 按你的要求剔除，只保留 watchdog 的垃圾检测 |

## 规则配置示例

发送 `/setrule 1 <下面的 JSON>`：

```json
{
  "filterMode": "blacklist_first",
  "addMode": "blacklist",
  "blackKeywords": ["广告", "推广"],
  "whiteKeywords": ["AI", "开源", "Cloudflare"],
  "blackRegexKeywords": ["加群\\d+"],
  "whiteRegexKeywords": [],
  "invertBlacklist": false,
  "invertWhitelist": false,
  "includeSenderInKeyword": false,
  "isReplace": true,
  "messageMode": "Markdown",
  "previewMode": "follow",
  "regexMatch": "(AI|开源|Cloudflare)",
  "replacements": [
    { "pattern": "\\*\\*", "replacement": "", "flags": "g" }
  ],
  "removeLinks": false,
  "prepend": "📰 新资讯",
  "showSender": true,
  "showSourceLink": true,
  "showTime": true,
  "userinfoTemplate": "**{name}** ({id})",
  "timeTemplate": "{time}",
  "originalLinkTemplate": "原始连接：{original_link}",
  "enableSync": false,
  "syncRuleIds": [],
  "media": {
    "typeFilter": true,
    "typeMode": "blacklist",
    "types": ["sticker", "video_note"],
    "extFilter": true,
    "extMode": "blacklist",
    "extensions": ["exe", "scr", "bat"],
    "sizeFilter": true,
    "maxSizeMB": 20,
    "strictSizeCheck": true,
    "oversizeAction": "textonly",
    "notifyBlocked": true
  },
  "ai": {
    "enabled": true,
    "blockSpam": true,
    "notifyAdmin": true,
    "systemPrompt": ""
  }
}
```

关键字段：

- `filterMode`：`blacklist`（默认）/ `whitelist` / `blacklist_first` / `whitelist_first` / `off`；也接受原项目 `forward_mode` 的 `blacklist_then_whitelist` 等枚举
- `addMode`：`blacklist`（默认）/ `whitelist`，决定 `/add`、`/add_regex` 加到哪份名单
- 四象限名单：`blackKeywords` / `whiteKeywords` / `blackRegexKeywords` / `whiteRegexKeywords`；正则项按 `re.search` 语义匹配，非法正则自动跳过
- `invertBlacklist` / `invertWhitelist`：原项目语义 —— 反转黑名单只在「仅白/先白后黑」里作为**第二重白名单**；反转白名单只在「仅黑/先黑后白」里作为**第二重黑名单**
- `keywordMode` / `keywords`：旧版单层配置，`filterMode=off` 时生效；其它模式下并入对应名单，老规则不失效
- `isReplace`：替换模式总开关，默认关；`/replace` 会自动开启
- `messageMode`：`Markdown`（默认）/ `HTML`；`previewMode`：`follow`（默认，跟随原消息）/ `on` / `off`
- `userinfoTemplate` / `timeTemplate` / `originalLinkTemplate`：支持 `{name}` `{id}` `{time}` `{date}` `{source}` `{sender}` `{original_link}`
- `regexMatch`：非空时消息必须匹配该正则才会转发
- `replacements`：按顺序执行的 `{pattern, replacement, flags}`，`.*` 表示全文替换
- `media.maxSizeMB`：**大小闸门**，单位 MB，0 表示不限制；默认 20；`media.sizeFilter=false` 可整体关闭
- `media.oversizeAction`：`drop` 丢弃整条 / `textonly` 只转发文字；`media.notifyBlocked` 对应「超限时发送提醒」
- `enableSync` + `syncRuleIds`：开启后当前规则的配置改动自动同步到目标规则
- `ai.enabled`：是否对该规则启用 AI 垃圾检测，默认 `true`
- `ai.blockSpam`：`true` 判定为垃圾就不转发；`false` 只告警后仍转发
- `ai.notifyAdmin`：垃圾消息转发到管理群/管理员并附告警
- `ai.systemPrompt`：自定义 System Prompt，留空用内置提示词

**原项目字段名可直接用**：`forward_mode` `add_mode` `is_replace` `is_preview` `message_mode` `is_filter_user_info` `enable_reverse_blacklist` `enable_reverse_whitelist` `is_original_sender` `is_original_time` `is_original_link` `enable_media_type_filter` `enable_media_size_filter` `max_media_size` `enable_extension_filter` `extension_filter_mode` `media_allow_text` `is_send_over_media_size_message` `enable_sync` `userinfo_template` `time_template` `original_link_template`。完整默认值用 `/template` 查看。

## AI 垃圾信息检测

移植自 telegram-watchdog（`src/llm/prompt.ts`、`src/llm/client.ts`、`src/bot/middleware.ts`、`src/db/trust.ts`、`src/config.ts`），适配为转发流程中的一个过滤阶段。

### 检测流程

```text
消息到达 → 去重 → 四类关键词/组合过滤 → 正则准入 → 替换规则 → 媒体过滤(含 20MB) → AI 检测 → 信息模板 → 转发到目标
                                              │
                        ┌─────────────────────┴─────────────────────┐
                        │ 白名单用户 / 管理员 / 纯媒体无文字 / 未配置密钥 → 跳过
                        │ AI 调用失败 → fail-open（放行，记录日志）
                        │ CLEAN → 连续通过 +1 → 满 3 次自动加白 → 放行
                        │ SPAM:原因 → 记录垃圾 → 告警转发 → 拦截（或按配置放行）
                        └─────────────────────────────────────────────┘
```

- **过滤顺序**：AI 放在媒体过滤之后，已被规则拦截的消息不会浪费 AI 额度。
- **内置提示词**：与原项目一致，要求 AI 只回复 `SPAM:原因` 或 `CLEAN`，不确定时倾向 `CLEAN`。
- **两种服务**：`llm`（默认，任意 OpenAI 兼容 `/chat/completions`，`temperature=0.3`）与 `jev`（TypeSafe Jev，垃圾概率 ≥ 0.85 判 SPAM）。
- **Workers AI**：当前配置使用账号自带的 Workers AI，Granite 4.0 Micro 单次约 0.08 神经元，走免费额度，无需第三方 Key。实测正常消息 → `CLEAN`、广告 → `SPAM:...`。
- **自动白名单**：连续 3 次通过检测且从未被标记为垃圾 → 自动加入白名单，之后跳过 AI 检测。自动加白时会通知管理员。
- **失败开放**：API 超时（15 秒）、报错、密钥缺失时一律放行并记录日志，不会误伤正常消息。
- **信任记录**：D1 表 `user_trust` 保存 `trust_status`（new / trusted / monitoring）、连续通过次数、累计垃圾次数、加白时间与来源。

### 管理命令

```text
/claim <BOT_SECRET>                # 首次绑定管理员（仅 ADMIN_UID 为空时）
/aitest 加群领福利 https://xxx      # 测试 AI 判定结果
/aiconfig                          # 查看服务 / 模型 / 密钥配置状态
/trust 123456789                   # 手动加白
/untrust 123456789                 # 移出白名单，重新监控
/trustlist                         # 查看白名单
/deltrust 123456789                # 删除信任记录
/id  (/getid)                      # 查看用户 ID / 聊天 ID
```

> watchdog 原版通过回复转发消息来 `/trust`（依赖 `message_mappings` 表）。本实现是频道/群组转发，转发后原始发送者信息会被隐藏，因此改为直接按用户 ID 管理，语义等价且更可靠。

## 媒体与大小控制逻辑

1. 识别消息中的媒体类型：优先 `animation` → `video_note` → `photo` → `video` → `voice` → `audio` → `document` → `sticker`。
2. 类型 / 扩展名黑白名单（扩展名只对 document 有效）。
3. 大小判定：使用更新里携带的 `file_size`；若为 0 且开启 `strictSizeCheck`，调用 `getFile` 获取真实大小；超过 `maxSizeMB` 即视为拦截。
4. 拦截后按 `oversizeAction` 处理：`drop` 整条丢弃；`textonly` 保留文字（用 `sendMessage` 单独发送）。
5. 实时 Webhook 通道允许的媒体用 `copyMessage` 转发，保留原媒体、不重新上传，因此不受 50 MB 上传限制影响。
6. 轮询通道的文档直链用 `FixedLengthStream` 边下载边 multipart 上传，最高 50 MB；图片 ≤10 MB，视频 ≤20 MB。无公开下载直链时只标注附件信息。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 填入 BOT_TOKEN / BOT_SECRET / LLM_KEY
npm run db:local
npm run dev
```

Webhook 必须是公网 HTTPS，本地可用 `cloudflared tunnel --url http://localhost:8787` 暴露后再 `setWebhook`。

验证：`npm run check`（类型检查）、`npm run test`（72 项逻辑断言，含四类关键词、组合模式与反转语义、原项目字段别名、模板变量、媒体闸门、`parseMode` 纯文本保留、预览页解析 / 大小换算 / 下载直链、广告特征词变形匹配与误杀防护、大文件 20–50 MB 边界）、`npx wrangler deploy --dry-run`（构建）。

## 已知限制

- 公开频道无需 Bot 权限，可通过预览页轮询监听；私有频道 / 群组仍需 Bot 在源聊天中（或设为管理员）。
- 预览页轮询约 1 分钟延迟，只覆盖公开频道最近约 20 条；相册、投票、原生按钮、受保护内容、无外链附件无法无损还原，会退化为「文本 + 附件名/大小 + 原帖链接」。
- Bot API 的 `copyMessage` 只能改 caption，不能替换媒体本身；轮询通道的媒体是重新下载后上传，受 `maxSizeMB` 闸门（公开直链文档最高 50 MB）与 Workers 请求时限约束。
- 文件大小判定依赖 `file_size`；极端情况下 `getFile` 也可能拿不到大小，此时会放行（日志会记录）。
- 正则与 AI 调用都在 Workers 请求时限内执行；AI 超时 15 秒后放行。
- 已按需求移除 RSS 与多平台推送；保留每分钟一次的公开频道预览页轮询 Cron（非 RSS）。
- D1 的 `db.exec()` 会按换行拆分 SQL，因此建表语句逐条 `prepare().run()` 执行，不要用多行字符串一次性 `exec`。
- 频道帖子没有 `from` 字段，因此频道内的 AI 垃圾检测会因拿不到发送者 ID 而跳过（群/私聊正常）；频道命令上下文本身视为可信（只有管理员能发帖），但 `/delrule`、`/use` 等敏感命令仍要求 `ADMIN_UID`。
- 按聊天名称绑定依赖 D1 `chats` 索引：Bot 没见过的频道需先转发一条消息给 Bot 私聊，或把 Bot 加进该频道；Bot API 无法像 Telethon 那样枚举用户账号的全部对话。
- `/settings` 菜单已实现 inline keyboard；频道里发的命令回复会私发管理员，因此「应用当前规则」会同时绑定到该规则的源与目标聊天。
- `/settings` 的 callback 按钮只认管理员（`ADMIN_UID`）；非管理员点击会被忽略。

## 目录结构

```text
src/index.ts       Worker 入口、Webhook、Cron scheduled、/init、/status、/aitest、/poll
src/bot.ts         Bot 全量命令、聊天名称绑定、/settings、规则同步、转发主流程、AI 检测阶段、/diag、/poll
src/poll.ts        源频道零权限通道：抓预览页 → 复用过滤链 → Bot 重新投递（媒体重传、20MB 闸门）
src/preview.ts     公开频道预览页 HTML 解析（正文 / 图片直链 / 附件名与大小 / 下载直链）
src/settings.ts    /settings 内联菜单文本、按钮与设置项切换
src/ai.ts          检测提示词、Workers AI / LLM / Jev 调用、白名单配置
src/trust.ts       D1 用户信任度读写
src/filters.ts     四类关键词 / 四种过滤模式 / 正则 / 媒体过滤
src/media.ts       媒体类型与大小识别
src/transform.ts   替换模式、全文替换、原项目模板变量
src/db.ts          D1 建表、chats 索引、设置与规则访问
src/types.ts       规则模型、默认值、原项目字段别名与四象限关键词工具
schema.sql         可手动执行的建表脚本
```
