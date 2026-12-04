# 实时转发：Cloudflare Containers 配置指南

**这是唯一能做到「全在 Cloudflare + 实时 + 文件完整直达」的方案。**
源频道不需要加 Bot；用户账号在容器里维持 MTProto 长连接，用 `forward_messages`
服务端直达，APK/图片/视频/按钮原样保留，延迟秒级。

## ⚠️ 前置条件（缺一不可）

| 条件 | 当前状态 / 说明 |
|---|---|
| **Workers Paid 计划（$5/月）** | Containers 仅付费计划可用。Free 计划调用 API 会返回 `401 Unauthorized: Deploying containers requires the Workers Paid plan`。升级入口：https://dash.cloudflare.com/?to=/:account/workers/plans |
| **构建镜像** | 本地无 Docker 也可以，用 **Workers Builds 从 GitHub 构建**（推荐）。或本地装 Docker Desktop 后直接 `wrangler deploy`。 |
| **Telegram 用户账号登录态** | `StringSession` 字符串，作为 Worker secret 注入。 |
| **wrangler ≥ 4.136** | 本仓库当前 4.170.0，已满足。 |

费用参考：Paid $5/月含 25 GiB-hrs 内存、375 vCPU-min、200 GB-hrs 磁盘。
`lite` 实例（256 MiB / 1/16 vCPU / 2 GB）常驻一个月按量计费约再 $1–2，
总体约 **$6–7/月**。

## 架构

```
GitHub 仓库 ── Workers Builds ──> 构建 Dockerfile 镜像
                                      │
Worker ── Durable Object ──> Container（Python + Telethon 常驻）
  │                                │
  ├─ alarm 每 4 分钟保活      MTProto 长连接（用户账号）
  ├─ Cron 每 4 分钟兜底唤醒          │
  └─ /status /stop 端点      源频道新消息 → forward_messages → 目标频道
                                      │
                        进度写回 Cloudflare D1（/relay/state）
```

容器磁盘是临时的，所以：登录态用 `StringSession` 注入（无状态），
进度存 D1；容器休眠/重启后 `iter_messages` 自动补齐漏掉的消息，首次只建基线不刷屏。

## 部署步骤（照做即可）

### 第 1 步：升级 Workers Paid

后台升级后，可用下面命令自检（返回 200 即已生效）：

```bash
curl -H "Authorization: Bearer <你的CF令牌>" \
  https://api.cloudflare.com/client/v4/accounts/<account_id>/containers/applications
```

### 第 2 步：准备 6 个运行时值

在 **`telegram-relay-container`** 这个 Worker 下写入（不是现有的 `telegram-forwarder-cf`）：

```bash
# 先在后台创建空的 Worker，或用 wrangler 首次部署后创建
npx wrangler secret put TG_API_ID        --config wrangler.container.jsonc   # 你的 API_ID
npx wrangler secret put TG_API_HASH      --config wrangler.container.jsonc   # 你的 API_HASH
npx wrangler secret put TG_SESSION       --config wrangler.container.jsonc   # 见下方导出
npx wrangler secret put RELAY_STATE_TOKEN --config wrangler.container.jsonc  # BOT_SECRET
```

导出登录态（本机已有 `relay/session.session` 时）：

```bash
python relay/export_session.py
```

> `TG_SESSION` 等价于账号登录凭据，只放 secret，**绝不提交仓库、不要发到聊天里**。

再改 `wrangler.container.jsonc` 里的两个 `vars`：

- `RELAY_STATE_URL`：现有 Worker 地址，如 `https://telegram-forwarder-cf.<subdomain>.workers.dev`
- `TG_RELAY_CONFIG`：你的真实规则 JSON（源 → 目标）

```json
{
  "rules": [
    {
      "name": "资源频道",
      "enabled": true,
      "sources": ["@example_source", "-1001234567891"],
      "targets": ["-1001234567892"]
    }
  ],
  "settings": {
    "forward_mode": "copy",
    "block_spam": true,
    "ad_keywords": ["频道推荐", "互推", "快搜", "彩票", "8T娱乐城"]
  }
}
```

### 第 3 步：部署

**方式 A：Workers Builds（无需本地 Docker，推荐）**

1. Cloudflare 后台 → Workers & Pages → 创建/选择 `telegram-relay-container` → Settings → Build
2. 连接本 GitHub 仓库，生产分支 `main`
3. **Deploy command** 填：`npm run deploy:container`
   （等价于 `npx wrangler deploy --config wrangler.container.jsonc`，
   必须带 `--config`，否则会误部署到主 Worker）
4. **Build command** 留空（没有前端构建步骤）
5. 推送到 `main` 即自动构建镜像并部署；首次需几分钟

**方式 B：本地 Docker**

```bash
npm run deploy:container
```

### 第 4 步：唤醒并验证

```bash
curl https://<telegram-relay-container>.<subdomain>.workers.dev/status
# {"running":false,"monitoring":false}

curl https://<telegram-relay-container>.<subdomain>.workers.dev/
# 触发启动；容器就绪后返回 {"ok":true,"running":true}
```

看容器日志（Workers Logs）应出现 `用户账号已登录`、`开始监听 N 个源频道`。
然后让源频道发一条带 APK 的消息，确认目标频道收到的是**真实文件**。

### 第 5 步：避免重复投递

启用容器后，同一对源/目标不要同时开着别的通道，否则会重复发：

- 停用 GitHub Actions workflow（`.github/workflows/relay.yml`），或在 Actions 页面禁用
- 停用 Worker 里重叠的轮询规则（`/list_rule` → `/enablerule <id> 0`）

## 关键实现说明

| 易错点 | 本方案做法 |
|---|---|
| `monitor()` 会阻塞到容器退出 | 用 `ctx.waitUntil(monitor())` 挂着，**绝不 await** |
| `start()` 返回时容器未就绪 | 轮询 `getTcpPort(8080).fetch(/health)` 直到成功 |
| 并发请求重复启动 | `starting` Promise 共享，`.finally()` 清空 |
| 容器空闲被回收 | `setInactivityTimeout(6h)` + 每 4 分钟 alarm + Cron 兜底 |
| 容器休眠丢进度 | 进度存 D1，重启后 `iter_messages` 补齐 |
| 服务消息无 `caption` 崩溃 | `hasattr/getattr` 跳过 `MessageService` |
| 首次上线刷屏 | 无基线时只记录最新 ID，不补发历史 |

## 文件清单

| 文件 | 用途 |
|---|---|
| `Dockerfile` | Python 3.13 + Telethon 镜像，:8080 健康端点 |
| `cf-container/relay_cf.py` | 容器内常驻中继：StringSession 登录、监听、转发、进度存 D1 |
| `cf-container/worker.ts` | Worker + Durable Object：启动、就绪检查、monitor、alarm 保活 |
| `wrangler.container.jsonc` | 独立 Worker 的 Containers 配置 |
| `relay/export_session.py` | 导出 StringSession |
| `package.json` 的 `deploy:container` | Workers Builds 用的部署命令 |

## 不升级付费的替代方案

| 方案 | 实时 | 全云端 | 免费 | 文件完整 |
|---|---|---|---|---|
| **本方案（Containers）** | ✅ | ✅ | ❌ $5/月 | ✅ |
| GitHub Actions（[ACTIONS.md](../relay/ACTIONS.md)） | ❌ 约 5–15 分钟 | ✅ | ✅ | ✅ |
| 预览页轮询（现有 Worker） | ❌ 约 1 分钟 | ✅ | ✅ | ⚠️ 仅图片/视频/有直链 APK |
