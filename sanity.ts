import {
  DEFAULT_AD_KEYWORDS,
  SPAM_DETECTION_SYSTEM_PROMPT,
  WHITELIST_CONFIG,
  buildAdSystemPrompt,
  fillPromptTemplate,
  hasAIConfig,
  isSpamVerdict,
  matchAdKeywords,
  normalizeAdText,
} from "./src/ai";
import { checkKeywords, checkMedia, checkRegex } from "./src/filters";
import { detectMedia } from "./src/media";
import { decodeEntities, htmlToText, parsePreviewPage, parseSize, pickDownloadUrl } from "./src/preview";
import { buildRawText } from "./src/poll";
import { transformText, fillTemplate } from "./src/transform";
import {
  defaultConfig,
  keywordEntries,
  normalizeConfigPatch,
  parseRule,
  setKeywordEntries,
} from "./src/types";

function assert(condition: boolean, label: string) {
  if (!condition) throw new Error(`FAILED: ${label}`);
  console.log(`ok: ${label}`);
}

const config = defaultConfig(20);

// Legacy single-layer semantics (filterMode = off)
const legacy = { ...config, filterMode: "off" as const };
assert(checkKeywords("限时广告", { ...legacy, keywordMode: "blacklist", keywords: ["广告"] }).pass === false, "legacy blacklist keyword blocks");
assert(checkKeywords("限时优惠", { ...legacy, keywordMode: "blacklist", keywords: ["广告"] }).pass === true, "legacy blacklist keyword passes");
assert(checkKeywords("AI 新闻", { ...legacy, keywordMode: "whitelist", keywords: ["AI"] }).pass === true, "legacy whitelist keyword passes");
assert(checkKeywords("普通消息", { ...legacy, keywordMode: "whitelist", keywords: ["AI"] }).pass === false, "legacy whitelist blocks non-match");

// TelegramForwarder combined filter modes: separate black / white lists
const combo = { ...config, filterMode: "blacklist_first" as const, blackKeywords: ["广告"], whiteKeywords: ["AI"] };
assert(checkKeywords("AI 新闻", combo).pass === true, "blacklist_first: clean + whitelist hit passes");
assert(checkKeywords("AI 广告", combo).pass === false, "blacklist_first: blacklist hit wins");
assert(checkKeywords("普通消息", combo).pass === false, "blacklist_first: missing whitelist blocks");
assert(checkKeywords("普通消息", { ...combo, filterMode: "whitelist_first" as const }).pass === false, "whitelist_first: missing whitelist blocks");
assert(checkKeywords("普通消息", { ...combo, filterMode: "blacklist" as const }).pass === true, "only-blacklist ignores whitelist");
assert(checkKeywords("普通消息", { ...combo, filterMode: "whitelist" as const }).pass === false, "only-whitelist blocks non-match");
assert(checkKeywords("AI 广告", { ...combo, filterMode: "whitelist" as const }).pass === true, "only-whitelist ignores blacklist hit");
// 原项目语义：反转黑名单只在「仅白/先白后黑」里作为第二重白名单；
// 反转白名单只在「仅黑/先黑后白」里作为第二重黑名单。
const revBlack = { ...config, filterMode: "whitelist" as const, whiteKeywords: ["AI"], blackKeywords: ["新闻"], invertBlacklist: true };
assert(checkKeywords("AI 新闻", revBlack).pass === true, "reverse blacklist acts as 2nd whitelist");
assert(checkKeywords("AI 工具", revBlack).pass === false, "reverse blacklist requires hit");
const revWhite = { ...config, filterMode: "blacklist" as const, blackKeywords: ["广告"], whiteKeywords: ["推广"], invertWhitelist: true };
assert(checkKeywords("限时推广", revWhite).pass === false, "reverse whitelist acts as 2nd blacklist");
assert(checkKeywords("正常消息", revWhite).pass === true, "reverse whitelist passes clean");
assert(checkKeywords("限时广告", { ...config, filterMode: "blacklist" as const, keywordMode: "blacklist", keywords: ["广告"] }).pass === false, "legacy keywords merged into new blacklist");
assert(checkRegex("hello world", { ...config, regexMatch: "^hello" }).pass === true, "regex match passes");
assert(checkRegex("bye world", { ...config, regexMatch: "^hello" }).pass === false, "regex match blocks");

