import type { Rule, RuleConfig, RuleRow } from "./types";
import { parseRule } from "./types";

/**
 * D1 exec() splits the input on newlines, so a multi-line CREATE TABLE is
 * rejected as "incomplete input". Keep each statement as a single string and
 * run them one by one instead.
 */
const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    sources TEXT NOT NULL,
    targets TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS user_trust (
    user_id TEXT PRIMARY KEY,
    username TEXT,
    trust_status TEXT NOT NULL,
    consecutive_clean_count INTEGER DEFAULT 0,
    total_spam_count INTEGER DEFAULT 0,
    whitelisted_at INTEGER,
    whitelisted_by TEXT,
    last_message_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_trust_status ON user_trust(trust_status)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  /** 对齐 TelegramForwarder 的 chats 表：Bot 见过的聊天索引，供按名称 /bind 使用 */
  `CREATE TABLE IF NOT EXISTS chats (
    chat_id TEXT PRIMARY KEY,
    name TEXT,
    username TEXT,
    type TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS processed (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_chat TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    rule_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(source_chat, message_id, rule_id)
  )`,
];

let schemaPromise: Promise<void> | undefined;

/** Idempotent, per-isolate schema bootstrap so the worker works right after deploy. */
export function ensureSchema(db: D1Database): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      for (const statement of SCHEMA_STATEMENTS) {
        await db.prepare(statement).run();
      }
    })().catch((error: unknown) => {
      schemaPromise = undefined;
      throw error;
    });
  }
  return schemaPromise;
}

export async function listRules(db: D1Database, defaultMB: number): Promise<Rule[]> {
  const result = await db.prepare("SELECT * FROM rules ORDER BY id").all<RuleRow>();
  return (result.results ?? []).map((row) => parseRule(row, defaultMB));
}

export async function getRule(
  db: D1Database,
  id: number,
  defaultMB: number,
): Promise<Rule | undefined> {
  const row = await db.prepare("SELECT * FROM rules WHERE id = ?").bind(id).first<RuleRow>();
  return row ? parseRule(row, defaultMB) : undefined;
}

export async function insertRule(
  db: D1Database,
  name: string,
  sources: string[],
  targets: string[],
  config: RuleConfig,
): Promise<number> {
  const result = await db
    .prepare("INSERT INTO rules (name, sources, targets, config, enabled) VALUES (?, ?, ?, ?, 1)")
    .bind(name, JSON.stringify(sources), JSON.stringify(targets), JSON.stringify(config))
    .run();
  return Number(result.meta?.last_row_id ?? 0);
}

export async function updateRule(db: D1Database, rule: Rule): Promise<void> {
  await db
    .prepare("UPDATE rules SET name = ?, sources = ?, targets = ?, config = ?, enabled = ? WHERE id = ?")
    .bind(
      rule.name,
      JSON.stringify(rule.sources),
      JSON.stringify(rule.targets),
      JSON.stringify(rule.config),
      rule.enabled ? 1 : 0,
      rule.id,
    )
    .run();
}

export async function deleteRule(db: D1Database, id: number): Promise<void> {
  await db.prepare("DELETE FROM rules WHERE id = ?").bind(id).run();
}

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

export interface ChatRecord {
  chat_id: string;
  name: string;
  username: string;
  type: string;
}

/** Bot 每收到一条消息就登记一次聊天，用于按标题/名称解析 /bind 参数 */
export async function upsertChat(db: D1Database, chat: {
  id: string | number;
  title?: string;
  username?: string;
  first_name?: string;
  type?: string;
}): Promise<void> {
  const id = String(chat.id ?? "");
  if (!id) return;
  const name = chat.title || chat.first_name || (chat.username ? `@${chat.username}` : id);
  try {
    await db
      .prepare(
        `INSERT INTO chats (chat_id, name, username, type, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT(chat_id) DO UPDATE SET
           name = CASE WHEN excluded.name = excluded.chat_id THEN chats.name ELSE excluded.name END,
           username = COALESCE(excluded.username, chats.username),
           type = COALESCE(excluded.type, chats.type),
           updated_at = datetime('now')`,
      )
      .bind(id, name, chat.username ?? null, chat.type ?? null)
      .run();
  } catch (error) {
    console.warn("upsertChat failed", error);
  }
}

/** 原项目 iter_dialogs() 的等价实现：按聊天标题模糊匹配，精确优先 */
export async function findChatsByName(db: D1Database, query: string): Promise<ChatRecord[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rows = await db
    .prepare("SELECT chat_id, name, username, type FROM chats ORDER BY updated_at DESC")
    .all<ChatRecord>();
  const all = rows.results ?? [];
  const exact = all.filter((c) => (c.name ?? "").toLowerCase() === q || (c.username ?? "").toLowerCase() === q.replace(/^@/, ""));
  if (exact.length) return exact;
  return all.filter(
    (c) =>
      (c.name ?? "").toLowerCase().includes(q) ||
      (c.username ?? "").toLowerCase().includes(q.replace(/^@/, "")),
  );
}

export async function listChats(db: D1Database): Promise<ChatRecord[]> {
  const rows = await db
    .prepare("SELECT chat_id, name, username, type FROM chats ORDER BY updated_at DESC LIMIT 30")
    .all<ChatRecord>();
  return rows.results ?? [];
}

/** 精确读取单个聊天登记（轮询通道用数字 chat_id 反查公开 username，不受 listChats 上限影响） */
export async function getChatRecord(db: D1Database, chatId: string): Promise<ChatRecord | null> {
  return (
    (await db
      .prepare("SELECT chat_id, name, username, type FROM chats WHERE chat_id = ?")
      .bind(chatId)
      .first<ChatRecord>()) ?? null
  );
}

/** 当前聊天关联的所有规则，供 /add_all、/remove_all_keyword 等「对全部规则生效」命令使用 */
export async function rulesForChat(db: D1Database, chatId: string, defaultMB: number): Promise<Rule[]> {
  const rules = await listRules(db, defaultMB);
  const active = await getSetting(db, `active_rule:${chatId}`);
  return rules.filter(
    (r) => r.sources.includes(chatId) || r.targets.includes(chatId) || String(r.id) === active,
  );
}

/** Returns true if this (source, message, rule) was not seen before. */
export async function markProcessed(
  db: D1Database,
  sourceChat: string,
  messageId: number,
  ruleId: number,
): Promise<boolean> {
  const result = await db
    .prepare("INSERT OR IGNORE INTO processed (source_chat, message_id, rule_id) VALUES (?, ?, ?)")
    .bind(sourceChat, messageId, ruleId)
    .run();
  return Number(result.meta?.changes ?? 0) > 0;
}
