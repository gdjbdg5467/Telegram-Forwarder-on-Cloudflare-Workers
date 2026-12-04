export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  BOT_SECRET: string;
  ADMIN_UID: string;
  /** 可选：管理群组 ID，垃圾信息告警发送到此群 */
  ADMIN_GID?: string;
  MAX_SIZE_MB: string;
  /** 垃圾检测服务：llm（OpenAI 兼容）或 jev，默认 llm */
  SPAM_PROVIDER?: string;
  LLM_API?: string;
  LLM_MODEL?: string;
  LLM_KEY?: string;
  JEV_KEY?: string;
}

export type KeywordMode = "off" | "whitelist" | "blacklist";
export type ListMode = "blacklist" | "whitelist";
export type OversizeAction = "drop" | "textonly";

/** 对齐 TelegramForwarder 主设置里的「过滤模式」 */
export type FilterMode =
  | "off"
  | "blacklist"
  | "whitelist"
  | "blacklist_first"
  | "whitelist_first";

export const FILTER_MODE_LABELS: Record<FilterMode, string> = {
  off: "关闭（沿用单层 keywordMode）",
  blacklist: "仅黑名单",
  whitelist: "仅白名单",
  blacklist_first: "先黑后白",
  whitelist_first: "先白后黑",
};

/** 原项目 ForwardMode 枚举值 → 内部 FilterMode */
export const FORWARD_MODE_ALIASES: Record<string, FilterMode> = {
  blacklist: "blacklist",
  whitelist: "whitelist",
  blacklist_then_whitelist: "blacklist_first",
  whitelist_then_blacklist: "whitelist_first",
  off: "off",
};

export type AddMode = ListMode;
export type MessageMode = "Markdown" | "HTML";
export type PreviewMode = "on" | "off" | "follow";

export interface Replacement {
  pattern: string;
  replacement: string;
  flags?: string;
}

export interface MediaConfig {
  /** Enable media type filtering. */
  typeFilter: boolean;
  /** blacklist = block listed types; whitelist = allow only listed types. */
  typeMode: ListMode;
  types: string[];
  /** Enable file extension filtering (documents only). */
  extFilter: boolean;
  extMode: ListMode;
  extensions: string[];
  /** Hard size gate in MB. 0 disables. Default 20. */
  maxSizeMB: number;
  /** Resolve size with getFile when the update does not include file_size. */
  strictSizeCheck: boolean;
  /** What to do when a message is blocked: drop it, or forward its text only. */
  oversizeAction: OversizeAction;
  notifyBlocked: boolean;
  /** 原项目「媒体大小过滤」总开关；false 时不做大小判定 */
  sizeFilter: boolean;
}

export interface AIConfig {
  /** 是否对该规则启用 AI 垃圾信息检测 */
  enabled: boolean;
  /** true = 判定为垃圾则不转发；false = 仅告警后仍继续转发 */
  blockSpam: boolean;
  /** 检测到垃圾信息时通知管理员 / 管理群 */
  notifyAdmin: boolean;
  /** 自定义 System Prompt，留空使用内置提示词 */
  systemPrompt: string;
}

/** 对齐原项目 keywords 表：普通/正则 × 黑/白 四个象限 */
export interface KeywordEntry {
  value: string;
  isRegex: boolean;
  isBlacklist: boolean;
}

