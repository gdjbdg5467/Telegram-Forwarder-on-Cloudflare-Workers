import { webhookCallback } from "grammy/web";
import { Hono } from "hono";
import {
  buildAdSystemPrompt,
  detectSpam,
  getAdKeywords,
  hasAIConfig,
  isSpamVerdict,
  matchAdKeywords,
} from "./ai";
import { createBot } from "./bot";
import { ensureSchema, getSetting, setSetting } from "./db";
import { pollOnce, rewindPollBaselines } from "./poll";
import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.get("/", (c) => c.text("Telegram Forwarder on Cloudflare Workers: OK"));

/** 手动初始化 D1 表（Worker 每次收到 webhook 时也会自动幂等建表） */
app.get("/init", async (c) => {
  if (!c.env.BOT_SECRET || c.req.query("token") !== c.env.BOT_SECRET) {
    return c.text("Unauthorized", 401);
  }
  await ensureSchema(c.env.DB);
  return c.text("Database initialized");
});

/** 部署状态自检：确认绑定、Bot Token、AI 配置是否就绪 */
app.get("/status", async (c) => {
  if (!c.env.BOT_SECRET || c.req.query("token") !== c.env.BOT_SECRET) {
    return c.text("Unauthorized", 401);
  }
  const env = { ...c.env };
  return c.json({
    bindings: Object.keys(env).sort(),
    d1Bound: Boolean(env.DB),
    botTokenConfigured: Boolean(env.BOT_TOKEN),
    aiConfigured: hasAIConfig(env),
    spamProvider: env.SPAM_PROVIDER ?? "llm",
    model: env.LLM_MODEL,
    adminUid: env.ADMIN_UID || "(not set, use /claim)",
    maxSizeMB: env.MAX_SIZE_MB ?? "20",
  });
});

/** 部署环境自检：验证 AI 垃圾检测链路是否可用 */
app.get("/aitest", async (c) => {
  if (!c.env.BOT_SECRET || c.req.query("token") !== c.env.BOT_SECRET) {
    return c.text("Unauthorized", 401);
  }
  if (!hasAIConfig(c.env)) return c.json({ configured: false, reason: "LLM_KEY / JEV_KEY missing" });
  const text =
    c.req.query("text") ?? "🔥免费领USDT！加群 t.me/xxx 立即领取，稳赚不赔，限时福利速来！";
  try {
    const adKeywords = await getAdKeywords(c.env.DB);
    const adHit = matchAdKeywords(text, adKeywords);
    const judgment = adHit
      ? `SPAM: 命中广告特征词「${adHit}」`
      : await detectSpam(c.env, "部署自检", text, buildAdSystemPrompt(adKeywords));
    return c.json({
      configured: true,
      provider: c.env.SPAM_PROVIDER ?? "llm",
      model: c.env.LLM_MODEL,
      judgment,
      spam: isSpamVerdict(judgment),
      hardMatch: adHit,
    });
  } catch (error) {
    return c.json({ configured: true, error: String(error) }, 502);
  }
});

/**
 * 「源频道零权限」轮询通道：手动触发 / 自检入口。
 * ?replay=1 会把基线回退一条，用于验证最近一条帖子能否完整投递。
 */
app.get("/poll", async (c) => {
  if (!c.env.BOT_SECRET || c.req.query("token") !== c.env.BOT_SECRET) {
    return c.text("Unauthorized", 401);
  }
  await ensureSchema(c.env.DB);
  const replay = Number(c.req.query("replay") ?? 0);
  const rewound = replay > 0 ? await rewindPollBaselines(c.env, replay) : 0;
  const report = await pollOnce(c.env);
  return c.json({ rewound, ...report });
});

/**
 * GitHub Actions 中继器用：把「每个源频道已处理到的消息 ID」存进 D1，
 * 这样托管 runner 每次都是全新环境，也能接着上次的进度继续转发。
 *
 * GET  /relay/state?token=...&source=<id>  → { last_id }
 * POST /relay/state?token=...  body { source, last_id }
 */
app.get("/relay/state", async (c) => {
  if (!c.env.BOT_SECRET || c.req.query("token") !== c.env.BOT_SECRET) {
    return c.text("Unauthorized", 401);
  }
  await ensureSchema(c.env.DB);
  const source = c.req.query("source") ?? "";
  if (!source) return c.json({ error: "missing source" }, 400);
  const value = await getSetting(c.env.DB, `relay:last:${source}`);
  return c.json({ source, last_id: Number(value ?? 0) || 0 });
});

app.post("/relay/state", async (c) => {
  if (!c.env.BOT_SECRET || c.req.query("token") !== c.env.BOT_SECRET) {
    return c.text("Unauthorized", 401);
  }
  await ensureSchema(c.env.DB);
  const body = (await c.req.json().catch(() => ({}))) as { source?: string; last_id?: number };
  if (!body.source || !Number.isFinite(Number(body.last_id))) {
    return c.json({ error: "need source and last_id" }, 400);
  }
  await setSetting(c.env.DB, `relay:last:${body.source}`, String(Number(body.last_id)));
  return c.json({ ok: true, source: body.source, last_id: Number(body.last_id) });
});

app.post("/webhook", async (c) => {
  await ensureSchema(c.env.DB);
  const bot = createBot(c.env);
  const handler = webhookCallback(bot, "hono", { secretToken: c.env.BOT_SECRET });
  return handler(c);
});

export default {
  fetch: app.fetch,
  /** Cron 定时触发：抓取公开频道预览页，补齐 Bot 非成员的源频道消息 */
  async scheduled(_controller: unknown, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env.DB);
        await pollOnce(env);
      })().catch((error) => console.error("poll: scheduled run failed", error)),
    );
  },
};
