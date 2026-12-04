import { WHITELIST_CONFIG, type TrustStatus, type WhitelistSource } from "./ai";

/** 用户信任度记录（表结构来自 telegram-watchdog src/db/init.ts） */
export interface UserTrust {
  user_id: string;
  username: string | null;
  trust_status: TrustStatus;
  consecutive_clean_count: number;
  total_spam_count: number;
  whitelisted_at: number | null;
  whitelisted_by: WhitelistSource | null;
  last_message_at: number | null;
  created_at: number;
}

export async function getUserTrust(
  db: D1Database,
  userId: string,
): Promise<UserTrust | null> {
  const row = await db
    .prepare("SELECT * FROM user_trust WHERE user_id = ?")
    .bind(userId)
    .first<UserTrust>();
  return row ?? null;
}

export async function createUserTrust(
  db: D1Database,
  userId: string,
  username?: string | null,
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO user_trust
       (user_id, username, trust_status, consecutive_clean_count, total_spam_count, created_at, last_message_at)
       VALUES (?, ?, 'new', 0, 0, ?, ?)`,
    )
    .bind(userId, username ?? null, now, now)
    .run();
}

export async function updateTrustStatus(
  db: D1Database,
  userId: string,
  status: TrustStatus,
  whitelistedBy?: WhitelistSource,
): Promise<void> {
  const now = Date.now();
  if (status === "trusted" && whitelistedBy) {
    await db
      .prepare(
        "UPDATE user_trust SET trust_status = ?, whitelisted_at = ?, whitelisted_by = ? WHERE user_id = ?",
      )
      .bind(status, now, whitelistedBy, userId)
      .run();
  } else {
    await db
      .prepare("UPDATE user_trust SET trust_status = ? WHERE user_id = ?")
      .bind(status, userId)
      .run();
  }
}

/** 消息通过 AI 检测后，连续通过次数 +1 */
export async function incrementCleanCount(db: D1Database, userId: string): Promise<void> {
  await db
    .prepare(
      "UPDATE user_trust SET consecutive_clean_count = consecutive_clean_count + 1, last_message_at = ? WHERE user_id = ?",
    )
    .bind(Date.now(), userId)
    .run();
}

/** 记录一条垃圾消息：重置连续通过次数，累计垃圾计数，状态转为 monitoring */
export async function recordSpam(db: D1Database, userId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE user_trust SET consecutive_clean_count = 0,
       total_spam_count = total_spam_count + 1,
       trust_status = 'monitoring', last_message_at = ? WHERE user_id = ?`,
    )
    .bind(Date.now(), userId)
    .run();
}

/** 达到自动加白条件则提升为 trusted，返回是否被提升 */
export async function checkAndPromoteToWhitelist(
  db: D1Database,
  userId: string,
): Promise<boolean> {
  const user = await getUserTrust(db, userId);
  if (!user) return false;
  const meetsRequirements =
    user.consecutive_clean_count >= WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT &&
    user.total_spam_count <= WHITELIST_CONFIG.MAX_ALLOWED_SPAM_COUNT;
  if (meetsRequirements && user.trust_status !== "trusted") {
    await updateTrustStatus(db, userId, "trusted", "auto");
    return true;
  }
  return false;
}

/** 管理员手动加白（upsert） */
export async function manuallyWhitelistUser(
  db: D1Database,
  userId: string,
  username?: string | null,
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO user_trust
       (user_id, username, trust_status, whitelisted_at, whitelisted_by, created_at, consecutive_clean_count, total_spam_count, last_message_at)
       VALUES (?, ?, 'trusted', ?, 'admin', ?, 0, 0, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         trust_status = 'trusted',
         whitelisted_at = excluded.whitelisted_at,
         whitelisted_by = 'admin',
         username = excluded.username`,
    )
    .bind(userId, username ?? null, now, now, now)
    .run();
}

/** 移出白名单，重新进入监控 */
export async function removeFromWhitelist(db: D1Database, userId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE user_trust SET trust_status = 'new', consecutive_clean_count = 0,
       total_spam_count = total_spam_count + 1,
       whitelisted_at = NULL, whitelisted_by = NULL WHERE user_id = ?`,
    )
    .bind(userId)
    .run();
}

export async function listTrusted(db: D1Database): Promise<UserTrust[]> {
  const result = await db
    .prepare("SELECT * FROM user_trust WHERE trust_status = 'trusted' ORDER BY whitelisted_at DESC")
    .all<UserTrust>();
  return result.results ?? [];
}

export async function deleteUserTrust(db: D1Database, userId: string): Promise<void> {
  await db.prepare("DELETE FROM user_trust WHERE user_id = ?").bind(userId).run();
}