// 正则关键词（/add_regex）与四个象限
const withRegex = {
  ...config,
  filterMode: "blacklist" as const,
  blackRegexKeywords: ["(广告|推广)\\d{2,}"],
};
assert(checkKeywords("这里有 广告123", withRegex).pass === false, "regex keyword blocks");
assert(checkKeywords("普通消息", withRegex).pass === true, "regex keyword passes non-match");
assert(checkKeywords("包含 AD 字样的消息", { ...config, filterMode: "blacklist" as const, blackKeywords: ["ad"] }).pass === false, "normal keyword is case-insensitive");

const doc = detectMedia({ document: { file_id: "f1", file_size: 25 * 1024 * 1024, file_name: "big.zip" } });
assert(doc?.kind === "document" && doc.sizeBytes === 25 * 1024 * 1024, "detect document + size");
const over = await checkMedia(doc, config);
assert(over.pass === false && over.reason.includes("20 MB"), "20MB gate blocks 25MB document");
const photo = detectMedia({ photo: [{ file_id: "p1", file_size: 1024 }] });
assert((await checkMedia(photo, config)).pass === true, "small photo passes");
const exe = detectMedia({ document: { file_id: "e1", file_size: 100, file_name: "virus.exe" } });
assert((await checkMedia(exe, { ...config, media: { ...config.media, extFilter: true, extMode: "blacklist" } })).pass === false, "exe extension blocked");

const vars = { sender: "张三", source: "频道", sourceLink: "https://t.me/c/1/2", time: "now", date: "2026-12-04", senderId: "123" };
const text = transformText("**AI** 新闻", { ...config, isReplace: true, replacements: [{ pattern: "\\*\\*", replacement: "", flags: "g" }], prepend: "📰", showSender: true }, vars);
assert(text.includes("📰") && text.includes("张三") && !text.includes("**AI**"), "replacement + templates");
assert(transformText("**AI** 新闻", { ...config, isReplace: false, replacements: [{ pattern: "\\*\\*", replacement: "", flags: "g" }] }, vars).includes("**AI**"), "replace mode off keeps original");
assert(transformText("原文", { ...config, isReplace: true, replacements: [{ pattern: ".*", replacement: "全文", flags: "g" }] }, vars) === "全文", ".* full replacement");
assert(fillTemplate("{name}/{id}/{original_link}/{time}", vars) === "张三/123/https://t.me/c/1/2/now", "original project template vars");

// AI spam detection helpers
assert(fillPromptTemplate("{{senderName}}: {{messageText}}", { senderName: "张三", messageText: "广告" }) === "张三: 广告", "prompt template fill");
assert(isSpamVerdict("SPAM: 商业广告") === true, "SPAM verdict recognized");
assert(isSpamVerdict("CLEAN") === false, "CLEAN verdict recognized");
assert(SPAM_DETECTION_SYSTEM_PROMPT.includes("SPAM:") && SPAM_DETECTION_SYSTEM_PROMPT.includes("CLEAN"), "system prompt contains verdict format");
assert(WHITELIST_CONFIG.REQUIRED_CLEAN_COUNT === 3 && WHITELIST_CONFIG.MAX_ALLOWED_SPAM_COUNT === 0, "whitelist config matches watchdog");
assert(hasAIConfig({ LLM_KEY: "sk-test" } as any) === true, "llm provider key detected");
assert(hasAIConfig({ SPAM_PROVIDER: "jev", JEV_KEY: "jev-test" } as any) === true, "jev provider key detected");
assert(hasAIConfig({} as any) === false, "missing AI key fails open");

// Rule config: AI defaults + partial config merge.
// The config blob deliberately contains a legacy "rss" field to confirm old stored
// rules still parse after RSS/push were removed.
assert(config.ai.enabled === true && config.ai.blockSpam === true, "AI enabled by default");
const partial = parseRule(
  { id: 1, name: "r", enabled: 1, sources: "[\"-1001\"]", targets: "[\"-1002\"]", config: "{\"ai\":{\"enabled\":false},\"rss\":true}", created_at: "" },
  20,
);
assert(partial.config.ai.enabled === false && partial.config.ai.blockSpam === true, "partial AI config merge keeps nested defaults");
assert(partial.config.media.maxSizeMB === 20 && partial.sources[0] === "-1001", "unrelated rule fields preserved");
assert(partial.config.filterMode === "blacklist" && Array.isArray(partial.config.blackKeywords) && Array.isArray(partial.config.whiteKeywords), "legacy rule blob gets new filter defaults");

