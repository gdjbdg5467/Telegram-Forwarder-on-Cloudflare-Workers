#!/usr/bin/env node
/**
 * 一键安装到 Cloudflare Workers。
 *
 * 用法（在仓库根目录）：
 *   BOT_TOKEN=xxx ADMIN_UID=123456 npm run setup
 *
 * 可选环境变量：
 *   CF_API_TOKEN       Cloudflare API Token（D1 编辑 + Workers AI Read 权限）；
 *                      不传则只依赖 `wrangler login` 的本地授权
 *   BOT_SECRET         Webhook 口令；不传则自动生成随机值
 *   WORKER_NAME        Worker 名称，默认 telegram-forwarder-cf
 *   DB_NAME            D1 数据库名，默认 telegram-forwarder
 *   SKIP_WEBHOOK       设为 1 时跳过 Telegram Webhook 注册
 *
 * 脚本会：
 *   1. 检查 wrangler 登录状态
 *   2. 创建（或复用）D1 数据库并建表
 *   3. 从 wrangler.example.jsonc 生成 wrangler.jsonc（填入真实 ID）
 *   4. 部署 Worker
 *   5. 写入 BOT_TOKEN / BOT_SECRET / LLM_KEY secrets
 *   6. 注册 Telegram Webhook 与 55 条命令菜单
 *   7. 输出部署结果与下一步操作
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const log = (msg) => console.log(`\n▶ ${msg}`);
const ok = (msg) => console.log(`  ✅ ${msg}`);
const warn = (msg) => console.log(`  ⚠️  ${msg}`);
const die = (msg) => {
  console.error(`\n❌ ${msg}`);
  process.exit(1);
};

function run(cmd, args, extra = {}) {
  const result = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...extra,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} 失败 (${result.status}):\n${result.stdout || ""}\n${result.stderr || ""}`,
    );
  }
  return (result.stdout || "").trim();
}

function npxWrangler(args, extra = {}) {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  return run(npx, ["wrangler", ...args], extra);
}

const botToken = process.env.BOT_TOKEN;
const adminUid = process.env.ADMIN_UID;
const workerName = process.env.WORKER_NAME || "telegram-forwarder-cf";
const dbName = process.env.DB_NAME || "telegram-forwarder";
const botSecret = process.env.BOT_SECRET || randomBytes(24).toString("hex");

if (!botToken) die("缺少 BOT_TOKEN。用法: BOT_TOKEN=xxx ADMIN_UID=123456 npm run setup");
if (!adminUid) die("缺少 ADMIN_UID（你的 Telegram 用户 ID，私聊 @userinfobot 可获取）");

log("检查 wrangler 登录状态");
try {
  npxWrangler(["whoami"]);
  ok("wrangler 已登录");
} catch {
  die("wrangler 未登录。先运行 `npx wrangler login`，或设置 CF_API_TOKEN 环境变量。");
}

log(`确保 D1 数据库「${dbName}」存在`);
let dbInfo;
try {
  const list = JSON.parse(npxWrangler(["d1", "list", "--json"]));
  dbInfo = (Array.isArray(list) ? list : []).find((db) => db.name === dbName);
} catch {
  warn("无法列出 D1 数据库，将尝试创建");
}
if (!dbInfo) {
  try {
    const created = JSON.parse(npxWrangler(["d1", "create", dbName, "--json"]));
    dbInfo = Array.isArray(created) ? created[0] : created;
    ok(`已创建 D1 数据库 ${dbInfo.uuid || dbInfo.id}`);
  } catch (error) {
    die(`创建 D1 失败: ${error.message}`);
  }
} else {
  ok(`复用已有 D1 数据库 ${dbInfo.uuid || dbInfo.id}`);
}
const databaseId = dbInfo.uuid || dbInfo.id;

log("初始化 D1 表结构");
npxWrangler(["d1", "execute", dbName, "--remote", "--file=./schema.sql"]);
ok("表结构已就绪");

log("获取 Cloudflare Account ID");
const whoamiRaw = npxWrangler(["whoami", "--json"]);
let accountId;
try {
  const whoami = JSON.parse(whoamiRaw);
  accountId = Array.isArray(whoami) ? whoami[0]?.account?.id : whoami.account?.id || whoami.account_id;
} catch {
  // wrangler whoami --json 格式会随版本变化，下面用配置文件兜底
}
if (!accountId) {
  die("无法自动获取 Account ID。请在 Cloudflare 后台复制后，手动编辑 wrangler.jsonc 的 account_id。");
}
ok(`Account ID: ${accountId}`);

log("生成 wrangler.jsonc");
const template = readFileSync(resolve(ROOT, "wrangler.example.jsonc"), "utf8");
const config = template
  .replaceAll("YOUR_CLOUDFLARE_ACCOUNT_ID", accountId)
  .replaceAll("YOUR_D1_DATABASE_ID", databaseId)
  .replaceAll("YOUR_TELEGRAM_USER_ID", adminUid)
  .replaceAll('"name": "telegram-forwarder-cf"', `"name": "${workerName}"`)
  .replaceAll('"database_name": "telegram-forwarder"', `"database_name": "${dbName}"`);
writeFileSync(resolve(ROOT, "wrangler.jsonc"), config, "utf8");
ok("配置已生成（wrangler.jsonc 已加入 .gitignore，不会提交）");

log("部署 Worker");
const deployOutput = npxWrangler(["deploy"]);
console.log(deployOutput.split("\n").slice(-8).join("\n"));

const workerUrlMatch = deployOutput.match(/https:\/\/[^\s]+\.workers\.dev/);
const workerUrl = workerUrlMatch?.[0] || `https://${workerName}.${accountId.slice(0, 8)}.workers.dev`;

log("写入 secrets");
for (const [name, value] of [
  ["BOT_TOKEN", botToken],
  ["BOT_SECRET", botSecret],
]) {
  npxWrangler(["secret", "put", name], { input: `${value}\n` });
  ok(`${name} 已写入`);
}
if (process.env.LLM_KEY) {
  npxWrangler(["secret", "put", "LLM_KEY"], { input: `${process.env.LLM_KEY}\n` });
  ok("LLM_KEY 已写入（自定义 AI 服务）");
} else {
  warn("未设置 LLM_KEY；可在 Cloudflare 后台创建 Workers AI Read 令牌后执行:");
  console.log("       npx wrangler secret put LLM_KEY");
}

if (process.env.SKIP_WEBHOOK !== "1") {
  log("注册 Telegram Webhook 与命令菜单");
  try {
    const secretHeader = process.env.BOT_SECRET || botSecret;
    const webhookRes = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${workerUrl}/webhook`,
        secret_token: secretHeader,
        allowed_updates: ["message", "channel_post", "callback_query"],
      }),
    }).then((r) => r.json());
    if (!webhookRes.ok) throw new Error(webhookRes.description);
    ok(`Webhook → ${workerUrl}/webhook`);

    const commands = [
      { command: "start", description: "开始使用" },
      { command: "help", description: "查看全部命令" },
      { command: "bind", description: "在目标聊天里绑定源聊天" },
      { command: "settings", description: "规则设置菜单" },
      { command: "diag", description: "诊断转发链路" },
      { command: "poll", description: "立即同步公开频道" },
      { command: "adkw", description: "管理精准广告特征词" },
      { command: "aitest", description: "测试一条文本是否会被拦截" },
      { command: "aiconfig", description: "查看 AI 广告拦截配置" },
      { command: "list_rule", description: "列出所有规则" },
      { command: "id", description: "查看当前聊天 ID" },
    ];
    const cmdRes = await fetch(`https://api.telegram.org/bot${botToken}/setMyCommands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commands }),
    }).then((r) => r.json());
    if (!cmdRes.ok) throw new Error(cmdRes.description);
    ok(`已注册 ${commands.length} 条基础命令（完整 55 条见 README）`);
  } catch (error) {
    warn(`Webhook 注册失败: ${error.message}；可稍后手动执行 README 中的 setWebhook 命令`);
  }
}

console.log(`
🎉 部署完成！

Worker 地址 : ${workerUrl}
Webhook     : ${workerUrl}/webhook
BOT_SECRET  : ${botSecret}  ← 请保存，手动注册 Webhook 时要用

下一步：
  1. 在目标频道把 @你的Bot 设为管理员（用于发帖）
  2. 源频道若是公开频道，无需任何权限（Cron 每分钟自动抓取预览页）
  3. 在目标聊天里发 /bind @源频道用户名 开始转发
  4. 用 /diag 查看链路状态，用 /adkw add 词 增补广告特征词

安全提示：BOT_SECRET 只出现在本机生成的 wrangler.jsonc 环境变量和 Telegram Webhook 里，
不要用真实 Token 替换 README 中的占位符后提交到公开仓库。
`);
