/**
 * 「源频道零权限」转发通道。
 *
 * Telegram Bot API 不会向非成员 Bot 推送 channel_post，也不允许 copyMessage
 * 公开频道的帖子。对于 Bot 不是成员的**公开**频道，这里定时抓取 t.me/s 预览页，
 * 复用 Webhook 通道的同一套过滤规则（关键词 / 正则 / 替换 / 20MB 闸门 / AI 垃圾检测），
 * 再由 Bot 重新投递到目标聊天。
 *
 * 与 Webhook 通道共用 processed 表去重：一旦源频道加了 Bot 管理员，实时通道会先命中，
 * 本通道自动跳过同一条消息，不会重复投递。
 */
import {
  buildAdSystemPrompt,
  detectSpam,
  getAdKeywords,
  hasAIConfig,
  isSpamVerdict,
  matchAdKeywords,
} from "./ai";
import { getChatRecord, getSetting, listRules, markProcessed, setSetting } from "./db";
import { checkKeywords, checkRegex } from "./filters";
import { parsePreviewPage, pickDownloadUrl, type PreviewPost } from "./preview";
import { transformText } from "./transform";
import type { Env, Rule } from "./types";

const UA = "Mozilla/5.0 (compatible; TelegramForwarderPoll/1.0)";
const MAX_POSTS_PER_SOURCE = 10;
const CAPTION_LIMIT = 950;
const DOWNLOAD_TIMEOUT_MS = 30000;
const MB = 1024 * 1024;
/** 普通 Bot API 通过 multipart/form-data 上传文件的上限 */
const TELEGRAM_UPLOAD_LIMIT_MB = 50;

export interface PollSourceReport {
  chatId: string;
  name: string;
  username: string;
  baseline: boolean;
  newestId: number;
  newPosts: number;
  delivered: number;
  errors: string[];
}

export interface PollReport {
  ok: boolean;
  sources: PollSourceReport[];
  delivered: number;
  skipped: number;
  errors: string[];
}

interface Upload {
  field: "photo" | "document" | "video";
  bytes: Uint8Array;
  filename: string;
  mime: string;
}

async function fetchPreview(username: string): Promise<PreviewPost[]> {
  const res = await fetch(`https://t.me/s/${encodeURIComponent(username)}`, {
    headers: { "user-agent": UA },
  });
  if (!res.ok) throw new Error(`preview HTTP ${res.status}`);
  return parsePreviewPage(await res.text(), username);
}

async function callBot(
  env: Env,
  method: string,
  params: Record<string, string | number | boolean>,
  upload?: Upload,
): Promise<void> {
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) form.append(key, String(value));
  if (upload) {
    const copy = new Uint8Array(upload.bytes.byteLength);
    copy.set(upload.bytes);
    form.append(upload.field, new Blob([copy], { type: upload.mime }), upload.filename);
  }
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form,
  });
  const json = (await res.json()) as { ok: boolean; description?: string };
  if (!json.ok) throw new Error(`${method}: ${json.description ?? res.status}`);
}