export interface RuleConfig {
  /** 旧版单层语义；filterMode 为 off 时生效 */
  keywordMode: KeywordMode;
  keywords: string[];
  /** TelegramForwarder 风格：黑白名单分开存储 */
  blackKeywords: string[];
  whiteKeywords: string[];
  blackRegexKeywords: string[];
  whiteRegexKeywords: string[];
  /** off = 沿用旧的 keywordMode/keywords，其余为组合过滤模式 */
  filterMode: FilterMode;
  /** 反转黑名单（当白名单用）/ 反转白名单（当黑名单用） */
  invertBlacklist: boolean;
  invertWhitelist: boolean;
  /** 原项目 add_mode：决定 /add、/add_regex 添加到哪份名单 */
  addMode: AddMode;
  includeSenderInKeyword: boolean;
  /** 原项目 is_replace：替换模式总开关 */
  isReplace: boolean;
  /** 原项目 message_mode：Markdown / HTML */
  messageMode: MessageMode;
  /** 原项目 is_preview：on / off / follow */
  previewMode: PreviewMode;
  /** Non-empty regex: message text must match it to pass. */
  regexMatch: string;
  regexFlags: string;
  replacements: Replacement[];
  prepend: string;
  append: string;
  removeLinks: boolean;
  removeMentions: boolean;
  /** 兼容字段：由 messageMode / previewMode 推导 */
  parseMode: "" | "HTML" | "MarkdownV2";
  linkPreview: boolean | null;
  showSender: boolean;
  showSourceLink: boolean;
  showTime: boolean;
  templates: {
    sender: string;
    source: string;
    time: string;
  };
  /** 原项目自定义模板 */
  userinfoTemplate: string;
  timeTemplate: string;
  originalLinkTemplate: string;
  /** 原项目「同步到其他规则」 */
  enableSync: boolean;
  syncRuleIds: number[];
  media: MediaConfig;
  ai: AIConfig;
}