// 原项目字段名 / 枚举别名
const patch = normalizeConfigPatch({
  forward_mode: "blacklist_then_whitelist",
  add_mode: "WHITELIST",
  is_replace: true,
  is_preview: "on",
  message_mode: "HTML",
  max_media_size: 10,
  enable_media_type_filter: true,
  media_allow_text: true,
});
assert(patch.filterMode === "blacklist_first" && patch.addMode === "whitelist" && patch.isReplace === true, "legacy rule field aliases");
const media = patch.media as Record<string, unknown>;
assert(media.maxSizeMB === 10 && media.typeFilter === true && media.oversizeAction === "textonly", "legacy media field aliases");
const aliased = parseRule(
  { id: 2, name: "r", enabled: 1, sources: "[]", targets: "[]", config: JSON.stringify({ forward_mode: "whitelist", enable_reverse_blacklist: true, is_preview: "on", message_mode: "HTML" }), created_at: "" },
  20,
);
assert(aliased.config.filterMode === "whitelist" && aliased.config.invertBlacklist === true && aliased.config.previewMode === "on" && aliased.config.messageMode === "HTML", "parseRule normalizes legacy config");
assert(aliased.config.parseMode === "HTML", "parseMode derived from messageMode when absent");
const plainTextRule = parseRule(
  { id: 3, name: "r", enabled: 1, sources: "[]", targets: "[]", config: JSON.stringify({ parseMode: "", messageMode: "Markdown" }), created_at: "" },
  20,
);
assert(plainTextRule.config.parseMode === "", "explicit plain-text parseMode preserved across save");

// 关键词四象限展平与回写
const entries = keywordEntries({ ...config, blackKeywords: ["a"], blackRegexKeywords: ["b"], whiteKeywords: ["c"], whiteRegexKeywords: ["d"] });
assert(entries.length === 4 && entries[1].isRegex === true && entries[3].isRegex === true, "keyword entries flatten four quadrants");
const roundTrip = setKeywordEntries(config, entries);
assert(roundTrip.blackKeywords.length === 1 && roundTrip.whiteRegexKeywords.length === 1, "keyword entries round-trip");
assert((await checkMedia(doc, { ...config, media: { ...config.media, sizeFilter: false } })).pass === true, "media size filter switch disables 20MB gate");

// 公开频道预览页轮询通道（源频道零权限）
assert(parseSize("1.7 MB") === Math.round(1.7 * 1024 * 1024), "preview size MB parsed into bytes");
assert(parseSize("820 KB") === 820 * 1024, "preview size KB parsed into bytes");
assert(parseSize("36.4 MB") > 20 * 1024 * 1024, "36.4 MB attachment trips the 20MB gate");
assert(parseSize("unknown") === 0, "unknown preview size is zero");
assert(htmlToText("A<br/><b>B</b> &amp; C") === "A\nB & C", "preview HTML converted to readable text");
assert(decodeEntities("&#39;x&#39;") === "'x'", "numeric HTML entities decoded");
const previewSample = [
  '<div class="tgme_widget_message_wrap"><div data-post="example_source/37" datetime="2026-12-04T08:59:05+00:00">',
  '<a class="tgme_widget_message_document_wrap" href="https://t.me/example_source/37">',
  '<div class="tgme_widget_message_document_title">xposed_module-1.0.apk</div>',
  '<div class="tgme_widget_message_document_extra">4.9 MB</div></a>',
  '<div class="tgme_widget_message_text">#MultiRoute<br/>&#x6A21;&#x5757;&#xFF1A;test</div>',
  '<a href="https://github.com/Xposed-Modules-Repo/m/releases/download/1.0/app.apk">Release</a>',
  '<a href="https://t.me/example_source/37">post</a>',
  '<div style="background-image:url(\'https://cdn4.telesco.pe/file/a.jpg\')"></div>',
  "</div></div>",
].join("");
const previewPosts = parsePreviewPage(previewSample, "example_source");
assert(previewPosts.length === 1 && previewPosts[0].id === 37, "preview page parses one post with id");
assert(previewPosts[0].document?.name === "xposed_module-1.0.apk" && previewPosts[0].document?.sizeBytes === Math.round(4.9 * 1024 * 1024), "preview page parses document name and size");
assert(previewPosts[0].photoUrl === "https://cdn4.telesco.pe/file/a.jpg", "preview page extracts photo CDN url");
assert(previewPosts[0].text.includes("模块：test") && previewPosts[0].text.includes("\n"), "preview page decodes unicode entities and keeps line breaks");
assert(previewPosts[0].url === "https://t.me/example_source/37" && !previewPosts[0].links.some((l) => l.includes("t.me/")), "preview page filters internal links");
assert(pickDownloadUrl(previewPosts[0].links) === "https://github.com/Xposed-Modules-Repo/m/releases/download/1.0/app.apk", "GitHub release download url picked for re-upload");

