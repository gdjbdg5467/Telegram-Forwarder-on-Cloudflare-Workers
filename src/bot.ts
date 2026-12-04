import { Bot, InlineKeyboard, InputFile, type Api, type Context } from "grammy";
import {
  SPAM_DETECTION_SYSTEM_PROMPT,
  WHITELIST_CONFIG,
  DEFAULT_AD_KEYWORDS,
  buildAdSystemPrompt,
  detectSpam,
  getAdKeywords,
  hasAIConfig,
  isSpamVerdict,
  matchAdKeywords,
  setAdKeywords,
} from "./ai";
import {
  deleteRule,
  ensureSchema,
  findChatsByName,
  getRule,
  getSetting,
  insertRule,
  listChats,
  listRules,
  markProcessed,
  rulesForChat,
  setSetting,
  updateRule,
  upsertChat,
} from "./db";
import { checkKeywords, checkMedia, checkRegex, effectiveKeywordLists } from "./filters";
import { detectMedia } from "./media";
import { pollOnce } from "./poll";
import {
  aiKeyboard,
  applyToggle,
  mainKeyboard,
  mediaKeyboard,
  otherKeyboard,
  rulePickerKeyboard,
  rulesListKeyboard,
  settingsText,
} from "./settings";
import { transformText, type TemplateVars } from "./transform";
import {
  checkAndPromoteToWhitelist,
  createUserTrust,
  deleteUserTrust,
  getUserTrust,
  incrementCleanCount,
  listTrusted,
  manuallyWhitelistUser,
  recordSpam,
  removeFromWhitelist,
} from "./trust";
import {
  defaultConfig,
  FILTER_MODE_LABELS,
  keywordEntries,
  mergeConfig,
  normalizeConfigPatch,
  setKeywordEntries,
  type Env,
  type FilterMode,
  type KeywordEntry,
  type Rule,
} from "./types";

type AnyObj = Record<string, any>;

/**
 * 频道帖子没有 from 字段，但只有频道管理员能在频道发帖，且 Bot 必须是
 * 管理员才能收到，因此频道上下文本身可视为可信。其它场景只认 ADMIN_UID。
 */
function isRealAdmin(ctx: Context, env: Env): boolean {
  return Boolean(ctx.from && String(ctx.from.id) === String(env.ADMIN_UID));
}

function isAdmin(ctx: Context, env: Env): boolean {
  if (isRealAdmin(ctx, env)) return true;
  return !ctx.from && ctx.chat?.type === "channel";
}