export function defaultConfig(maxSizeMB = 20): RuleConfig {
  return {
    keywordMode: "off",
    keywords: [],
    blackKeywords: [],
    whiteKeywords: [],
    blackRegexKeywords: [],
    whiteRegexKeywords: [],
    filterMode: "blacklist",
    invertBlacklist: false,
    invertWhitelist: false,
    addMode: "blacklist",
    includeSenderInKeyword: false,
    isReplace: false,
    messageMode: "Markdown",
    previewMode: "follow",
    regexMatch: "",
    regexFlags: "i",
    replacements: [],
    prepend: "",
    append: "",
    removeLinks: false,
    removeMentions: false,
    parseMode: "",
    linkPreview: null,
    showSender: false,
    showSourceLink: false,
    showTime: false,
    templates: {
      sender: "👤 {sender}",
      source: "📌 {source}",
      time: "🕒 {time}",
    },
    userinfoTemplate: "**{name}**",
    timeTemplate: "{time}",
    originalLinkTemplate: "原始连接：{original_link}",
    enableSync: false,
    syncRuleIds: [],
    media: {
      typeFilter: false,
      typeMode: "blacklist",
      types: ["sticker", "video_note"],
      extFilter: false,
      extMode: "blacklist",
      extensions: ["exe", "bat", "scr"],
      maxSizeMB,
      sizeFilter: true,
      strictSizeCheck: true,
      oversizeAction: "drop",
      notifyBlocked: false,
    },
    ai: {
      enabled: true,
      blockSpam: true,
      notifyAdmin: true,
      systemPrompt: "",
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把 TelegramForwarder 的字段名/枚举值映射成本项目字段，
 * 这样 /setrule 可以直接提交原项目风格的配置 JSON。
 */
export function normalizeConfigPatch(input: unknown): Record<string, unknown> {
  const patch: Record<string, unknown> = isPlainObject(input) ? { ...input } : {};
  const rename: Record<string, string> = {
    forward_mode: "filterMode",
    filter_mode: "filterMode",
    mode: "filterMode",
    add_mode: "addMode",
    is_replace: "isReplace",
    message_mode: "messageMode",
    is_preview: "previewMode",
    is_filter_user_info: "includeSenderInKeyword",
    enable_reverse_blacklist: "invertBlacklist",
    enable_reverse_whitelist: "invertWhitelist",
    is_original_sender: "showSender",
    is_original_time: "showTime",
    is_original_link: "showSourceLink",
    is_keyword_after_ai: "keywordAfterAI",
    enable_sync: "enableSync",
    userinfo_template: "userinfoTemplate",
    time_template: "timeTemplate",
    original_link_template: "originalLinkTemplate",
    selected_media_types: "mediaTypes",
    media_extensions: "mediaExtensions",
  };
  for (const [from, to] of Object.entries(rename)) {
    if (patch[from] !== undefined && patch[to] === undefined) {
      patch[to] = patch[from];
    }
    delete patch[from];
  }

  // forward_mode 枚举值映射
  if (typeof patch.filterMode === "string" && FORWARD_MODE_ALIASES[patch.filterMode]) {
    patch.filterMode = FORWARD_MODE_ALIASES[patch.filterMode];
  }
  // 兼容原项目的中文/简写
  const modeNames: Record<string, FilterMode> = {
    "仅黑名单": "blacklist",
    "仅白名单": "whitelist",
    "先黑后白": "blacklist_first",
    "先白后黑": "whitelist_first",
    "先黑名单后白名单": "blacklist_first",
    "先白名单后黑名单": "whitelist_first",
  };
  if (typeof patch.filterMode === "string" && modeNames[patch.filterMode]) {
    patch.filterMode = modeNames[patch.filterMode];
  }
  if (patch.addMode === "WHITELIST") patch.addMode = "whitelist";
  if (patch.addMode === "BLACKLIST") patch.addMode = "blacklist";
  if (patch.messageMode === "MarkdownV2") patch.messageMode = "Markdown";
  if (patch.previewMode === "FOLLOW" || patch.previewMode === "follow") patch.previewMode = "follow";
  if (patch.previewMode === "ON") patch.previewMode = "on";
  if (patch.previewMode === "OFF") patch.previewMode = "off";
  if (patch.previewMode === true) patch.previewMode = "on";
  if (patch.previewMode === false) patch.previewMode = "off";

  // 原项目媒体字段 → media 子对象
  const mediaPatch: Record<string, unknown> = isPlainObject(patch.media) ? { ...patch.media } : {};
  const mediaMap: Record<string, [string, (v: unknown) => unknown]> = {
    enable_media_type_filter: ["typeFilter", Boolean],
    enable_media_size_filter: ["sizeFilter", Boolean],
    enable_extension_filter: ["extFilter", Boolean],
    extension_filter_mode: ["extMode", (v) => String(v).toLowerCase()],
    max_media_size: ["maxSizeMB", Number],
    media_allow_text: ["oversizeAction", (v) => (v ? "textonly" : "drop")],
    is_send_over_media_size_message: ["notifyBlocked", Boolean],
    enableMediaTypeFilter: ["typeFilter", Boolean],
    enableMediaSizeFilter: ["sizeFilter", Boolean],
    enableExtensionFilter: ["extFilter", Boolean],
    extensionFilterMode: ["extMode", (v) => String(v).toLowerCase()],
    maxMediaSize: ["maxSizeMB", Number],
    mediaAllowText: ["oversizeAction", (v) => (v ? "textonly" : "drop")],
    isSendOverMediaSizeMessage: ["notifyBlocked", Boolean],
  };
  let mediaTouched = false;
  for (const [from, [to, convert]] of Object.entries(mediaMap)) {
    if (patch[from] !== undefined) {
      mediaPatch[to] = convert(patch[from]);
      delete patch[from];
      mediaTouched = true;
    }
  }
  if (Array.isArray(mediaPatch.types) || Array.isArray(patch.mediaTypes)) {
    mediaPatch.types = mediaPatch.types ?? patch.mediaTypes;
    delete patch.mediaTypes;
    mediaTouched = true;
  }
  if (Array.isArray(patch.mediaExtensions)) {
    mediaPatch.extensions = patch.mediaExtensions;
    delete patch.mediaExtensions;
    mediaTouched = true;
  }
  if (mediaTouched) patch.media = mediaPatch;

  // 原项目 keywords 对象数组 → 四个象限数组
  if (Array.isArray(patch.keywords) && patch.keywords.some(isPlainObject)) {
    const entries = patch.keywords as KeywordEntry[];
    patch.blackKeywords = entries.filter((k) => k.isBlacklist && !k.isRegex).map((k) => k.value);
    patch.whiteKeywords = entries.filter((k) => !k.isBlacklist && !k.isRegex).map((k) => k.value);
    patch.blackRegexKeywords = entries.filter((k) => k.isBlacklist && k.isRegex).map((k) => k.value);
    patch.whiteRegexKeywords = entries.filter((k) => !k.isBlacklist && k.isRegex).map((k) => k.value);
    patch.keywords = [];
  }
  return patch;
}

export function mergeConfig(base: RuleConfig, patch: Partial<RuleConfig>): RuleConfig {
  const out: Record<string, unknown> = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = { ...(out[key] as Record<string, unknown>), ...value };
    } else {
      out[key] = value;
    }
  }
  return out as unknown as RuleConfig;
}

/** 把四个象限展平成带序号的列表（序号即 /remove_keyword_by_id 用的 ID） */
export function keywordEntries(config: RuleConfig): KeywordEntry[] {
  const out: KeywordEntry[] = [];
  for (const value of config.blackKeywords ?? []) out.push({ value, isRegex: false, isBlacklist: true });
  for (const value of config.blackRegexKeywords ?? []) out.push({ value, isRegex: true, isBlacklist: true });
  for (const value of config.whiteKeywords ?? []) out.push({ value, isRegex: false, isBlacklist: false });
  for (const value of config.whiteRegexKeywords ?? []) out.push({ value, isRegex: true, isBlacklist: false });
  return out;
}

export function setKeywordEntries(config: RuleConfig, entries: KeywordEntry[]): RuleConfig {
  return {
    ...config,
    blackKeywords: entries.filter((e) => e.isBlacklist && !e.isRegex).map((e) => e.value),
    blackRegexKeywords: entries.filter((e) => e.isBlacklist && e.isRegex).map((e) => e.value),
    whiteKeywords: entries.filter((e) => !e.isBlacklist && !e.isRegex).map((e) => e.value),
    whiteRegexKeywords: entries.filter((e) => !e.isBlacklist && e.isRegex).map((e) => e.value),
  };
}

export interface RuleRow {
  id: number;
  name: string;
  enabled: number;
  sources: string;
  targets: string;
  config: string;
  created_at: string;
}

export interface Rule {
  id: number;
  name: string;
  enabled: boolean;
  sources: string[];
  targets: string[];
  config: RuleConfig;
}

export function parseRule(row: RuleRow, defaultMB: number): Rule {
  let raw: unknown = {};
  try {
    raw = JSON.parse(row.config || "{}");
  } catch {
    raw = {};
  }
  const patch = normalizeConfigPatch(raw) as Partial<RuleConfig>;
  const defaults = defaultConfig(defaultMB);
  const config = mergeConfig(defaults, patch);
  // Ensure nested defaults survive an old/partial config blob.
  config.media = { ...defaults.media, ...(patch.media ?? {}) };
  config.templates = { ...defaults.templates, ...(patch.templates ?? {}) };
  config.ai = { ...defaults.ai, ...(patch.ai ?? {}) };
  // messageMode / previewMode 是唯一真值，同步兼容字段。
  // 但显式写入的 parseMode="" 代表纯文本转发，必须原样保留，否则历史规则只要被
  // 读取/保存一次就会悄悄变成 MarkdownV2，导致源文本中的 . - ( ) 等字符解析失败。
  if (!("parseMode" in patch)) {
    config.parseMode = config.messageMode === "HTML" ? "HTML" : "MarkdownV2";
  }
  config.linkPreview = config.previewMode === "follow" ? null : config.previewMode === "on";
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    sources: safeStringArray(row.sources),
    targets: safeStringArray(row.targets),
    config,
  };
}

export function safeStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}
