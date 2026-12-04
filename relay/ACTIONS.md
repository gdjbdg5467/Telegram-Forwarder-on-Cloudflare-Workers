# 备选方案（当前未启用）：GitHub Actions 中继

> ⚠️ **当前生产环境使用 Worker 预览页轮询**（约 1 分钟延迟，纯 Cloudflare）。
> 本方案因 GitHub schedule 最细 5 分钟、高峰期排队实际 5–15 分钟，延迟不可接受，
> 已停用：workflow 的 `schedule` 已注释、Actions 页面已手动禁用、Secrets/Variables 已删除。
> 以下内容保留作备选，需要时按步骤重新启用。

**目标**：源频道零权限 + APK/图片/视频文件完整直达，全部跑在云端，
不升级 Cloudflare 付费计划，也不需要本机或 VPS 常开进程。

## 原理

```
GitHub Actions 定时（每 5 分钟）
   └─ 托管 runner（GitHub 免费提供，不是你的机器）
        ├─ Telethon 用 StringSession 登录用户账号（登录态在 GitHub Secrets）
        ├─ 从 Cloudflare D1 读取「每个源上次处理到的消息 ID」
        ├─ iter_messages 拉取新消息 → 广告词过滤
        ├─ forward_messages 服务端直达（文件完整，源频道不用加 Bot）
        └─ 把新进度写回 D1
```

关键点：**中继器改成一次性任务**，每次运行只做「拉增量 → 转发 → 存进度」，
不需要维持 MTProto 长连接，因此普通 Worker 跑不了的限制就不存在了。
进度存 D1，托管 runner 每次都是全新环境也能接续。

## 代价（和另外两条路对比）

| 方案 | 全云端 | 免费 | 文件完整 | 延迟 |
|---|---|---|---|---|
| **本方案（GitHub Actions）** | ✅ | ✅ | ✅ | **5 分钟起**（GitHub schedule 最细粒度，实际可能 5–15 分钟） |
| 预览页轮询（现有 Worker） | ✅ | ✅ | ⚠️ 仅图片/视频/有直链 APK | ~1 分钟 |
| Cloudflare Containers | ✅ | ❌ $5/月 | ✅ | 实时 |
| 本机/VPS 常驻中继 | ❌ | ✅ | ✅ | 实时 |

GitHub Actions 的 `schedule` 不保证准时（高峰期会排队），所以这是**用延迟换零成本零运维**。

## 部署步骤

### 1. 部署带状态端点的 Worker

```bash
# 用你的真实 wrangler.jsonc 部署（本项目已部署的版本已含 /relay/state）
npx wrangler deploy
```

新增端点（用 `BOT_SECRET` 鉴权）：

- `GET /relay/state?token=<BOT_SECRET>&source=<id>` → `{"last_id": N}`
- `POST /relay/state?token=<BOT_SECRET>` body `{"source":"...","last_id":N}`

### 2. 导出登录态

在本机（已完成 `relay/login.py` 登录）执行：

```bash
python relay/export_session.py
```

把打印出的 `StringSession` 字符串填到 GitHub 仓库
**Settings → Secrets and variables → Actions → New repository secret**：

| Secret | 值 |
|---|---|
| `TG_API_ID` | 你的 API_ID |
| `TG_API_HASH` | 你的 API_HASH |
| `TG_SESSION` | `export_session.py` 输出的字符串 |
| `RELAY_STATE_TOKEN` | Worker 的 `BOT_SECRET` |

> `TG_SESSION` 等价于账号登录凭据，只放 Secret，**绝不提交到仓库或发到聊天里**。

### 3. 配置 Variables（非敏感）

**Settings → Secrets and variables → Actions → Variables**：

| Variable | 值 |
|---|---|
| `RELAY_STATE_URL` | `https://<你的worker>.workers.dev` |
| `TG_RELAY_CONFIG` | 规则 JSON（见下） |

```json
{
  "rules": [
    {
      "name": "example",
      "enabled": true,
      "sources": ["@example_source", "-1001234567891"],
      "targets": ["@example_target"]
    }
  ],
  "settings": {
    "block_spam": true,
    "ad_keywords": ["频道推荐", "互推", "快搜", "彩票", "8T娱乐城"]
  }
}
```

### 4. 首次运行建立基线

在 Actions 页面手动 **Run workflow**，把 `bootstrap` 填 `true`。
这轮只记录每个源当前最新消息 ID、**不补发历史**，避免上线时刷屏。
之后定时运行就会自动转发新消息。

### 5. 避免重复投递

如果本机 `relay/relay.py` 或 Worker 的轮询规则还在跑同一对源/目标，会重复转发。
启用 Actions 前请二选一：

- 停掉本机中继器；并停用 Worker 里重叠的规则（`/list_rule`、`/enablerule <id> 0`）
- 或让 Actions 只负责 Worker 轮询覆盖不到的源

## 文件说明

| 文件 | 用途 |
|---|---|
| `.github/workflows/relay.yml` | 定时 + 手动触发，concurrency 防并发重复 |
| `relay/relay_once.py` | 一次性拉取/转发/存进度 |
| `src/index.ts` 的 `/relay/state` | D1 进度读写端点 |
| `relay/export_session.py` | 导出 StringSession |
| `relay/login.py` | 两步登录（验证码只在本机输入） |

## 常见问题

- **runner 连不上 Telegram？** GitHub 托管 runner 出站 TCP 正常；若被限流，脚本会在下一轮按 `last_id` 自动补齐（进度只在成功转发后更新）。
- **某轮失败会不会重复转发？** `put_state` 在处理完该源后写入；若中途失败，下轮会重拉该批，可能重复。需要严格去重可在 D1 增加 per-message 去重，或把 `TG_RELAY_CONFIG` 的规则拆分。
- **延迟想更低？** GitHub schedule 最小 5 分钟，无法更低。要实时只能走 Containers（付费）或常驻中继。
