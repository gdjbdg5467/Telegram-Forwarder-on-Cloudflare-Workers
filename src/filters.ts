import { extensionOf, formatBytes, type MediaInfo } from "./media";
import { keywordEntries, type KeywordEntry, type RuleConfig } from "./types";

export interface FilterResult {
  pass: boolean;
  reason: string;
}

function matchAny(text: string, list: string[]): string | undefined {
  const lower = text.toLowerCase();
  return list.find((keyword) => keyword && lower.includes(keyword.toLowerCase()));
}

/** 合并新旧两套名单：旧版 keywords 按 keywordMode 并入对应名单，保证老规则不失效 */
export function effectiveKeywordLists(config: RuleConfig): { black: string[]; white: string[] } {
  const entries = keywordEntries(config);
  const legacy = config.keywords ?? [];
  if (legacy.length) {
    for (const value of legacy) {
      entries.push({
        value,
        isRegex: false,
        isBlacklist: config.keywordMode !== "whitelist",
      });
    }
  }
  return {
    black: [...new Set(entries.filter((e) => e.isBlacklist && !e.isRegex).map((e) => e.value).filter(Boolean))],
    white: [...new Set(entries.filter((e) => !e.isBlacklist && !e.isRegex).map((e) => e.value).filter(Boolean))],
  };
}

function matches(entries: KeywordEntry[], text: string): string | undefined {
  for (const entry of entries) {
    if (!entry.value) continue;
    if (!entry.isRegex) {
      if (text.toLowerCase().includes(entry.value.toLowerCase())) return entry.value;
      continue;
    }
    try {
      if (new RegExp(entry.value).test(text)) return entry.value;
    } catch {
      // 与 TelegramForwarder 一致：非法正则跳过，不中断转发
    }
  }
  return undefined;
}

/**
 * 严格对齐 TelegramForwarder utils/common.py 的 check_keywords：
 * 关键词分「普通/正则 × 黑/白」四个象限，支持 仅黑 / 仅白 / 先黑后白 / 先白后黑，
 * 且「反转黑名单 / 反转白名单」只在对应组合模式里作为第二重名单生效。
 */
export function checkKeywords(text: string, config: RuleConfig): FilterResult {
  const mode = config.filterMode ?? "off";
  if (mode === "off") {
    if (config.keywordMode === "off" || (config.keywords ?? []).length === 0) {
      return { pass: true, reason: "" };
    }
    const hit = matchAny(text, config.keywords);
    if (config.keywordMode === "whitelist") {
      return hit ? { pass: true, reason: "" } : { pass: false, reason: "未命中白名单关键词" };
    }
    return hit
      ? { pass: false, reason: `命中黑名单关键词: ${hit}` }
      : { pass: true, reason: "" };
  }

  const entries = keywordEntries(config);
  const legacy = config.keywords ?? [];
  if (legacy.length) {
    for (const value of legacy) {
      entries.push({ value, isRegex: false, isBlacklist: config.keywordMode !== "whitelist" });
    }
  }
  const black = entries.filter((e) => e.isBlacklist);
  const white = entries.filter((e) => !e.isBlacklist);
  const blackHit = matches(black, text);
  const whiteHit = matches(white, text);
  const reject = (reason: string): FilterResult => ({ pass: false, reason });
  const pass: FilterResult = { pass: true, reason: "" };

  switch (mode) {
    case "blacklist": // 仅黑名单
      if (blackHit) return reject(`命中黑名单关键词: ${blackHit}`);
      if (config.invertWhitelist && whiteHit) return reject(`命中反转后的白名单: ${whiteHit}`);
      return pass;

    case "whitelist": // 仅白名单
      if (!whiteHit) return reject("未命中白名单关键词");
      if (config.invertBlacklist && !blackHit) return reject("未命中反转后的黑名单（第二重白名单）");
      return pass;

    case "whitelist_first": // 先白后黑
      if (!whiteHit) return reject("[先白后黑] 未命中白名单关键词");
      if (config.invertBlacklist) {
        if (!blackHit) return reject("[先白后黑] 未命中反转后的黑名单（第二重白名单）");
      } else if (blackHit) {
        return reject(`[先白后黑] 命中黑名单关键词: ${blackHit}`);
      }
      return pass;

    case "blacklist_first": // 先黑后白
      if (blackHit) return reject(`[先黑后白] 命中黑名单关键词: ${blackHit}`);
      if (config.invertWhitelist) {
        if (whiteHit) return reject(`[先黑后白] 命中反转后的白名单: ${whiteHit}`);
      } else if (!whiteHit) {
        return reject("[先黑后白] 未命中白名单关键词");
      }
      return pass;

    default:
      return pass;
  }
}

export function checkRegex(text: string, config: RuleConfig): FilterResult {
  if (!config.regexMatch) return { pass: true, reason: "" };
  try {
    const regex = new RegExp(config.regexMatch, config.regexFlags || "");
    return regex.test(text)
      ? { pass: true, reason: "" }
      : { pass: false, reason: "未通过正则匹配" };
  } catch (error) {
    console.warn("Invalid regexMatch, skipping:", error);
    return { pass: true, reason: "" };
  }
}

function inList(value: string, list: string[]): boolean {
  const lower = value.toLowerCase();
  return list.some((item) => item.toLowerCase() === lower);
}

export async function checkMedia(
  media: MediaInfo | null,
  config: RuleConfig,
  resolveSize?: (fileId: string) => Promise<number>,
): Promise<FilterResult> {
  if (!media) return { pass: true, reason: "" };

  const mc = config.media;
  let sizeBytes = media.sizeBytes;

  if (mc.typeFilter) {
    const matched = inList(media.kind, mc.types);
    const blocked = mc.typeMode === "blacklist" ? matched : !matched;
    if (blocked) {
      return { pass: false, reason: `媒体类型被过滤: ${media.kind}` };
    }
  }

  const ext = extensionOf(media.fileName);
  if (mc.extFilter && ext) {
    const matched = inList(ext, mc.extensions);
    const blocked = mc.extMode === "blacklist" ? matched : !matched;
    if (blocked) {
      return { pass: false, reason: `文件扩展名被过滤: .${ext}` };
    }
  }

  if (mc.sizeFilter !== false && mc.maxSizeMB > 0) {
    // Some updates omit file_size for certain media; resolve it via getFile.
    if (sizeBytes === 0 && mc.strictSizeCheck && media.fileId && resolveSize) {
      try {
        sizeBytes = await resolveSize(media.fileId);
      } catch (error) {
        console.warn("getFile failed, size gate skipped:", error);
      }
    }
    if (sizeBytes > 0) {
      const limit = mc.maxSizeMB * 1024 * 1024;
      if (sizeBytes > limit) {
        return {
          pass: false,
          reason: `媒体超过 ${mc.maxSizeMB} MB 限制 (${formatBytes(sizeBytes)})`,
        };
      }
    }
  }

  return { pass: true, reason: "" };
}