async function download(url: string, maxBytes: number): Promise<Uint8Array> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": UA },
    });
    if (!res.ok) throw new Error(`download HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new Error("declared size exceeds limit");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error("download exceeds limit");
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 借鉴 HX-CF-Drive：把远端文件流直接拼成 multipart 推给 Telegram，Worker 不缓冲整文件。
 * 仅用于公开下载直链；超过普通 Bot API 上传上限时明确拒绝，不做猜测分片。
 */
async function sendDocumentStream(
  env: Env,
  url: string,
  chatId: string,
  caption: string,
  filename: string,
  maxBytes: number,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const source = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": UA },
    });
    if (!source.ok || !source.body) throw new Error(`download HTTP ${source.status}`);
    const declared = Number(source.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new Error("declared size exceeds limit");

    const boundary = `tf${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
        `Content-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n` +
        `Content-Disposition: form-data; name="disable_content_type_detection"\r\n\r\ntrue\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="document"; filename="${filename.replace(/["\r\n]/g, "_")}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);

    if (!declared || declared <= 0) {
      // FixedLengthStream 需要精确长度；无 content-length 的源退回缓冲路径（仍受 50MB 限制）
      const bytes = await download(url, maxBytes);
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", caption);
      form.append("disable_content_type_detection", "true");
      form.append("document", new Blob([bytes], { type: "application/octet-stream" }), filename);
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, {
        method: "POST",
        body: form,
      });
      const text = await res.text();
      let json: { ok: boolean; description?: string };
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`sendDocument HTTP ${res.status}: ${text.slice(0, 120) || "empty response"}`);
      }
      if (!json.ok) throw new Error(`sendDocument: ${json.description ?? res.status}`);
      return;
    }

    // 定长 multipart：head + 源文件字节 + tail，Worker 不缓冲整个文件
    const total = head.byteLength + declared + tail.byteLength;
    const { readable, writable } = new FixedLengthStream(total);
    const writer = writable.getWriter();
    const reader = source.body.getReader();
    let received = 0;
    const pump = (async () => {
      await writer.write(head);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value?.byteLength ?? 0;
        if (received > declared || received + head.byteLength + tail.byteLength > total) {
          throw new Error("download exceeds declared size");
        }
        if (value) await writer.write(value);
      }
      if (received !== declared) throw new Error(`download size mismatch: ${received}/${declared}`);
      await writer.write(tail);
      await writer.close();
    })();

    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: readable,
    });
    await pump;
    const text = await res.text();
    let json: { ok: boolean; description?: string };
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`sendDocument HTTP ${res.status}: ${text.slice(0, 120) || "empty response"}`);
    }
    if (!json.ok) throw new Error(`sendDocument: ${json.description ?? res.status}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 组合成用于关键词 / 正则 / AI 判定的完整文本 */
export function buildRawText(post: PreviewPost): string {
  const lines: string[] = [];
  const downloadUrl = pickDownloadUrl(post.links);
  if (post.document) {
    const suffix = post.document.sizeText ? ` (${post.document.sizeText})` : "";
    // 没有可靠下载直链时明确标注，避免把「文件名文本」误认为已转发附件
    lines.push(
      downloadUrl
        ? `📎 ${post.document.name}${suffix}`
        : `📎 附件未随转发：${post.document.name}${suffix}（无公开下载直链，点原帖获取）`,
    );
  }
  if (post.text) lines.push(post.text);
  if (downloadUrl) lines.push(`⬇️ ${downloadUrl}`);
  const otherLinks = post.links.filter((link) => link !== downloadUrl).slice(0, 2);
  for (const link of otherLinks) lines.push(`🔗 ${link}`);
  lines.push(`🔗 ${post.url}`);
  return lines.join("\n");
}

function captionOf(text: string, post: PreviewPost): string {
  const withLink = `${text}\n\n🔗 ${post.url}`;
  return withLink.length <= CAPTION_LIMIT
    ? withLink
    : `${withLink.slice(0, CAPTION_LIMIT - 60)}\n…（全文见原帖）\n🔗 ${post.url}`;
}

async function deliverPost(
  env: Env,
  rule: Rule,
  post: PreviewPost,
  chatName: string,
  chatId: string,
): Promise<{ delivered: number; reason: string; error?: string }> {
  const config = rule.config;
  const raw = buildRawText(post);

  const keyword = checkKeywords(raw, config);
  if (!keyword.pass) return { delivered: 0, reason: keyword.reason };
  const regex = checkRegex(raw, config);
  if (!regex.pass) return { delivered: 0, reason: regex.reason };

  const sizeFilter = config.media?.sizeFilter !== false;
  const maxBytes = sizeFilter ? Math.max(0, config.media?.maxSizeMB ?? 20) * MB : Infinity;
  const doc = post.document;
  let mediaBlocked = false;

  if (doc) {
    if (sizeFilter && doc.sizeBytes > 0 && doc.sizeBytes > maxBytes) mediaBlocked = true;
    const ext = doc.name.split(".").pop()?.toLowerCase() ?? "";
    if (config.media?.extFilter && ext) {
      const listed = (config.media.extensions ?? []).map((e) => e.toLowerCase().replace(/^\./, ""));
      const hit = listed.includes(ext);
      if (config.media.extMode === "blacklist" ? hit : !hit) mediaBlocked = true;
    }
    if (mediaBlocked && (config.media?.oversizeAction ?? "textonly") === "drop") {
      return { delivered: 0, reason: `媒体被过滤: ${doc.name} (${doc.sizeText})` };
    }
  }

  if (config.ai?.enabled && hasAIConfig(env)) {
    const adKeywords = await getAdKeywords(env.DB);
    const adHit = matchAdKeywords(raw, adKeywords);
    let spam = false;
    let verdict = "";
    if (adHit) {
      spam = true;
      verdict = `命中广告特征词「${adHit}」`;
    } else {
      try {
        const prompt = config.ai.systemPrompt?.trim() || buildAdSystemPrompt(adKeywords);
        const judgment = await detectSpam(env, chatName, raw, prompt);
        spam = isSpamVerdict(judgment);
        verdict = judgment;
      } catch (error) {
        console.warn("poll: AI check failed, fail-open", error);
      }
    }
    if (spam && config.ai.blockSpam !== false) {
      return { delivered: 0, reason: `AI 判定广告: ${verdict}` };
    }
  }

  const date = post.date || new Date().toISOString();
  const text = transformText(raw, config, {
    sender: chatName,
    senderId: chatId,
    source: chatName,
    sourceLink: post.url,
    time: date.slice(11, 16),
    date: date.slice(0, 10),
  });

  let upload: Upload | undefined;
  let mediaMethod: "sendPhoto" | "sendVideo" | null = null;
  const downloadUrl = doc ? pickDownloadUrl(post.links) : null;
  // 文档走流式 multipart，上限取「规则闸门」与 Bot API 50MB 的较小值。
  const documentStream =
    doc && downloadUrl && !mediaBlocked
      ? {
          url: downloadUrl,
          filename: doc.name,
          maxBytes: Math.min(maxBytes, TELEGRAM_UPLOAD_LIMIT_MB * MB),
        }
      : null;
  if (!mediaBlocked) {
    if (!documentStream && post.videoUrl) {
      try {
        const bytes = await download(post.videoUrl, Math.min(maxBytes, 20 * MB));
        upload = { field: "video", bytes, filename: "video.mp4", mime: "video/mp4" };
        mediaMethod = "sendVideo";
      } catch (error) {
        console.warn("poll: video download failed (token may have expired), fallback to text", error);
      }
    }
    if (!upload && post.photoUrl) {
      try {
        const bytes = await download(post.photoUrl, Math.min(maxBytes, 10 * MB));
        upload = { field: "photo", bytes, filename: "photo.jpg", mime: "image/jpeg" };
        mediaMethod = "sendPhoto";
      } catch (error) {
        console.warn("poll: photo download failed, fallback to text", error);
      }
    }
  }

  let delivered = 0;
  let lastError: string | undefined;
  const caption = captionOf(text, post);
  for (const target of rule.targets) {
    try {
      if (documentStream) {
        await sendDocumentStream(
          env,
          documentStream.url,
          target,
          caption,
          documentStream.filename,
          documentStream.maxBytes,
        );
      } else if (upload && mediaMethod) {
        await callBot(env, mediaMethod, { chat_id: target, caption }, upload);
      } else {
        await callBot(env, "sendMessage", {
          chat_id: target,
          text: mediaBlocked ? captionOf(text, post) : text,
          disable_web_page_preview: config.previewMode === "off" || config.linkPreview === false,
        });
      }
      delivered += 1;
    } catch (error) {
      lastError = String(error);
      console.error("poll: delivery failed", target, error);
      try {
        await callBot(env, "sendMessage", { chat_id: target, text: captionOf(text, post) });
        delivered += 1;
      } catch (fallbackError) {
        console.error("poll: text fallback failed", fallbackError);
      }
    }
  }

  if (delivered === 0 && lastError && env.ADMIN_UID) {
    await callBot(env, "sendMessage", {
      chat_id: env.ADMIN_UID,
      text: `【轮询投递失败】规则 #${rule.id} ${post.url}\n${lastError}`,
    }).catch(() => undefined);
  }

  return { delivered, reason: "", error: lastError };
}

/**
 * 手动复测用：把每个源的基线回退 N 条，下一次轮询会重新处理最近 N 条新帖。
 * 已写入 processed 的消息仍会被去重，不会重复投递。
 */
export async function rewindPollBaselines(env: Env, steps = 1): Promise<number> {
  const result = await env.DB
    .prepare("UPDATE settings SET value = CAST(CAST(value AS INTEGER) - ? AS TEXT) WHERE key LIKE 'poll:last:%'")
    .bind(Math.max(1, Math.floor(steps)))
    .run();
  return Number(result.meta?.changes ?? 0);
}

/**
 * 执行一次轮询。首次遇到某个源只记录基线（不补发历史消息），避免上线时刷屏。
 * 之后只处理 ID 大于基线的新帖，并与 Webhook 通道共用 processed 去重。
 */
export async function pollOnce(env: Env): Promise<PollReport> {
  const report: PollReport = { ok: true, sources: [], delivered: 0, skipped: 0, errors: [] };
  // 心跳：/diag 与 /poll 用它判断 Cron 是否真的在自动运行
  await setSetting(env.DB, "poll:heartbeat", new Date().toISOString());
  const defaultMB = Number(env.MAX_SIZE_MB || 20);
  const rules = (await listRules(env.DB, defaultMB)).filter((rule) => rule.enabled);
  const sourceIds = [...new Set(rules.flatMap((rule) => rule.sources))];

  for (const chatId of sourceIds) {
    const chat = await getChatRecord(env.DB, chatId);
    const source: PollSourceReport = {
      chatId,
      name: chat?.name ?? chatId,
      username: chat?.username ?? "",
      baseline: false,
      newestId: 0,
      newPosts: 0,
      delivered: 0,
      errors: [],
    };
    report.sources.push(source);

    if (!chat?.username || chat.type !== "channel") {
      source.errors.push("无公开 username 或非频道，跳过（私有频道必须让 Bot 成为管理员走 Webhook 通道）");
      continue;
    }
    const username = chat.username.replace(/^@/, "");

    let posts: PreviewPost[];
    try {
      posts = await fetchPreview(username);
    } catch (error) {
      source.errors.push(String(error));
      report.errors.push(`${username}: ${String(error)}`);
      continue;
    }
    const newest = posts.length ? posts[posts.length - 1].id : 0;
    source.newestId = newest;
    const key = `poll:last:${chatId}`;
    const saved = await getSetting(env.DB, key);

    if (saved === null || posts.length === 0) {
      if (saved === null && newest > 0) {
        await setSetting(env.DB, key, String(newest));
        source.baseline = true;
      }
      continue;
    }

    const last = Number(saved) || 0;
    const fresh = posts.filter((post) => post.id > last).slice(0, MAX_POSTS_PER_SOURCE);
    source.newPosts = fresh.length;
    if (fresh.length === 0) {
      if (newest > last) await setSetting(env.DB, key, String(newest));
      continue;
    }

    const sourceRules = rules.filter((rule) => rule.sources.includes(chatId));
    for (const post of fresh) {
      for (const rule of sourceRules) {
        const firstSeen = await markProcessed(env.DB, chatId, post.id, rule.id);
        if (!firstSeen) {
          report.skipped += 1;
          continue;
        }
        try {
          const result = await deliverPost(env, rule, post, chat.name ?? username, chatId);
          source.delivered += result.delivered;
          report.delivered += result.delivered;
          if (result.reason) source.errors.push(`#${post.id}: ${result.reason}`);
          if (result.error) source.errors.push(`#${post.id}: ${result.error}`);
        } catch (error) {
          const message = `${post.url}: ${String(error)}`;
          source.errors.push(message);
          report.errors.push(message);
        }
      }
      await setSetting(env.DB, key, String(Math.max(last, post.id)));
    }
    if (newest > last) await setSetting(env.DB, key, String(newest));
  }

  report.ok = report.errors.length === 0;
  return report;
}