/** 普通按空格切分 */
function argsOf(ctx: Context): string[] {
  return String(ctx.match ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** 支持引号包裹含空格的关键词，与 TelegramForwarder 的 /add 行为一致 */
function tokensOf(ctx: Context): string[] {
  const text = String(ctx.match ?? "").trim();
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function usage(commands: string[]): string {
  return commands.map((line) => `• ${line}`).join("\n");
}

/** Telegram 的 HTML 解析模式里，<JSON> 这类字面量会被当成标签，必须转义 */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const SELF_TOKENS = new Set(["me", "here", ".", "self", "当前", "本聊天"]);

/** 把 t.me 链接、@username、数字 ID 统一成可解析的标识 */
function normalizeChatToken(raw: string): string {
  const value = raw.trim();
  const link = value.match(/^(?:https?:\/\/)?t\.me\/(?:c\/)?([^/?#]+)/i);
  if (link) {
    const part = link[1];
    return /^\d+$/.test(part) ? `-100${part}` : `@${part}`;
  }
  return value;
}

function looksLikeChat(value: string): boolean {
  const v = normalizeChatToken(value);
  return /^-?\d+$/.test(v) || v.startsWith("@") || v.startsWith("t.me/") ||
    /^https?:\/\/t\.me\//i.test(v) || SELF_TOKENS.has(v.toLowerCase());
}

/**
 * 对齐 TelegramForwarder 的 /bind：参数可以是 数字ID / @username / t.me 链接 /
 * 「聊天名称」。原项目用用户账号遍历 dialogs 按名称匹配；Bot API 没有该能力，
 * 因此用 D1 chats 索引（Bot 见过的聊天 + 用户转发过来的频道消息）做等价实现。
 */
async function resolveChatId(
  identifier: string,
  api: Api,
  currentChatId: string,
  db: D1Database,
): Promise<string> {
  const value = normalizeChatToken(identifier);
  if (SELF_TOKENS.has(value.toLowerCase())) return currentChatId;
  if (/^-?\d+$/.test(value)) return value;
  if (value.startsWith("+")) {
    throw new Error("邀请链接无法直接解析，请使用数字聊天 ID、@username 或聊天名称");
  }

  // 英文用户名（或 @username）先走 Telegram 官方解析
  if (value.startsWith("@") || /^[A-Za-z0-9_]{3,}$/.test(value)) {
    const username = value.startsWith("@") ? value : `@${value}`;
    try {
      const chat = await api.getChat(username);
      await upsertChat(db, {
        id: chat.id,
        title: "title" in chat ? chat.title : undefined,
        username: "username" in chat ? chat.username ?? undefined : undefined,
        type: chat.type,
      });
      return String(chat.id);
    } catch {
      // 继续按名称在 chats 索引里找
    }
  }

  const matches = await indexKnownChats(api, db).then(() => findChatsByName(db, value));
  if (matches.length === 1) return matches[0].chat_id;
  if (matches.length > 1) {
    const list = matches
      .slice(0, 8)
      .map((c) => `• ${c.name} → ${c.chat_id}`)
      .join("\n");
    throw new Error(`「${value}」匹配到多个聊天，请用 ID 或 @username 指定：\n${list}`);
  }

  const known = await listChats(db);
  const hint = known.length
    ? `\n\nBot 已知的聊天：\n${known.slice(0, 10).map((c) => `• ${c.name} → ${c.chat_id}`).join("\n")}`
    : "";
  throw new Error(
    `找不到聊天「${value}」\n\n` +
      "可用格式：数字聊天 ID / @username / t.me 链接 / 聊天名称。\n" +
      "用中文名称绑定前，先让 Bot 认识这个聊天：把该频道任意一条消息**转发给 Bot 私聊**，" +
      "或把 Bot 加进该频道发一条消息，之后即可直接用名称 /bind。" +
      hint,
  );
}

async function chatLabel(db: D1Database, id: string): Promise<string> {
  try {
    const row = await db
      .prepare("SELECT name FROM chats WHERE chat_id = ?")
      .bind(id)
      .first<{ name: string }>();
    return row?.name || id;
  } catch {
    return id;
  }
}

/**
 * 用 getChat 把规则里出现过的聊天补进 chats 索引（10 分钟节流），
 * 让 /bind 能按标题匹配到这些聊天，接近原项目「遍历用户对话列表」的效果。
 */
async function indexKnownChats(api: Api, db: D1Database): Promise<void> {
  try {
    const row = await db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind("chats_indexed_at")
      .first<{ value: string }>();
    if (Date.now() - Number(row?.value ?? 0) < 10 * 60 * 1000) return;
    const result = await db.prepare("SELECT sources, targets FROM rules").all<{ sources: string; targets: string }>();
    const ids = new Set<string>();
    for (const r of result.results ?? []) {
      for (const raw of [r.sources, r.targets]) {
        try {
          const parsed: unknown = JSON.parse(raw || "[]");
          if (Array.isArray(parsed)) for (const id of parsed) ids.add(String(id));
        } catch { /* ignore malformed row */ }
      }
    }
    for (const id of ids) {
      try {
        const chat = await api.getChat(id);
        await upsertChat(db, {
          id: chat.id,
          title: "title" in chat ? chat.title : undefined,
          username: "username" in chat ? chat.username ?? undefined : undefined,
          first_name: "first_name" in chat ? chat.first_name : undefined,
          type: chat.type,
        });
      } catch { /* Bot 不在该聊天，跳过 */ }
    }
    await db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("chats_indexed_at", String(Date.now()))
      .run();
  } catch (error) {
    console.warn("indexKnownChats failed", error);
  }
}

async function resolveMany(
  tokens: string[],
  api: Api,
  currentChatId: string,
  db: D1Database,
): Promise<string[]> {
  const out: string[] = [];
  for (const group of tokens) {
    for (const part of group.split(",")) {
      if (!part.trim()) continue;
      const id = await resolveChatId(part, api, currentChatId, db);
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** 参考 TelegramForwarder 的「应用当前规则」：命令在哪个聊天发，就作用于哪个规则 */
async function contextRule(ctx: Context, env: Env, mb: number, explicitId?: number): Promise<Rule | undefined> {
  if (explicitId !== undefined && Number.isFinite(explicitId)) {
    return getRule(env.DB, explicitId, mb);
  }
  await ensureSchema(env.DB);
  const chatId = String(ctx.chat?.id ?? "");
  const active = await getSetting(env.DB, `active_rule:${chatId}`);
  if (active && /^\d+$/.test(active)) {
    const chosen = await getRule(env.DB, Number(active), mb);
    if (chosen) return chosen;
  }
  const rules = await listRules(env.DB, mb);
  // 管理员私聊通常既不是源也不是目标；若活动规则已失效，兜底到首条规则，
  // 避免 /add、/settings、/export_keyword 等命令因找不到规则而全部失效。
  return rules.find((r) => r.sources.includes(chatId) || r.targets.includes(chatId)) ?? rules[0];
}

function ruleSummary(rule: Rule): string {
  const c = rule.config;
  const k = keywordEntries(c);
  const black = k.filter((e) => e.isBlacklist).map((e) => `${e.value}${e.isRegex ? "(正则)" : ""}`);
  const white = k.filter((e) => !e.isBlacklist).map((e) => `${e.value}${e.isRegex ? "(正则)" : ""}`);
  return [
    `规则 #${rule.id} ${rule.name} ${rule.enabled ? "✅启用" : "⏸停用"}`,
    `源: ${rule.sources.join(", ") || "无"}`,
    `目标: ${rule.targets.join(", ") || "无"}`,
    `过滤模式: ${FILTER_MODE_LABELS[c.filterMode] ?? c.filterMode}`,
    `当前关键字添加模式: ${c.addMode === "whitelist" ? "白名单" : "黑名单"}`,
    `黑名单 (${black.length}): ${black.join("、") || "空"}`,
    `白名单 (${white.length}): ${white.join("、") || "空"}`,
    `反转黑名单: ${c.invertBlacklist ? "是" : "否"} / 反转白名单: ${c.invertWhitelist ? "是" : "否"}`,
    `准入正则: ${c.regexMatch || "关"}`,
    `替换规则: ${c.replacements.length} 条 / 替换模式: ${c.isReplace ? "开" : "关"}`,
    `消息格式: ${c.messageMode} / 预览: ${c.previewMode}`,
    `媒体大小: ${c.media.maxSizeMB}MB / 超限 ${c.media.oversizeAction}`,
    `AI 检测: ${c.ai.enabled ? "开" : "关"} / 拦截垃圾 ${c.ai.blockSpam ? "是" : "否"}`,
    `同步规则: ${c.enableSync ? `开 (${c.syncRuleIds.join(",") || "未选择"})` : "关"}`,
  ].join("\n");
}

/** 原项目「同步到其他规则」：除启用状态与同步开关外，配置同步到目标规则 */
async function saveRule(env: Env, rule: Rule, mb: number): Promise<void> {
  await updateRule(env.DB, rule as Rule);
  if (!rule.config.enableSync || !rule.config.syncRuleIds.length) return;
  for (const targetId of rule.config.syncRuleIds) {
    if (targetId === rule.id) continue;
    const target = await getRule(env.DB, targetId, mb);
    if (!target) continue;
    target.config = {
      ...rule.config,
      enableSync: target.config.enableSync,
      syncRuleIds: target.config.syncRuleIds,
    };
    await updateRule(env.DB, target);
  }
}

function entryLines(rule: Rule): string {
  const entries = keywordEntries(rule.config);
  if (!entries.length) return "（空）";
  return entries
    .map(
      (e, i) =>
        `${i + 1}. [${e.isBlacklist ? "黑" : "白"}${e.isRegex ? "/正则" : ""}] ${e.value}`,
    )
    .join("\n");
}

function addEntries(
  rule: Rule,
  values: string[],
  isRegex: boolean,
  isBlacklist: boolean,
): { added: number; duplicates: number } {
  const entries = keywordEntries(rule.config);
  let added = 0;
  let duplicates = 0;
  for (const value of values) {
    if (!value.trim()) continue;
    if (entries.some((e) => e.value === value && e.isRegex === isRegex && e.isBlacklist === isBlacklist)) {
      duplicates++;
      continue;
    }
    entries.push({ value, isRegex, isBlacklist });
    added++;
  }
  rule.config = setKeywordEntries(rule.config, entries);
  return { added, duplicates };
}

function newRuleHelp(currentChatId: string): string {
  return [
    "创建转发规则，任选一种写法：",
    "",
    "① 完整: /newrule 名称 源ID 目标ID",
    "   /newrule 安卓软件模块 -1002399486129 -1009876543210",
    "② 简写: /newrule 名称 源ID   （目标=当前聊天）",
    `   /newrule 安卓软件模块 -1002399486129`,
    "③ 最简: /newrule 源ID      （目标=当前聊天）",
    "   /newrule -1002399486129",
    "",
    `当前聊天 ID: ${currentChatId}（也可用 me 代替）`,
    "多个 ID 用英文逗号分隔；支持 @username 和 t.me 链接。",
    "",
    "更推荐在聊天里直接发送 /bind 或 /addtarget，不用记 ID。",
  ].join("\n");
}

function senderName(msg: AnyObj): string {
  const from = msg?.from;
  if (from) {
    const full = [from.first_name, from.last_name].filter(Boolean).join(" ");
    return full || from.username || String(from.id ?? "");
  }
  const senderChat = msg?.sender_chat;
  return senderChat?.title || senderChat?.username || "未知发送者";
}

function senderIdOf(msg: AnyObj): string {
  if (msg?.from?.id) return String(msg.from.id);
  if (msg?.sender_chat?.id) return String(msg.sender_chat.id);
  return "";
}

function timeVars(timestamp: number): Pick<TemplateVars, "time" | "date"> {
  const date = new Date((timestamp || Date.now() / 1000) * 1000);
  let time = date.toISOString();
  try {
    time = date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  } catch {
    // Intl timezone data may be unavailable in some runtimes; ISO is a safe fallback.
  }
  return { time, date: date.toISOString().slice(0, 10) };
}

function templateVars(ctx: Context, msg: AnyObj): TemplateVars {
  const { time, date } = timeVars(Number(msg?.date ?? 0));
  const chat = ctx.chat!;
  const chatId = String(chat.id);
  const username = chat.username;
  const source = chat.title || username || chatId;
  let sourceLink = "";
  if (username) {
    sourceLink = `https://t.me/${username}/${msg.message_id}`;
  } else if (chatId.startsWith("-100")) {
    sourceLink = `https://t.me/c/${chatId.slice(4)}/${msg.message_id}`;
  }
  return {
    sender: senderName(msg),
    source,
    sourceLink,
    time,
    date,
    senderId: senderIdOf(msg),
  };
}

interface SendOptions {
  parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
  link_preview_options?: { is_disabled: boolean };
  reply_markup?: InlineKeyboard;
}

/**
 * 频道帖子没有发送者，命令回复若直接发在频道里会公开刷屏。
 * 这种上下文把回复私发到管理员，其它情况正常回当前聊天。
 */
async function replyInContext(
  ctx: Context,
  env: Env,
  text: string,
  options?: SendOptions,
): Promise<void> {
  const chat = ctx.chat as AnyObj | undefined;
  if (!ctx.from && chat?.type === "channel" && env.ADMIN_UID) {
    const label = `【频道 ${chat.title ?? chat.id} 的命令回复】\n\n`;
    await ctx.api.sendMessage(env.ADMIN_UID, label + text, options);
    return;
  }
  await ctx.api.sendMessage(String(chat?.id ?? ""), text, options);
}

function previewOption(rule: Rule): SendOptions["link_preview_options"] {
  if (rule.config.linkPreview === null) return undefined;
  return { is_disabled: !rule.config.linkPreview };
}

async function sendWithFallback(
  send: (options: SendOptions) => Promise<unknown>,
  options: SendOptions,
): Promise<void> {
  try {
    await send(options);
  } catch (error) {
    if (options.parse_mode) {
      console.warn("parse_mode rejected, retrying as plain text", error);
      await send({ ...options, parse_mode: undefined });
      return;
    }
    throw error;
  }
}

async function notifyBlocked(ctx: Context, env: Env, rule: Rule, reason: string): Promise<void> {
  const message = `⛔ 规则 #${rule.id} (${rule.name}) 拦截了一条消息：${reason}`;
  const target = rule.targets[0] || env.ADMIN_UID;
  if (!target) return;
  try {
    await ctx.api.sendMessage(target, message);
  } catch (error) {
    console.error("Block notification failed", error);
  }
}

async function notifySpam(
  ctx: Context,
  env: Env,
  rule: Rule,
  judgment: string,
  msg: AnyObj,
  sourceChat: string,
  messageId: number,
): Promise<void> {
  const target = env.ADMIN_GID || env.ADMIN_UID;
  if (!target) return;
  let forwardedId: number | undefined;
  try {
    const forwarded = await ctx.api.forwardMessage(target, sourceChat, messageId);
    forwardedId = forwarded.message_id;
  } catch (error) {
    console.warn("Spam forward to admin failed, sending text only", error);
  }
  const author = senderName(msg);
  const text = [
    "🚨 垃圾信息警告",
    "",
    `规则: #${rule.id} ${rule.name}`,
    `发送者: ${author}${msg?.from?.username ? ` (@${msg.from.username})` : ""}`,
    `AI 判定: ${judgment}`,
    `来源: ${sourceChat} / 消息 ${messageId}`,
  ].join("\n");
  try {
    await ctx.api.sendMessage(target, text, forwardedId ? { reply_to_message_id: forwardedId } : {});
  } catch (error) {
    console.error("Spam alert failed", error);
  }
}

/**
 * AI 垃圾信息检测 + 自动白名单。
 * 返回 "pass" 继续转发，返回 "block" 阻止转发。任何异常都 fail-open（放行）。
 */
async function runAISpamCheck(
  ctx: Context,
  env: Env,
  rule: Rule,
  msg: AnyObj,
  rawText: string,
  sourceChat: string,
  messageId: number,
): Promise<"pass" | "block"> {
  const ai = rule.config.ai;
  if (!ai.enabled || !rawText.trim()) return "pass";
  if (!hasAIConfig(env)) {
    console.warn("AI spam detection skipped: no LLM_KEY / JEV_KEY configured");
    return "pass";
  }

  const senderId = senderIdOf(msg);
  if (!senderId) return "pass";
  // 管理员消息直接放行，不参与白名单统计或 AI 检测
  if (senderId === String(env.ADMIN_UID)) return "pass";

  try {
    let trust = await getUserTrust(env.DB, senderId);
    if (!trust) {
      await createUserTrust(env.DB, senderId, msg?.from?.username ?? null);
      trust = {
        user_id: senderId,
        username: msg?.from?.username ?? null,
        trust_status: "new",
        consecutive_clean_count: 0,
        total_spam_count: 0,
        whitelisted_at: null,
        whitelisted_by: null,
        last_message_at: Date.now(),
        created_at: Date.now(),
      };
    }
    // 白名单用户直接放行，跳过 AI 检测
    if (trust.trust_status === "trusted") return "pass";

    const adKeywords = await getAdKeywords(env.DB);
    // 第一层：广告特征词硬命中，直接判定为垃圾，不调用 AI
    const adHit = matchAdKeywords(rawText, adKeywords);
    // 第二层：AI 用同一份词库做变形识别（拆字、谐音、表情隔开等）
    let judgment: string;
    if (adHit) {
      judgment = `SPAM: 命中广告特征词「${adHit}」`;
    } else {
      try {
        const prompt = ai.systemPrompt?.trim() || buildAdSystemPrompt(adKeywords);
        judgment = await detectSpam(env, senderName(msg), rawText, prompt);
      } catch (error) {
        console.error("Spam detection failed, fail-open:", error);
        return "pass";
      }
    }

    if (isSpamVerdict(judgment)) {
      await recordSpam(env.DB, senderId);
      if (ai.notifyAdmin) {
        await notifySpam(ctx, env, rule, judgment, msg, sourceChat, messageId);
      }
      console.warn("Message blocked as spam", { ruleId: rule.id, senderId, judgment });
      return ai.blockSpam ? "block" : "pass";
    }

    await incrementCleanCount(env.DB, senderId);
    const promoted = await checkAndPromoteToWhitelist(env.DB, senderId);
    if (promoted && WHITELIST_CONFIG.NOTIFY_ADMIN_ON_AUTO_WHITELIST && env.ADMIN_UID) {
      try {
        await ctx.api.sendMessage(
          env.ADMIN_UID,
          `✅ 用户 ${senderName(msg)} 已自动加入白名单（连续通过 ${WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT} 次检测）`,
        );
      } catch (error) {
        console.error("Auto-whitelist notification failed", error);
      }
    }
    return "pass";
  } catch (error) {
    console.error("AI spam check failed, fail-open:", error);
    return "pass";
  }
}

async function processRule(ctx: Context, env: Env, rule: Rule, msg: AnyObj): Promise<void> {
  const sourceChat = String(ctx.chat?.id ?? msg?.chat?.id ?? "");
  const messageId = Number(msg.message_id);
  if (!Number.isFinite(messageId)) return;

  const fresh = await markProcessed(env.DB, sourceChat, messageId, rule.id);
  if (!fresh) return;

  const rawText = String(msg.text ?? msg.caption ?? "");
  const author = senderName(msg);
  const filterText = rule.config.includeSenderInKeyword
    ? `${rawText}\n${author}\n${msg?.from?.id ?? ""}`
    : rawText;

  const keywordResult = checkKeywords(filterText, rule.config);
  if (!keywordResult.pass) return;
  const regexResult = checkRegex(filterText, rule.config);
  if (!regexResult.pass) return;

  const media = detectMedia(msg);
  const resolveSize = async (fileId: string): Promise<number> => {
    const file = await ctx.api.getFile(fileId);
    return Number(file.file_size ?? 0);
  };
  const mediaResult = await checkMedia(media, rule.config, resolveSize);

  let textOnly = false;
  if (!mediaResult.pass) {
    if (rule.config.media.oversizeAction === "textonly" && rawText.trim()) {
      textOnly = true;
    } else {
      if (rule.config.media.notifyBlocked) {
        await notifyBlocked(ctx, env, rule, mediaResult.reason);
      }
      return;
    }
  }

  // AI 垃圾信息检测（在媒体过滤之后，避免为已被拦截的消息付费调用 AI）
  const aiVerdict = await runAISpamCheck(ctx, env, rule, msg, rawText, sourceChat, messageId);
  if (aiVerdict === "block") return;

  const vars = templateVars(ctx, msg);
  const content = transformText(rawText, rule.config, vars);
  const options: SendOptions = {};
  if (rule.config.parseMode) options.parse_mode = rule.config.parseMode;
  const preview = previewOption(rule);
  if (preview) options.link_preview_options = preview;

  for (const target of rule.targets) {
    try {
      if (!media || textOnly) {
        if (!content.trim()) continue;
        await sendWithFallback((opts) => ctx.api.sendMessage(target, content, opts), options);
      } else {
        await sendWithFallback(
          (opts) =>
            ctx.api.copyMessage(target, sourceChat, messageId, {
              ...opts,
              caption: content || undefined,
            }),
          options,
        );
      }
    } catch (error) {
      console.error("Delivery failed", rule.id, target, error);
    }
  }
}

export function createBot(bindings: Env): Bot<Context> {
  // Shallow copy: middleware resolves the admin UID from D1, so we must not
  // mutate the Worker's (possibly frozen) bindings object.
  const env: Env = { ...bindings };
  const bot = new Bot<Context>(env.BOT_TOKEN);
  const mb = Number(env.MAX_SIZE_MB || 20);

  // 统一错误边界：过期的 callback query、Telegram 侧应答失败等可预期错误不应让
  // Webhook 返回 500，否则 Telegram 会无限重投同一个 update。错误仍完整写入日志。
  bot.catch((err) => {
    console.error("Bot handler error", err.ctx.update.update_id, err.error);
  });

  bot.use(async (ctx, next) => {
    try {
      await ensureSchema(env.DB);
      if (!env.ADMIN_UID) {
        env.ADMIN_UID = (await getSetting(env.DB, "admin_uid")) ?? "";
      }
    } catch (error) {
      console.error("Schema / admin_uid bootstrap failed", error);
    }
    await next();
  });

  /** One-time admin bootstrap: no need to know your numeric Telegram user ID. */
  bot.command("claim", async (ctx) => {
    if (env.ADMIN_UID) {
      await replyInContext(ctx, env, "管理员已绑定，无需再次设置。");
      return;
    }
    if (ctx.chat?.type !== "private") {
      await replyInContext(ctx, env, "请私聊机器人执行此命令。");
      return;
    }
    const code = argsOf(ctx)[0];
    if (!code || code !== env.BOT_SECRET) {
      await replyInContext(ctx, env, "用法: /claim <部署时生成的 BOT_SECRET 口令>");
      return;
    }
    const uid = String(ctx.from?.id ?? "");
    if (!uid) {
      await replyInContext(ctx, env, "无法获取用户 ID，请确认是私聊消息。");
      return;
    }
    await ensureSchema(env.DB);
    await setSetting(env.DB, "admin_uid", uid);
    env.ADMIN_UID = uid;
    await replyInContext(ctx, env, `✅ 管理员已绑定：${uid}\n现在可以使用 /newrule 等管理命令了。`);
  });

  bot.command(["start", "help", "h"], async (ctx) => {
    await replyInContext(ctx, env, [
      "🤖 Telegram 消息转发机器人（Cloudflare Workers 版）",
      "规则与命令对齐 Heavrnl/TelegramForwarder",
      "",
      "【基础命令】",
      "/start - 开始使用",
      "/help(/h) - 显示此帮助信息",
      "/changelog(/cl) - 查看更新日志",
      "",
      "【绑定和设置】",
      "/bind(/b) <源聊天链接或名称> [目标] - 当前聊天作为目标",
      "/addtarget(/at) <目标聊天> - 当前聊天作为源（新增）",
      "/settings(/s) [规则ID] - 打开设置菜单（内联按钮）",
      "/switch(/sw) - 切换当前聊天管理的规则",
      "/use <规则ID> - 直接指定当前规则",
      "",
      "【转发规则管理】",
      "/list_rule(/lr) 或 /rules - 列出所有转发规则",
      "/delete_rule(/dr) <ID> [ID...] - 删除规则",
      "/copy_rule(/cr) <源规则ID> [目标规则ID] - 复制全部设置",
      "/newrule 名称 源 目标 - 传统方式新建规则",
      "",
      "【关键字管理】",
      "/add(/a) <关键字> [\"含 空格 的词\"]... - 添加普通关键字（按添加模式）",
      "/add_regex(/ar) <正则> [正则]... - 添加正则关键字",
      "/add_white(/aw) <关键字>... - 强制加白名单",
      "/add_all(/aa) /add_regex_all(/ara) - 对当前聊天的所有规则生效",
      "/list_keyword(/lk) - 列出所有关键字（带 ID）",
      "/remove_keyword(/rk) <词>... - 按内容删除",
      "/remove_keyword_by_id(/rkbi) <ID>... - 按 ID 删除",
      "/remove_all_keyword(/rak) <词>... - 所有规则删除指定词",
      "/clear_all_keywords(/cak) - 清空普通关键字",
      "/clear_all_keywords_regex(/cakr) - 清空正则关键字",
      "/copy_keywords(/ck) <规则ID> - 复制关键字",
      "/copy_keywords_regex(/ckr) <规则ID> - 复制正则关键字",
      "/filtermode(/fm) <模式> - 仅黑/仅白/先黑后白/先白后黑",
      "/invert black|white|both|none - 反转名单",
      "",
      "【替换规则管理】",
      "/replace(/r) <正则> [替换内容] - 添加替换规则",
      "/replace_all(/ra) <正则> [替换内容] - 所有规则生效",
      "/list_replace(/lrp) - 列出替换规则",
      "/remove_replace(/rr) <序号> - 删除",
      "/clear_all_replace(/car) - 清空",
      "/copy_replace(/crp) <规则ID> - 复制替换规则",
      "",
      "【导入导出】",
      "/export_keyword(/ek) - 导出关键字文件",
      "/export_replace(/er) - 导出替换规则文件",
      "/import_keyword(/ik) /import_regex_keyword(/irk) /import_replace(/ir) - 发送文件并在 caption 写命令",
      "",
      "【本项目额外】",
      "/id - 查看 ID  /rule /setrule /template /enablerule /delrule",
      "/aitest /aiconfig /adkw /trust /untrust /trustlist /deltrust",
      "",
      "💡 参数支持 数字ID / @username / t.me 链接 / 聊天名称 / me。",
      "用中文名称前，把该频道任意消息转发给 Bot 私聊即可登记名称。",
    ].join("\n"));
  });

  bot.command(["id", "getid"], async (ctx) => {
    await replyInContext(ctx, env, 
      [
        `用户 ID: ${ctx.from?.id ?? "-"}`,
        `聊天 ID: ${ctx.chat?.id ?? "-"}`,
        `聊天类型: ${ctx.chat?.type ?? "-"}`,
        ctx.chat?.title ? `聊天名称: ${ctx.chat.title}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  });

  bot.command(["diag", "check"], async (ctx) => {
    if (!isRealAdmin(ctx, env)) return;
    const botId = Number(String(env.BOT_TOKEN).split(":")[0]);
    const rules = await listRules(env.DB, mb);
    const statResult = await env.DB
      .prepare("SELECT source_chat, COUNT(*) AS n, MAX(created_at) AS last_at FROM processed GROUP BY source_chat")
      .all();
    const stats = new Map<string, { n: number; last_at: string }>();
    const rows = (statResult.results ?? []) as unknown as Array<{ source_chat: string; n: number; last_at: string }>;
    for (const row of rows) {
      stats.set(String(row.source_chat), { n: Number(row.n), last_at: String(row.last_at) });
    }

    const pollRows = await env.DB
      .prepare("SELECT key, value FROM settings WHERE key LIKE 'poll:last:%'")
      .all();
    const pollBaselines = new Map<string, string>();
    for (const row of (pollRows.results ?? []) as unknown as Array<{ key: string; value: string }>) {
      pollBaselines.set(String(row.key).replace("poll:last:", ""), String(row.value));
    }
    const heartbeat = await getSetting(env.DB, "poll:heartbeat");

    let webhook = "查询失败";
    try {
      const info = await ctx.api.getWebhookInfo();
      webhook = `${info.allowed_updates?.join(", ") || "全部"} / pending ${info.pending_update_count}${info.last_error_message ? ` / 错误: ${info.last_error_message}` : " / 无错误"}`;
    } catch {
      // Webhook 信息不是诊断的必要条件，继续输出规则状态
    }

    const lines: string[] = [
      "🔍 转发链路诊断",
      "",
      `Webhook: ${webhook}`,
      `规则数: ${rules.length}`,
      `轮询心跳: ${heartbeat ? `${heartbeat} UTC` : "未运行（Cron 尚未触发）"}`,
      "",
    ];
    for (const rule of rules) {
      lines.push(`#${rule.id} ${rule.name} ${rule.enabled ? "✅启用" : "⏸停用"}`);
      for (const source of rule.sources) {
        let title = source;
        let member = "未知";
        try {
          const chat = (await ctx.api.getChat(source)) as unknown as AnyObj;
          title = String(chat.title || chat.username || source);
        } catch {
          // 公开频道也可能查不到，保留 ID 即可
        }
        try {
          const m = await ctx.api.getChatMember(source, botId);
          member = m.status === "administrator" || m.status === "creator"
            ? `✅ ${m.status}（可收到频道帖子）`
            : `⚠️ ${m.status}（非管理员，收不到频道帖子）`;
        } catch {
          member = "❌ 不是成员 / 无成员列表权限（改走公开预览页轮询通道）";
        }
        const s = stats.get(source);
        const baseline = pollBaselines.get(source);
        lines.push(`  源 ${source}「${title}」`);
        lines.push(`    Bot 权限: ${member}`);
        lines.push(`    Worker 已处理: ${s ? `${s.n} 条，最近 ${s.last_at} UTC` : "0 条（从未收到该聊天消息）"}`);
        lines.push(`    轮询基线: ${baseline ? `#${baseline}（Cron 每分钟检查公开预览页）` : "未建立（等待下次 Cron）"}`);
      }
      lines.push(`  目标: ${rule.targets.join(", ") || "无"}`);
      lines.push("");
    }
    lines.push("提示：Bot 非成员的公开频道走「预览页轮询」通道（约 1 分钟延迟，纯 Cloudflare）。");
    lines.push("私有频道 / 群组仍需把 Bot 设为管理员，走实时 Webhook 通道（copyMessage 无损转发）。");
    await replyInContext(ctx, env, lines.join("\n"));
  });

  /** 手动触发一次公开频道轮询同步 */
  bot.command(["poll", "sync"], async (ctx) => {
    if (!isRealAdmin(ctx, env)) return;
    try {
      const report = await pollOnce(env);
      const lines = [
        "🔄 公开频道轮询同步完成",
        `投递 ${report.delivered} 条 / 去重跳过 ${report.skipped} 条`,
        "",
      ];
      for (const source of report.sources) {
        lines.push(
          `「${source.name}」@${source.username || "无公开用户名"}：基线 #${source.newestId}，新帖 ${source.newPosts}，投递 ${source.delivered}`,
        );
        for (const error of source.errors.slice(0, 3)) lines.push(`  ⚠️ ${error}`);
      }
      if (report.errors.length) lines.push(`全局错误：${report.errors.slice(0, 2).join("；")}`);
      lines.push("", "Cron 已配置为每分钟自动运行，通常无需手动同步。");
      await replyInContext(ctx, env, lines.join("\n"));
    } catch (error) {
      await replyInContext(ctx, env, `轮询同步失败：${String(error)}`);
    }
  });

  bot.command("newrule", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const parts = argsOf(ctx);
    const here = String(ctx.chat?.id ?? "");

    let name: string;
    let sourceTokens: string[];
    let targetTokens: string[];

    if (parts.length === 0) {
      await replyInContext(ctx, env, newRuleHelp(here));
      return;
    }
    if (parts.length === 1) {
      if (!looksLikeChat(parts[0])) {
        await replyInContext(ctx, env, `已记下名称「${parts[0]}」，还缺源和目标。\n\n${newRuleHelp(here)}`);
        return;
      }
      name = `规则-${parts[0].replace(/[^\d]/g, "").slice(-6) || "1"}`;
      sourceTokens = [parts[0]];
      targetTokens = ["me"];
    } else if (parts.length === 2) {
      if (looksLikeChat(parts[0]) && looksLikeChat(parts[1])) {
        name = `规则-${parts[0].replace(/[^\d]/g, "").slice(-6) || "1"}`;
        sourceTokens = [parts[0]];
        targetTokens = [parts[1]];
      } else {
        name = parts[0];
        sourceTokens = [parts[1]];
        targetTokens = ["me"];
      }
    } else {
      name = parts[0];
      sourceTokens = [parts[1]];
      targetTokens = [parts[2]];
    }

    try {
      const sources = await resolveMany(sourceTokens, ctx.api, here, env.DB);
      const targets = await resolveMany(targetTokens, ctx.api, here, env.DB);
      if (!sources.length || !targets.length) {
        await replyInContext(ctx, env, newRuleHelp(here));
        return;
      }
      const id = await insertRule(env.DB, name, sources, targets, defaultConfig(mb));
      await setSetting(env.DB, `active_rule:${here}`, String(id));
      await replyInContext(ctx, env, 
        [
          `✅ 规则 #${id}「${name}」已创建并设为当前聊天规则`,
          `源: ${sources.join(", ")}`,
          `目标: ${targets.join(", ")}`,
          "",
          `接下来可直接发 /add 广告 或 /replace \\*\\* 配置过滤，/settings 查看状态。`,
        ].join("\n"),
      );
    } catch (error) {
      await replyInContext(ctx, env, `创建失败: ${error instanceof Error ? error.message : String(error)}\n\n${newRuleHelp(here)}`);
    }
  });

  /**
   * 参考 TelegramForwarder：在聊天里发命令，当前聊天自动作为源或目标，
   * 命令作用于「当前聊天绑定的规则」，不需要记规则 ID。
   */
  async function bindInChat(ctx: Context, direction: "target" | "source"): Promise<void> {
    const parts = argsOf(ctx);
    const here = String(ctx.chat?.id ?? "");
    if (!parts.length) {
      await replyInContext(ctx, env, 
        direction === "target"
          ? [
              "用法: /bind <源聊天> [更多源...]",
              "在【目标】聊天里发送，当前聊天自动作为目标。",
              "例: /bind https://t.me/tgnews",
              "例: /bind @tgnews,@tgread",
              "",
              `当前聊天 ID: ${here}`,
              "反向操作: 在源聊天里发 /addtarget <目标聊天>",
            ].join("\n")
          : [
              "用法: /addtarget <目标聊天> [更多目标...]",
              "在【源】聊天里发送，当前聊天自动作为源。",
              "例: /addtarget @my_target_channel",
              "例: /addtarget -1009876543210,-1001111111111",
              "",
              `当前聊天 ID: ${here}`,
              "反向操作: 在目标聊天里发 /bind <源聊天>",
            ].join("\n"),
      );
      return;
    }

    try {
      const ids = await resolveMany(parts, ctx.api, here, env.DB);
      if (!ids.length) {
        await replyInContext(ctx, env, "没有解析到有效的聊天 ID。");
        return;
      }
      const sources = direction === "target" ? ids : [here];
      const targets = direction === "target" ? [here] : ids;
      const overlap = sources.filter((s) => targets.includes(s));
      if (overlap.length) {
        await replyInContext(ctx, env, `⚠️ 不能把聊天绑定到自己（${overlap.join(", ")}），会造成转发循环。请换一个源或目标。`);
        return;
      }

      if (direction === "target") {
        // 对齐 TelegramForwarder：/bind 每次新建一条「源 → 目标」规则；
        // 相同组合已存在时给出与原项目一致的提示。
        const rules = await listRules(env.DB, mb);
        const created: number[] = [];
        const duplicated: string[] = [];
        for (const source of sources) {
          const dup = rules.find((r) => r.sources.includes(source) && r.targets.includes(here));
          if (dup) {
            duplicated.push(`源聊天: ${await chatLabel(env.DB, source)}（规则 #${dup.id}）`);
            continue;
          }
          const srcLabel = await chatLabel(env.DB, source);
          const hereLabel = await chatLabel(env.DB, here);
          const name = `${srcLabel} → ${hereLabel}`.slice(0, 60);
          const id = await insertRule(env.DB, name, [source], [here], defaultConfig(mb));
          created.push(id);
        }
        if (created.length) {
          await setSetting(env.DB, `active_rule:${here}`, String(created[created.length - 1]));
        }
        const lines: string[] = [];
        if (created.length) {
          lines.push(
            `✅ 已创建规则: ${created.map((i) => `#${i}`).join("、")}`,
            `源: ${sources.join(", ")}`,
            `目标聊天: ${here}`,
            "",
            "已设为当前聊天规则。可继续发 /add 广告 或 /settings 配置过滤。",
          );
        }
        if (duplicated.length) {
          lines.push("", "已存在相同的转发规则:", ...duplicated, `目标聊天: ${await chatLabel(env.DB, here)}`, "如需修改请使用 /settings 命令");
        }
        await replyInContext(ctx, env, lines.join("\n"));
        return;
      }

      // /addtarget：保留「在源聊天里添加目标聊天」语义，把目标追加到当前规则
      const existing = await contextRule(ctx, env, mb);
      if (existing) {
        const added = targets.filter((id) => !existing.targets.includes(id));
        existing.targets.push(...added);
        await saveRule(env, existing, mb);
        await setSetting(env.DB, `active_rule:${here}`, String(existing.id));
        await replyInContext(ctx, env,
          added.length
            ? `✅ 已给规则 #${existing.id}「${existing.name}」新增目标: ${added.join(", ")}\n\n${ruleSummary(existing)}`
            : `这些目标已经在规则 #${existing.id} 里了。\n\n${ruleSummary(existing)}`,
        );
        return;
      }
      const title = ctx.chat?.title || ctx.chat?.username || here;
      const name = `转发自-${title}`.slice(0, 60);
      const id = await insertRule(env.DB, name, sources, targets, defaultConfig(mb));
      await setSetting(env.DB, `active_rule:${here}`, String(id));
      await replyInContext(ctx, env,
        [
          `✅ 规则 #${id}「${name}」已创建`,
          `源: ${sources.join(", ")}`,
          `目标: ${targets.join(", ")}`,
          "",
          "已设为当前聊天规则。可继续发 /add 广告、/replace \\*\\* 等配置过滤。",
        ].join("\n"),
      );
    } catch (error) {
      await replyInContext(ctx, env, `绑定失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  bot.command(["bind", "b"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await bindInChat(ctx, "target");
  });

  bot.command(["addtarget", "at"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await bindInChat(ctx, "source");
  });

  bot.command(["settings", "s"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const explicit = Number(argsOf(ctx)[0]);
    if (Number.isFinite(explicit) && explicit > 0) {
      const rule = await getRule(env.DB, explicit, mb);
      if (!rule) return void (await replyInContext(ctx, env, "规则不存在。"));
      return void (await replyInContext(ctx, env, settingsText(rule), {
        reply_markup: mainKeyboard(rule),
      }));
    }
    const rules = await listRules(env.DB, mb);
    if (!rules.length) {
      await replyInContext(ctx, env, "还没有规则。在目标聊天发 /bind <源>，或在源聊天发 /addtarget <目标>。");
      return;
    }
    const active = await contextRule(ctx, env, mb);
    await replyInContext(
      ctx,
      env,
      `⚙️ 设置 — 请选择要管理的规则${active ? `（当前: #${active.id}）` : ""}`,
      { reply_markup: rulesListKeyboard(rules) },
    );
  });

  /** /switch：列出当前聊天关联的规则，点击切换「应用当前规则」 */
  bot.command(["switch", "sw"], async (ctx) => {
    if (!isRealAdmin(ctx, env)) return;
    const here = String(ctx.chat?.id ?? "");
    const rules = await rulesForChat(env.DB, here, mb);
    if (!rules.length) {
      await replyInContext(ctx, env, "当前聊天没有任何转发规则。");
      return;
    }
    const active = String(await getSetting(env.DB, `active_rule:${here}`) ?? "");
    const kb = new InlineKeyboard();
    for (const rule of rules) {
      kb.text(
        `${String(rule.id) === active ? "✅ " : ""}#${rule.id} ${rule.name.slice(0, 22)}`,
        `sw:${here}:${rule.id}`,
      ).row();
    }
    await replyInContext(ctx, env, "请选择要管理的转发规则:", { reply_markup: kb });
  });

  bot.callbackQuery(/^sw:/, async (ctx) => {
    if (!isRealAdmin(ctx, env)) return void (await ctx.answerCallbackQuery());
    const [, chatId, ruleId] = String(ctx.callbackQuery.data).split(":");
    await setSetting(env.DB, `active_rule:${chatId}`, ruleId);
    await ctx.answerCallbackQuery(`已切换到规则 #${ruleId}`);
    const rule = await getRule(env.DB, Number(ruleId), mb);
    if (rule) {
      await ctx.editMessageText(`✅ 当前聊天已切换到规则 #${rule.id}\n\n${ruleSummary(rule)}`).catch(() => undefined);
    }
  });

  /** /settings 的内联按钮：主设置 / 媒体设置 / 其他设置 / AI 设置 */
  bot.callbackQuery(/^st:/, async (ctx) => {
    if (!isAdmin(ctx, env)) return void (await ctx.answerCallbackQuery());
    const parts = String(ctx.callbackQuery.data).split(":");
    const ruleId = Number(parts[1]);
    const action = parts[2] ?? "main";
    const value = parts[3];
    const rule = await getRule(env.DB, ruleId, mb);
    if (!rule) {
      await ctx.answerCallbackQuery("规则已不存在");
      return;
    }

    const chatId = String(ctx.callbackQuery.message?.chat.id ?? "");
    const render = async (keyboard: InlineKeyboard, text = settingsText(rule)) => {
      await ctx
        .editMessageText(text, { reply_markup: keyboard })
        .catch(() => undefined);
      await ctx.answerCallbackQuery().catch(() => undefined);
    };

    switch (action) {
      case "main": return void (await render(mainKeyboard(rule)));
      case "media": return void (await render(mediaKeyboard(rule)));
      case "other": return void (await render(otherKeyboard(rule)));
      case "ai": return void (await render(aiKeyboard(rule)));
      case "noop": return void (await ctx.answerCallbackQuery().catch(() => undefined));
      case "close":
        await ctx.deleteMessage().catch(() => undefined);
        return void (await ctx.answerCallbackQuery().catch(() => undefined));
      case "apply": {
        // 频道里发的 /settings 菜单会私发到管理员，因此把规则同时应用到
        // 菜单所在聊天以及该规则关联的所有源/目标聊天，保证「应用当前规则」语义正确。
        const chats = new Set<string>([chatId, ...rule.sources, ...rule.targets]);
        for (const id of chats) {
          if (id) await setSetting(env.DB, `active_rule:${id}`, String(rule.id));
        }
        await ctx.answerCallbackQuery(`✅ 已应用规则 #${rule.id}`);
        return void (await render(mainKeyboard(rule), `✅ 规则 #${rule.id} 已设为当前聊天规则\n\n${settingsText(rule)}`));
      }
      case "t": {
        const result = applyToggle(rule, value ?? "");
        if (result.saved) await saveRule(env, rule, mb);
        await ctx.answerCallbackQuery(result.note || "未变更").catch(() => undefined);
        const mediaKeys = new Set([
          "enable_media_type_filter", "enable_media_size_filter", "is_send_over_media_size_message",
          "enable_extension_filter", "extension_filter_mode", "media_allow_text",
        ]);
        const aiKeys = new Set(["ai_enabled", "ai_block"]);
        const kb = mediaKeys.has(value ?? "")
          ? mediaKeyboard(rule)
          : aiKeys.has(value ?? "")
            ? aiKeyboard(rule)
            : mainKeyboard(rule);
        return void (await render(kb));
      }
      case "type":
      case "ext":
      case "size":
        applyToggle(rule, action, value);
        await saveRule(env, rule, mb);
        return void (await render(mediaKeyboard(rule)));
      case "clear_keywords":
        rule.config = setKeywordEntries(rule.config, []);
        await saveRule(env, rule, mb);
        await ctx.answerCallbackQuery("已清空所有关键字");
        return void (await render(otherKeyboard(rule)));
      case "clear_replace":
        rule.config.replacements = [];
        await saveRule(env, rule, mb);
        await ctx.answerCallbackQuery("已清空替换规则");
        return void (await render(otherKeyboard(rule)));
      case "delete_confirm":
        await deleteRule(env.DB, rule.id);
        await ctx.answerCallbackQuery(`规则 #${rule.id} 已删除`);
        return void (await ctx.editMessageText(`⛔ 规则 #${rule.id}「${rule.name}」已删除`).catch(() => undefined));
      case "copy_from":
      case "sync_target": {
        if (!value) {
          const others = (await listRules(env.DB, mb)).filter((r) => r.id !== rule.id);
          if (!others.length) {
            await ctx.answerCallbackQuery("没有其他规则");
            return;
          }
          return void (await render(rulePickerKeyboard(others, rule.id, action)));
        }
        const sourceId = Number(value);
        if (action === "copy_from") {
          const source = await getRule(env.DB, sourceId, mb);
          if (!source) return void (await ctx.answerCallbackQuery("源规则不存在"));
          rule.config = {
            ...source.config,
            enableSync: rule.config.enableSync,
            syncRuleIds: rule.config.syncRuleIds,
          };
          await saveRule(env, rule, mb);
          await ctx.answerCallbackQuery(`已复制规则 #${sourceId} 的全部设置`);
        } else {
          rule.config.syncRuleIds = [sourceId];
          rule.config.enableSync = true;
          await saveRule(env, rule, mb);
          await ctx.answerCallbackQuery(`已同步到规则 #${sourceId}`);
        }
        return void (await render(mainKeyboard(rule)));
      }
      default:
        return void (await render(mainKeyboard(rule)));
    }
  });

  bot.command(["use", "select"], async (ctx) => {
    if (!isRealAdmin(ctx, env)) return;
    const id = Number(argsOf(ctx)[0]);
    if (!Number.isFinite(id)) {
      await replyInContext(ctx, env, "用法: /use <规则ID>（用 /rules 查看 ID）");
      return;
    }
    const rule = await getRule(env.DB, id, mb);
    if (!rule) {
      await replyInContext(ctx, env, "规则不存在。");
      return;
    }
    await ensureSchema(env.DB);
    await setSetting(env.DB, `active_rule:${String(ctx.chat?.id ?? "")}`, String(id));
    await replyInContext(ctx, env, `✅ 当前聊天已切换到规则 #${id}\n\n${ruleSummary(rule)}`);
  });

  /** 对齐 TelegramForwarder：/add 按当前 add_mode 添加到黑/白名单 */
  async function addKeywords(
    ctx: Context,
    opts: { isRegex?: boolean; all?: boolean; forceWhite?: boolean } = {},
  ): Promise<void> {
    const words = tokensOf(ctx);
    const here = String(ctx.chat?.id ?? "");
    const rules = opts.all
      ? await rulesForChat(env.DB, here, mb)
      : [await contextRule(ctx, env, mb)].filter((r): r is Rule => Boolean(r));
    if (!rules.length) {
      await replyInContext(ctx, env, "当前聊天还没有绑定规则，请先 /bind 或 /addtarget。");
      return;
    }
    if (!words.length) {
      await replyInContext(ctx, env, '用法: /add 广告 推广 "这是 广告"（支持引号包裹含空格的词）');
      return;
    }
    if (opts.isRegex) {
      const bad = words.find((w) => {
        try { new RegExp(w); return false; } catch { return true; }
      });
      if (bad) return void (await replyInContext(ctx, env, `正则表达式无效: ${bad}`));
    }

    let added = 0;
    let duplicates = 0;
    for (const rule of rules) {
      const isBlacklist = opts.forceWhite
        ? false
        : rule.config.addMode !== "whitelist";
      const result = addEntries(rule, words, Boolean(opts.isRegex), isBlacklist);
      added += result.added;
      duplicates += result.duplicates;
      await saveRule(env, rule, mb);
    }
    const label = opts.isRegex ? "正则关键字" : "关键字";
    await replyInContext(
      ctx,
      env,
      [
        `✅ 已添加 ${added} 个${label}${duplicates ? `（跳过重复 ${duplicates} 个）` : ""}`,
        `生效规则: ${rules.map((r) => `#${r.id}`).join("、")}`,
        `当前关键字添加模式: ${rules[0].config.addMode === "whitelist" ? "白名单" : "黑名单"}`,
        opts.forceWhite ? "（本次强制加入白名单）" : "",
        "",
        `关键字列表:\n${entryLines(rules[0])}`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  bot.command(["add", "a"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addKeywords(ctx);
  });

  bot.command(["add_regex", "ar"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addKeywords(ctx, { isRegex: true });
  });

  bot.command(["add_all", "aa"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addKeywords(ctx, { all: true });
  });

  bot.command(["add_regex_all", "ara"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addKeywords(ctx, { isRegex: true, all: true });
  });

  bot.command(["add_white", "aw"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addKeywords(ctx, { forceWhite: true });
  });

  bot.command(["list_keyword", "lk"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    const c = rule.config;
    await replyInContext(
      ctx,
      env,
      [
        `关键字列表（规则 #${rule.id}，来自 ${rule.name}）`,
        `当前关键字添加模式: ${c.addMode === "whitelist" ? "白名单" : "黑名单"}`,
        `过滤模式: ${FILTER_MODE_LABELS[c.filterMode] ?? c.filterMode}`,
        `反转黑名单: ${c.invertBlacklist ? "是" : "否"} / 反转白名单: ${c.invertWhitelist ? "是" : "否"}`,
        "",
        entryLines(rule),
        "",
        "按 ID 删除: /remove_keyword_by_id 1 2 3",
        "切换添加模式: /settings → 当前关键字添加模式",
      ].join("\n"),
    );
  });

  bot.command(["remove_keyword", "rk"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const words = tokensOf(ctx);
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    if (!words.length) return void (await replyInContext(ctx, env, "用法: /remove_keyword <关键词> ..."));
    const before = keywordEntries(rule.config).length;
    const entries = keywordEntries(rule.config).filter((e) => !words.includes(e.value));
    const legacy = (rule.config.keywords ?? []).filter((w) => !words.includes(w));
    rule.config = setKeywordEntries(rule.config, entries);
    rule.config.keywords = legacy;
    await saveRule(env, rule, mb);
    await replyInContext(
      ctx,
      env,
      `✅ 已删除 ${before - entries.length} 项。\n${entryLines(rule)}`,
    );
  });

  bot.command(["remove_keyword_by_id", "rkbi"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const ids = argsOf(ctx).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    if (!ids.length) return void (await replyInContext(ctx, env, "用法: /remove_keyword_by_id <ID> [ID...]（用 /list_keyword 查看 ID）"));
    const entries = keywordEntries(rule.config).filter((_, i) => !ids.includes(i + 1));
    rule.config = setKeywordEntries(rule.config, entries);
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 已按 ID 删除。\n${entryLines(rule)}`);
  });

  bot.command(["remove_all_keyword", "rak"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const words = tokensOf(ctx);
    const here = String(ctx.chat?.id ?? "");
    const rules = await rulesForChat(env.DB, here, mb);
    if (!rules.length) return void (await replyInContext(ctx, env, "当前聊天没有任何规则。"));
    if (!words.length) {
      for (const rule of rules) {
        rule.config = setKeywordEntries(rule.config, []);
        rule.config.keywords = [];
        await saveRule(env, rule, mb);
      }
      return void (await replyInContext(ctx, env, `✅ 已清空 ${rules.length} 条规则的所有关键字。`));
    }
    for (const rule of rules) {
      rule.config = setKeywordEntries(
        rule.config,
        keywordEntries(rule.config).filter((e) => !words.includes(e.value)),
      );
      await saveRule(env, rule, mb);
    }
    await replyInContext(ctx, env, `✅ 已从 ${rules.length} 条规则删除指定关键字。`);
  });

  bot.command(["filtermode", "fm"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const value = argsOf(ctx)[0] as FilterMode | undefined;
    if (!value || !(value in FILTER_MODE_LABELS)) {
      await replyInContext(
        ctx,
        env,
        `用法: /filtermode <模式>\n\n${Object.entries(FILTER_MODE_LABELS)
          .map(([k, label]) => `${k} = ${label}`)
          .join("\n")}`,
      );
      return;
    }
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    rule.config.filterMode = value;
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 规则 #${rule.id} 过滤模式已设为「${FILTER_MODE_LABELS[value]}」\n\n${ruleSummary(rule)}`);
  });

  bot.command("invert", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const which = (argsOf(ctx)[0] ?? "").toLowerCase();
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    if (!["black", "white", "none", "both"].includes(which)) {
      await replyInContext(ctx, env, "用法: /invert black|white|both|none（反转黑名单/白名单）");
      return;
    }
    rule.config.invertBlacklist = which === "black" || which === "both";
    rule.config.invertWhitelist = which === "white" || which === "both";
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 反转设置: 黑名单=${rule.config.invertBlacklist ? "是" : "否"} / 白名单=${rule.config.invertWhitelist ? "是" : "否"}`);
  });

  /** 对齐 TelegramForwarder：添加替换规则时自动开启「替换模式」 */
  async function addReplace(ctx: Context, all = false): Promise<void> {
    const words = tokensOf(ctx);
    const here = String(ctx.chat?.id ?? "");
    const rules = all
      ? await rulesForChat(env.DB, here, mb)
      : [await contextRule(ctx, env, mb)].filter((r): r is Rule => Boolean(r));
    if (!rules.length) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    if (!words.length) {
      await replyInContext(ctx, env, "用法: /replace <正则表达式> [替换内容]\n省略替换内容表示删除匹配内容，例: /replace \\*\\*");
      return;
    }
    try {
      new RegExp(words[0], "g");
    } catch (error) {
      await replyInContext(ctx, env, `正则无效: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const pattern = words[0];
    const replacement = words.slice(1).join(" ");
    let added = 0;
    for (const rule of rules) {
      if (rule.config.replacements.some((r) => r.pattern === pattern && r.replacement === replacement)) continue;
      rule.config.replacements.push({ pattern, replacement, flags: "g" });
      rule.config.isReplace = true;
      added++;
      await saveRule(env, rule, mb);
    }
    await replyInContext(
      ctx,
      env,
      `✅ 已添加 ${added} 条${pattern === ".*" ? "全文替换" : "正则替换"}规则: /${pattern}/g → "${replacement || "删除匹配内容"}"\n` +
        `生效规则: ${rules.map((r) => `#${r.id}`).join("、")}\n替换模式已自动开启。`,
    );
  }

  bot.command(["replace", "r"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addReplace(ctx);
  });

  bot.command(["replace_all", "ra"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    await addReplace(ctx, true);
  });

  bot.command(["list_replace", "lrp"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    const lines = rule.config.replacements.map((r, i) => `${i + 1}. /${r.pattern}/${r.flags ?? "g"} → "${r.replacement}"`);
    await replyInContext(ctx, env, `替换规则:\n${lines.join("\n") || "空"}\n\n用 /remove_replace <序号> 删除`);
  });

  bot.command(["remove_replace", "rr"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const index = Number(argsOf(ctx)[0]) - 1;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    if (!Number.isInteger(index) || index < 0 || index >= rule.config.replacements.length) {
      await replyInContext(ctx, env, "序号无效，用 /list_replace 查看。");
      return;
    }
    const [removed] = rule.config.replacements.splice(index, 1);
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 已删除 /${removed.pattern}/ → "${removed.replacement}"`);
  });

  bot.command(["rules", "list_rule", "lr"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rules = await listRules(env.DB, mb);
    if (rules.length === 0) {
      await replyInContext(ctx, env, "还没有规则，使用 /newrule 创建。");
      return;
    }
    const lines = rules.map(
      (rule) =>
        `#${rule.id} ${rule.enabled ? "✅" : "⏸"} ${rule.name}\n  源: ${rule.sources.join(", ")}\n  目标: ${rule.targets.join(", ")}\n  关键词: ${rule.config.keywordMode} / 正则: ${rule.config.regexMatch || "off"} / 大小: ${rule.config.media.maxSizeMB}MB / AI: ${rule.config.ai.enabled ? "开" : "关"}`,
    );
    await replyInContext(ctx, env, lines.join("\n\n"));
  });

  bot.command("rule", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const parts = argsOf(ctx);
    const explicit = parts.length ? Number(parts[0]) : undefined;
    const rule = await contextRule(ctx, env, mb, explicit);
    if (!rule) {
      await replyInContext(ctx, env, explicit ? "规则不存在。" : "当前聊天还没有绑定规则。用 /rules 查看全部，或 /rule <ID> 指定。");
      return;
    }
    const json = escapeHtml(JSON.stringify(rule.config, null, 2).slice(0, 3800));
    await replyInContext(ctx, env, `规则 #${rule.id} ${escapeHtml(rule.name)}\n<pre>${json}</pre>`, {
      parse_mode: "HTML",
    });
  });

  bot.command("setrule", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const raw = String(ctx.match ?? "").trim();
    const first = raw.split(/\s+/)[0] ?? "";
    const hasId = /^\d+$/.test(first);
    const json = hasId ? raw.replace(/^\s*\S+\s+/, "") : raw;
    const rule = await contextRule(ctx, env, mb, hasId ? Number(first) : undefined);
    if (!rule) {
      await replyInContext(ctx, env, "当前聊天还没有绑定规则，或规则 ID 不存在。");
      return;
    }
    try {
      const rawPatch = JSON.parse(json) as Record<string, unknown>;
      const patch = normalizeConfigPatch(rawPatch) as Partial<typeof rule.config>;
      rule.config = mergeConfig(rule.config, patch);
      rule.config.media = { ...defaultConfig(mb).media, ...rule.config.media, ...(patch.media ?? {}) };
      rule.config.parseMode = rule.config.messageMode === "HTML" ? "HTML" : "MarkdownV2";
      rule.config.linkPreview = rule.config.previewMode === "follow" ? null : rule.config.previewMode === "on";
      await saveRule(env, rule, mb);
      await replyInContext(ctx, env, `✅ 规则 #${rule.id} 已更新。使用 /rule 查看结果。`);
    } catch (error) {
      await replyInContext(ctx, env, `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  bot.command("enablerule", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const parts = argsOf(ctx);
    const flagOnly = parts.length === 1 && (parts[0] === "0" || parts[0] === "1");
    const explicit = parts.length >= 2 ? Number(parts[0]) : undefined;
    const flag = parts.length >= 2 ? parts[1] : parts[0];
    const rule = await contextRule(ctx, env, mb, explicit);
    if (!rule) {
      await replyInContext(ctx, env, flagOnly ? "当前聊天还没有绑定规则。" : "规则不存在。");
      return;
    }
    rule.enabled = flag !== "0";
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `规则 #${rule.id} 已${rule.enabled ? "启用" : "停用"}`);
  });

  bot.command("delrule", async (ctx) => {
    if (!isRealAdmin(ctx, env)) return;
    const parts = argsOf(ctx);
    const explicit = parts.length ? Number(parts[0]) : undefined;
    const rule = await contextRule(ctx, env, mb, explicit);
    if (!rule) {
      await replyInContext(ctx, env, "当前聊天还没有绑定规则，或规则 ID 不存在。");
      return;
    }
    await deleteRule(env.DB, rule.id);
    await replyInContext(ctx, env, `规则 #${rule.id}「${rule.name}」已删除`);
  });

  bot.command(["clear_all_keywords", "cak"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    const entries = keywordEntries(rule.config).filter((e) => e.isRegex);
    rule.config = setKeywordEntries(rule.config, entries);
    rule.config.keywords = [];
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 已清除规则 #${rule.id} 的所有普通关键字。`);
  });

  bot.command(["clear_all_keywords_regex", "cakr"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    const entries = keywordEntries(rule.config).filter((e) => !e.isRegex);
    rule.config = setKeywordEntries(rule.config, entries);
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 已清除规则 #${rule.id} 的所有正则关键字。`);
  });

  bot.command(["clear_all_replace", "car"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    rule.config.replacements = [];
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 已清除规则 #${rule.id} 的所有替换规则。`);
  });

  /** 复制另一条规则的关键字 / 正则关键字 / 替换规则 / 全部设置 */
  async function copyFrom(ctx: Context, kind: "keywords" | "regex" | "replace" | "all"): Promise<void> {
    const parts = argsOf(ctx);
    const sourceId = Number(parts[0]);
    const targetId = parts[1] ? Number(parts[1]) : undefined;
    if (!Number.isFinite(sourceId)) {
      await replyInContext(ctx, env, "用法: /copy_rule <源规则ID> [目标规则ID]（省略则作用于当前规则）");
      return;
    }
    const source = await getRule(env.DB, sourceId, mb);
    if (!source) return void (await replyInContext(ctx, env, `源规则 #${sourceId} 不存在。`));
    const target = targetId
      ? await getRule(env.DB, targetId, mb)
      : await contextRule(ctx, env, mb);
    if (!target) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则，或目标规则不存在。"));

    if (kind === "all") {
      target.config = { ...source.config, enableSync: target.config.enableSync, syncRuleIds: target.config.syncRuleIds };
    } else if (kind === "replace") {
      target.config.replacements = source.config.replacements.map((r) => ({ ...r }));
      target.config.isReplace = true;
    } else {
      const wanted = keywordEntries(source.config).filter((e) => e.isRegex === (kind === "regex"));
      const kept = keywordEntries(target.config).filter((e) => e.isRegex !== (kind === "regex"));
      target.config = setKeywordEntries(target.config, [...kept, ...wanted]);
    }
    await saveRule(env, target, mb);
    const label = { keywords: "普通关键字", regex: "正则关键字", replace: "替换规则", all: "全部设置" }[kind];
    await replyInContext(ctx, env, `✅ 已把规则 #${source.id} 的${label}复制到规则 #${target.id}。`);
  }

  bot.command(["copy_keywords", "ck"], (ctx) => isAdmin(ctx, env) && copyFrom(ctx, "keywords"));
  bot.command(["copy_keywords_regex", "ckr"], (ctx) => isAdmin(ctx, env) && copyFrom(ctx, "regex"));
  bot.command(["copy_replace", "crp"], (ctx) => isAdmin(ctx, env) && copyFrom(ctx, "replace"));
  bot.command(["copy_rule", "cr"], (ctx) => isAdmin(ctx, env) && copyFrom(ctx, "all"));

  bot.command(["delete_rule", "dr"], async (ctx) => {
    if (!isRealAdmin(ctx, env)) return;
    const ids = argsOf(ctx).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) {
      const rule = await contextRule(ctx, env, mb);
      if (!rule) return void (await replyInContext(ctx, env, "用法: /delete_rule <ID> [ID...]，或先 /settings 应用当前规则。"));
      ids.push(rule.id);
    }
    for (const id of ids) await deleteRule(env.DB, id);
    await replyInContext(ctx, env, `🗑 已删除规则: ${ids.map((i) => `#${i}`).join("、")}`);
  });

  async function sendDoc(ctx: Context, text: string, filename: string, caption: string): Promise<void> {
    const chat = ctx.chat as AnyObj | undefined;
    const target = !ctx.from && chat?.type === "channel" && env.ADMIN_UID
      ? env.ADMIN_UID
      : String(chat?.id ?? "");
    await ctx.api.sendDocument(target, new InputFile(new TextEncoder().encode(text), filename), { caption });
  }

  bot.command(["export_keyword", "ek"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    const entries = keywordEntries(rule.config);
    if (!entries.length) return void (await replyInContext(ctx, env, "当前规则没有任何关键字。"));
    const normal = entries.filter((e) => !e.isRegex).map((e) => `${e.value} ${e.isBlacklist ? 1 : 0}`);
    const regex = entries.filter((e) => e.isRegex).map((e) => `${e.value} ${e.isBlacklist ? 1 : 0}`);
    if (normal.length) await sendDoc(ctx, normal.join("\n"), "keywords.txt", `规则 #${rule.id} 普通关键字（每行: 关键词 1=黑/0=白）`);
    if (regex.length) await sendDoc(ctx, regex.join("\n"), "regex_keywords.txt", `规则 #${rule.id} 正则关键字`);
  });

  bot.command(["export_replace", "er"], async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    if (!rule.config.replacements.length) return void (await replyInContext(ctx, env, "当前规则没有任何替换规则。"));
    const lines = rule.config.replacements.map((r) => `${r.pattern}\t${r.replacement ?? ""}`);
    await sendDoc(ctx, lines.join("\n"), "replace_rules.txt", `规则 #${rule.id} 替换规则（制表符分隔: 正则\\t替换内容）`);
  });

  async function readDocument(ctx: Context): Promise<string | null> {
    const doc = (ctx.msg as unknown as AnyObj)?.document;
    if (!doc?.file_id) return null;
    try {
      const file = await ctx.api.getFile(String(doc.file_id));
      if (!file.file_path) return null;
      const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`);
      return response.ok ? await response.text() : null;
    } catch (error) {
      console.error("readDocument failed", error);
      return null;
    }
  }

  async function importFile(ctx: Context, kind: "keyword" | "regex" | "replace"): Promise<void> {
    if (!isAdmin(ctx, env)) return;
    const content = await readDocument(ctx);
    if (content === null) {
      await replyInContext(
        ctx,
        env,
        "请把 .txt 文件发送给 Bot，并在**文件说明(caption)**里写上对应命令，例如 /import_keyword。",
      );
      return;
    }
    const rule = await contextRule(ctx, env, mb);
    if (!rule) return void (await replyInContext(ctx, env, "当前聊天还没有绑定规则。"));
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let count = 0;
    if (kind === "replace") {
      for (const line of lines) {
        const [pattern, ...rest] = line.includes("\t") ? line.split("\t") : line.split(/\s+->\s+|\s{2,}/);
        const replacement = rest.join(" ").trim();
        if (!pattern) continue;
        try { new RegExp(pattern, "g"); } catch { continue; }
        if (rule.config.replacements.some((r) => r.pattern === pattern && r.replacement === replacement)) continue;
        rule.config.replacements.push({ pattern, replacement, flags: "g" });
        count++;
      }
      if (count) rule.config.isReplace = true;
    } else {
      const entries = keywordEntries(rule.config);
      for (const line of lines) {
        const match = line.match(/^(.*?)\s+([01])$/);
        const value = (match ? match[1] : line).trim();
        if (!value) continue;
        const isBlacklist = match ? match[2] === "1" : rule.config.addMode !== "whitelist";
        const isRegex = kind === "regex";
        if (isRegex) {
          try { new RegExp(value); } catch { continue; }
        }
        if (entries.some((e) => e.value === value && e.isRegex === isRegex && e.isBlacklist === isBlacklist)) continue;
        entries.push({ value, isRegex, isBlacklist });
        count++;
      }
      rule.config = setKeywordEntries(rule.config, entries);
    }
    await saveRule(env, rule, mb);
    await replyInContext(ctx, env, `✅ 已从文件导入 ${count} 项到规则 #${rule.id}（共 ${lines.length} 行）。`);
  }

  bot.command(["import_keyword", "ik"], (ctx) => importFile(ctx, "keyword"));
  bot.command(["import_regex_keyword", "irk"], (ctx) => importFile(ctx, "regex"));
  bot.command(["import_replace", "ir"], (ctx) => importFile(ctx, "replace"));
  bot.on("message:document", async (ctx) => {
    const caption = String((ctx.msg as unknown as AnyObj)?.caption ?? "").trim();
    const match = caption.match(/^\/(import_keyword|ik|import_regex_keyword|irk|import_replace|ir)\b/i);
    if (!match) return;
    const cmd = match[1].toLowerCase();
    await importFile(ctx, cmd.includes("replace") ? "replace" : cmd.startsWith("ir") || cmd.startsWith("import_r") ? "regex" : "keyword");
  });

  bot.command(["changelog", "cl"], async (ctx) => {
    await replyInContext(ctx, env, [
      "更新日志",
      "",
      "• 规则模型对齐 TelegramForwarder：四类关键词、四种过滤模式、反转名单、添加模式、消息/预览格式、模板、同步规则",
      "• /bind 支持聊天名称（把该频道任意消息转发给 Bot 私聊即可登记）",
      "• /settings 内联按钮菜单（主设置 / 媒体设置 / 其他设置 / AI 设置）",
      "• 全量命令：add_regex / add_all / clear_all_* / copy_* / export / import / switch / list_rule / delete_rule",
      "• 保留：AI 垃圾信息检测、20MB 媒体闸门、多源多目标",
      "• 已按需求剔除：RSS、多平台推送、AI 内容处理/翻译/总结",
    ].join("\n"));
  });

  bot.command("template", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const json = escapeHtml(JSON.stringify(defaultConfig(mb), null, 2).slice(0, 3800));
    await replyInContext(ctx, env, 
      `默认配置（用 /setrule ID &lt;JSON&gt; 修改，可只提交要改的字段）：\n<pre>${json}</pre>`,
      { parse_mode: "HTML" },
    );
  });

  bot.command("aiconfig", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const provider = env.SPAM_PROVIDER || "llm";
    const adKeywords = await getAdKeywords(env.DB);
    const lines = [
      "AI 广告拦截配置",
      `服务: ${provider}`,
      `模型: ${env.LLM_MODEL || "gpt-4o-mini"}`,
      `密钥: ${hasAIConfig(env) ? "已配置 ✅" : "未配置 ⚠️（检测将跳过，消息直接放行）"}`,
      "",
      `判定方式: 广告特征词硬匹配 → AI 变形识别`,
      `特征词 (${adKeywords.length}): ${adKeywords.join("、")}`,
      "",
      "管理词库: /adkw add 词1,词2  /adkw del 词  /adkw list  /adkw reset",
      `自动加白: 连续 ${WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT} 次通过检测`,
    ];
    await replyInContext(ctx, env, lines.join("\n"));
  });

  /** 广告特征词库管理：精准拦截，替代无差别 AI 判定 */
  bot.command("adkw", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const parts = argsOf(ctx);
    const action = (parts[0] ?? "list").toLowerCase();
    const words = await getAdKeywords(env.DB);

    if (action === "list") {
      await replyInContext(
        ctx,
        env,
        `广告特征词 (${words.length}):\n${words.map((w, i) => `${i + 1}. ${w}`).join("\n")}\n\n添加: /adkw add 词1,词2\n删除: /adkw del 词\n重置: /adkw reset`,
      );
      return;
    }
    if (action === "add") {
      const incoming = parts
        .slice(1)
        .join(" ")
        .split(/[,，、\s]+/)
        .map((w) => w.trim())
        .filter(Boolean);
      if (!incoming.length) {
        await replyInContext(ctx, env, "用法: /adkw add 彩票,互推,频道推荐");
        return;
      }
      const next = [...new Set([...words, ...incoming])];
      await setAdKeywords(env.DB, next);
      await replyInContext(
        ctx,
        env,
        `✅ 已添加 ${next.length - words.length} 个词，当前共 ${next.length} 个:\n${next.join("、")}`,
      );
      return;
    }
    if (action === "del") {
      const target = parts.slice(1).join(" ").trim();
      if (!target) {
        await replyInContext(ctx, env, "用法: /adkw del 彩票");
        return;
      }
      const next = words.filter((w) => w !== target);
      await setAdKeywords(env.DB, next);
      await replyInContext(
        ctx,
        env,
        `${next.length === words.length ? "未找到该词，当前词库未变" : `✅ 已删除「${target}」`}，当前共 ${next.length} 个:\n${next.join("、") || "(空)"}`,
      );
      return;
    }
    if (action === "reset") {
      await setAdKeywords(env.DB, [...DEFAULT_AD_KEYWORDS]);
      await replyInContext(
        ctx,
        env,
        `✅ 已恢复默认 ${DEFAULT_AD_KEYWORDS.length} 个词:\n${DEFAULT_AD_KEYWORDS.join("、")}`,
      );
      return;
    }
    await replyInContext(ctx, env, "用法: /adkw add|del|list|reset");
  });

  bot.command("aitest", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const text = String(ctx.match ?? "").trim();
    if (!text) {
      await replyInContext(ctx, env, "用法: /aitest <要检测的文本>");
      return;
    }
    if (!hasAIConfig(env)) {
      await replyInContext(ctx, env, "⚠️ 未配置 LLM_KEY / JEV_KEY，无法调用 AI 检测。");
      return;
    }
    try {
      const adKeywords = await getAdKeywords(env.DB);
      const adHit = matchAdKeywords(text, adKeywords);
      const judgment = adHit
        ? `SPAM: 命中广告特征词「${adHit}」`
        : await detectSpam(env, ctx.from?.first_name ?? "管理员", text, buildAdSystemPrompt(adKeywords));
      await replyInContext(
        ctx,
        env,
        `判定结果: ${judgment}\n是否拦截: ${isSpamVerdict(judgment) ? "是" : "否"}\n硬匹配: ${adHit ? `命中「${adHit}」` : "未命中"}`,
      );
    } catch (error) {
      await replyInContext(ctx, env, `AI 调用失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  bot.command("trust", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const userId = argsOf(ctx)[0];
    if (!userId) {
      await replyInContext(ctx, env, "用法: /trust <用户ID>（可用 /getid 获取，或回复消息查看）");
      return;
    }
    await manuallyWhitelistUser(env.DB, userId);
    await replyInContext(ctx, env, `✅ 用户 ${userId} 已手动加入白名单`);
  });

  bot.command("untrust", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const userId = argsOf(ctx)[0];
    if (!userId) {
      await replyInContext(ctx, env, "用法: /untrust <用户ID>");
      return;
    }
    await removeFromWhitelist(env.DB, userId);
    await replyInContext(ctx, env, `⚠️ 用户 ${userId} 已移出白名单，重新进入监控`);
  });

  bot.command("trustlist", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const users = await listTrusted(env.DB);
    if (users.length === 0) {
      await replyInContext(ctx, env, "白名单为空。");
      return;
    }
    await replyInContext(ctx, env, 
      users
        .map(
          (u) =>
            `${u.user_id}${u.username ? ` (@${u.username})` : ""} — ${u.whitelisted_by === "admin" ? "手动" : "自动"}`,
        )
        .join("\n"),
    );
  });

  bot.command("deltrust", async (ctx) => {
    if (!isAdmin(ctx, env)) return;
    const userId = argsOf(ctx)[0];
    if (!userId) {
      await replyInContext(ctx, env, "用法: /deltrust <用户ID>");
      return;
    }
    await deleteUserTrust(env.DB, userId);
    await replyInContext(ctx, env, `🗑 用户 ${userId} 的信任记录已删除`);
  });

  bot.on(["message", "channel_post"], async (ctx) => {
    const msg = ctx.msg as unknown as AnyObj;
    if (!msg || typeof msg !== "object") return;
    const chat = ctx.chat as AnyObj | undefined;
    if (chat?.id !== undefined) {
      await upsertChat(env.DB, {
        id: chat.id,
        title: chat.title,
        username: chat.username,
        first_name: chat.first_name,
        type: chat.type,
      });
    }

    // 把某频道的消息转发给 Bot 私聊 = 按名称登记该频道，之后可直接 /bind 中文名
    const originChat = msg.forward_origin?.chat;
    if (originChat?.id !== undefined) {
      await upsertChat(env.DB, {
        id: originChat.id,
        title: originChat.title,
        username: originChat.username,
        type: originChat.type,
      });
      if (ctx.chat?.type === "private" && isRealAdmin(ctx, env)) {
        const label = originChat.title || originChat.username || String(originChat.id);
        await replyInContext(
          ctx,
          env,
          `✅ 已登记聊天「${label}」(${originChat.id})\n现在可以在目标聊天里发 /bind ${label}`,
        );
      }
    }

    if (String(msg.text ?? msg.caption ?? "").trim().startsWith("/")) return;
    if (msg.from?.is_bot) return;

    await ensureSchema(env.DB);
    const rules = await listRules(env.DB, mb);
    const sourceChat = String(ctx.chat?.id ?? msg?.chat?.id ?? "");
    for (const rule of rules) {
      if (!rule.enabled || !rule.sources.includes(sourceChat)) continue;
      try {
        await processRule(ctx, env, rule, msg);
      } catch (error) {
        console.error("processRule failed", rule.id, error);
      }
    }
  });

  bot.catch((error) => {
    console.error("Bot error:", error);
  });

  return bot;
}
