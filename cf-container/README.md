# 全部装到 Cloudflare：Containers 版中继器

目标：**Telethon 用户账号中继也跑在 Cloudflare 上**，源频道零权限 + APK/媒体文件完整直达，不再依赖本机常驻进程。

## ⚠️ 先看限制（重要）

| 约束 | 说明 |
|---|---|
| **需要 Workers Paid 计划** | Cloudflare Containers 仅付费计划可用（$5/月）。Free 计划调用 Containers API 会返回 `Unauthorized: Deploying containers requires the Workers Paid plan`。 |
| **不能用普通 Worker 跑 Telethon** | Workers 按请求运行，TCP socket 生命周期仅限单次请求，Cron 最长 15 分钟；MTProto 用户账号需要常驻 TCP 长连接。运行时模型不兼容，不是代码问题。 |
| **容器会休眠** | 空闲后会被回收，磁盘是临时的。本方案用 `StringSession` 让登录态无状态化，并用 Durable Object alarm 定时保活；休眠期间漏掉的消息由 `iter_messages` 补齐。 |
| **需要构建镜像** | 本地无 Docker 也能用 **Workers Builds** 从 GitHub 构建 Dockerfile（推荐），或本地装 Docker 后 `wrangler deploy`。 |
| **费用** | Workers Paid $5/月含 25 GiB-hrs 内存 / 375 vCPU-min / 200 GB-hrs 磁盘；`lite` 实例常驻一个月通常仍在包含额度内，超出按量计费。 |

## 架构

```
GitHub 仓库 ── Workers Builds ──> 构建 Dockerfile 镜像
                                      │
Cloudflare Worker ── Durable Object ──> Container (Python + Telethon)
       │                                    │
   Cron/alarm 保活                MTProto 长连接（用户账号）
                                           │
                              源频道新消息 → forward_messages → 目标频道
```

- Worker / D1 / Bot / 预览页轮询：继续用现有 `telegram-forwarder-cf`（Free 可用）
- 用户账号中继：新增独立 Worker `telegram-relay-container`（需 Paid）

## 部署步骤

### 1. 升级计划

在 Cloudflare 后台升级到 **Workers Paid**：
https://dash.cloudflare.com/?to=/:account/workers/plans

### 2. 导出登录态（本机，一次性）

```bash
# 已完成本地登录（relay/session.session）
python relay/export_session.py            # 打印 StringSession 字符串
python relay/export_session.py --set      # 或直接写入 Worker secret TG_SESSION
```

`StringSession` 等价于账号登录凭据，**只放 Worker secret，绝不提交仓库**。

### 3. 写入 secrets

在 `telegram-relay-container` 这个 Worker 下：

```bash
npx wrangler secret put TG_API_ID        # 你的 API_ID
npx wrangler secret put TG_API_HASH      # 你的 API_HASH
npx wrangler secret put TG_SESSION       # 上一步导出的字符串
```

`TG_RELAY_CONFIG` 在 `wrangler.container.jsonc` 的 `vars` 里，改成你的真实源/目标规则。

### 4. 部署

```bash
# 本地有 Docker：
npx wrangler deploy --config wrangler.container.jsonc

# 或推荐：Workers Builds 从 GitHub 构建（无需本地 Docker）
# 在 Cloudflare 后台连接本仓库，Deploy command 设为：
#   npx wrangler deploy --config wrangler.container.jsonc
```

首次部署容器镜像需几分钟。部署后访问 Worker 的 `/start`（或 `/health`）唤醒容器。

### 5. 验证

```bash
curl https://<telegram-relay-container>.<subdomain>.workers.dev/health
# {"running":true,"started":true}
```

然后让源频道发一条带 APK 的消息，确认目标频道收到的是**真实文件**。

## 文件说明

| 文件 | 用途 |
|---|---|
| `Dockerfile` | Python 3.13 + Telethon 镜像 |
| `cf-container/relay_cf.py` | 容器入口：StringSession 登录、监听、`forward_messages`、休眠补消息、:8080 健康检查 |
| `cf-container/worker.ts` | Worker + Durable Object：启动容器、alarm 保活、注入 secrets |
| `wrangler.container.jsonc` | 独立 Worker 的 Containers 配置（不影响现有 Worker 和 Deploy 按钮） |
| `relay/export_session.py` | 把本地 session 导出成 StringSession 或写入 secret |

## 不升级付费计划的替代方案

| 方案 | 是否全在 CF | 文件完整 | 代价 |
|---|---|---|---|
| 现有预览页轮询 | ✅ | ⚠️ 仅图片/视频/有直链的 APK | 免费，~1 分钟延迟 |
| `relay/` 本地中继 | ❌（本机/VPS） | ✅ 完整 | 免费，需常开一台机器 |
| **本 Containers 方案** | ✅ | ✅ 完整 | Workers Paid $5/月 |
| 给源频道加 Bot 管理员 | ✅ | ✅ 完整（`copyMessage`） | 免费，但源频道需授权 |