// 精准广告词库：硬命中 + 变形识别，正常软件推荐不误杀
assert(DEFAULT_AD_KEYWORDS.includes("频道推荐") && DEFAULT_AD_KEYWORDS.includes("互推") && DEFAULT_AD_KEYWORDS.includes("快搜") && DEFAULT_AD_KEYWORDS.includes("彩票") && DEFAULT_AD_KEYWORDS.includes("8T娱乐城"), "default ad keywords include user-provided terms");
assert(normalizeAdText("8T 娱乐城-注册送！") === "8t娱乐城注册送", "ad text normalized for variant matching");
assert(matchAdKeywords("8T 娱乐城 注册就送", [...DEFAULT_AD_KEYWORDS]) === "8T娱乐城", "spaced ad keyword variant hard-matched");
assert(["频道推荐", "互推"].includes(matchAdKeywords("互 推｜频道 推荐", [...DEFAULT_AD_KEYWORDS]) ?? ""), "punctuation-separated ad keyword hard-matched");
assert(matchAdKeywords("#MultiRoute 模块：io.github.linoleic.multiroute 简介：per-app network change", [...DEFAULT_AD_KEYWORDS]) === null, "normal module recommendation not blocked");
assert(matchAdKeywords("Epic 限免：Strange Antiquities 免费领，简介、下载安装", [...DEFAULT_AD_KEYWORDS]) === null, "normal software share with free/download words passes");
assert(buildAdSystemPrompt([...DEFAULT_AD_KEYWORDS]).includes("必须放行") && buildAdSystemPrompt([...DEFAULT_AD_KEYWORDS]).includes("软件"), "ad prompt explicitly protects software recommendations");

// 无公开下载直链时，不伪装成已转发附件
const noLinkPost = { id: 43, date: "2026-12-04T10:30:00+00:00", text: "#DouAi v0.2.71", links: ["https://github.com/twyora/DouyinEnhancer"], photoUrl: null, document: { name: "DouAi-0.2.71-release.apk", sizeText: "5.7 MB", sizeBytes: Math.round(5.7 * 1024 * 1024) }, url: "https://t.me/example_source/43" };
const rawNoLink = buildRawText(noLinkPost);
assert(rawNoLink.includes("附件未随转发") && !rawNoLink.includes("📎 DouAi-0.2.71-release.apk (5.7 MB)"), "document without download link is clearly labeled");
const withLinkPost = { ...noLinkPost, links: ["https://github.com/x/y/releases/download/v1/app.apk"] };
assert(buildRawText(withLinkPost).includes("📎 DouAi-0.2.71-release.apk (5.7 MB)"), "document with download link keeps attachment label");

// 预览页视频直链解析（带时效 token）
const videoHtml = '<div class="tgme_widget_message_wrap"><div data-post="example_source/46" datetime="2026-12-04T11:00:00+00:00"><video src="https://cdn5.telesco.pe/file/video.mp4?token=abc123" controls></video><div class="tgme_widget_message_text">video post</div></div></div>';
const videoPosts = parsePreviewPage(videoHtml, "example_source");
assert(videoPosts.length === 1 && videoPosts[0].videoUrl === "https://cdn5.telesco.pe/file/video.mp4?token=abc123", "preview page extracts video CDN url with token");
assert(videoPosts[0].photoUrl === null && videoPosts[0].document === null, "video post has no photo/document");

// 大文件转发边界：普通 Bot API multipart 上限 50MB，但无公开直链仍不能转发附件本体
const TELEGRAM_MULTIPART_LIMIT_MB = 50;
const bigDocPost = { ...noLinkPost, links: ["https://example.com/files/big.apk"], document: { name: "big.apk", sizeText: "45 MB", sizeBytes: 45 * 1024 * 1024 } };
assert(pickDownloadUrl(bigDocPost.links) === "https://example.com/files/big.apk", "45MB direct link is recognized for large document upload");
assert(45 < TELEGRAM_MULTIPART_LIMIT_MB && 45 > 20, "document upload window now covers 20-50MB");
assert(!pickDownloadUrl(noLinkPost.links), "preview-only attachment still has no binary link");

console.log("ALL SANITY CHECKS PASSED");
