import { noul, TypeSafeClient } from "@typesafe-ai/sdk";
import type { Env } from "./types";

/**
 * 广告特征词库：只拦截命中这些词的引流/博彩广告，不再无差别拦截软件推荐。
 * 默认值来自用户观察到的 TG 广告词，可用 /adkw 命令增删。
 */
export const DEFAULT_AD_KEYWORDS = [
  "频道推荐",
  "互推",
  "快搜",
  "彩票",
  "8T娱乐城",
  "娱乐城",
  "博彩",
  "百家乐",
  "老虎机",
  "棋牌游戏",
  "注册送",
  "返水",
  "加群领",
  "推广群",
  "互换群",
  "涨粉",
  "刷粉",
] as const;

/** 归一化：忽略大小写、空白与标点，让「8T 娱乐城」「8T-娱乐城」也能命中 */
export function normalizeAdText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\u00a0\u200b-\u200f\ufeff]/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** 命中返回原词，未命中返回 null */
export function matchAdKeywords(text: string, keywords: string[]): string | null {
  const normalized = normalizeAdText(text);
  if (!normalized) return null;
  for (const keyword of keywords) {
    const needle = normalizeAdText(keyword);
    if (needle && normalized.includes(needle)) return keyword;
  }
  return null;
}

export async function getAdKeywords(db: D1Database): Promise<string[]> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'ad_keywords'")
    .first<{ value: string }>();
  if (!row?.value) return [...DEFAULT_AD_KEYWORDS];
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed as string[];
    }
  } catch {
    // 配置损坏时回退到默认词库
  }
  return [...DEFAULT_AD_KEYWORDS];
}

export async function setAdKeywords(db: D1Database, keywords: string[]): Promise<void> {
  await db
    .prepare(
      "INSERT INTO settings (key, value) VALUES ('ad_keywords', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(JSON.stringify(keywords))
    .run();
}

/** 精准拦截提示词：只认广告特征词及其变形，软件/模块推荐一律放行 */
export function buildAdSystemPrompt(keywords: string[]): string {
  return `你是一个 Telegram 频道广告识别助手。请只判定明确属于广告引流的消息为 SPAM。

【需要拦截】仅当消息命中以下广告特征词（含加空格、拆字、表情隔开、谐音等变形）时判 SPAM：
${keywords.join(" / ")}

【必须放行】
- 软件、模块、App 的介绍、更新日志、版本说明、下载链接
- 技术教程、开源项目、工具分享、资源分享
- 即使出现「免费」「分享」「下载」「简介」「订阅」等词，只要不含上面的广告特征，一律 CLEAN

【判定规则】
- 只有明确命中上述广告特征才 SPAM
- 不确定时一律 CLEAN，宁可漏拦不可误拦
- 回复格式：SPAM:原因（50 字以内） 或 CLEAN`;
}

/** 垃圾信息检测 System Prompt（来自 telegram-watchdog） */
export const SPAM_DETECTION_SYSTEM_PROMPT = `你是一个专业的垃圾信息检测助手。你的任务是判断 Telegram 消息是否为垃圾信息。
垃圾信息包括但不限于：
1. 商业广告和营销信息
2. 诈骗、钓鱼信息
3. 恶意链接或病毒传播
4. 骚扰、辱骂、不当内容
5. 未经允许的推广信息

判断标准：
- 考虑发送者的姓名和消息内容
- 注意识别伪装的广告（如使用表情符号、特殊字符）
- 识别常见的诈骗话术和模式
- 注意多语言的垃圾信息

回复格式：
- 如果是垃圾信息，请以 "SPAM:" 开头，后面简要说明理由（50字以内）
- 如果不是垃圾信息，只回复 "CLEAN"

注意：
- 保持严格的判断标准，避免误判
- 当不确定时，倾向于判定为 CLEAN`;

/** 垃圾信息检测 User Prompt 模板（来自 telegram-watchdog） */
export const SPAM_DETECTION_USER_PROMPT = `请判断以下消息是否为垃圾信息：

发送者姓名: {{senderName}}
消息内容：{{messageText}}`;

export function fillPromptTemplate(
  template: string,
  variables: Record<string, string>,
): string {
  let result = template;
  for (const [key, value] of Object.entries(variables)) {
    result = result.replace(new RegExp(`{{${key}}}`, "g"), String(value));
  }
  return result;
}

/** 白名单系统配置（来自 telegram-watchdog src/config.ts） */
export const WHITELIST_CONFIG = {
  /** 自动加白所需的连续通过次数 */
  REQUIRED_CLEAN_COUNT: 3,
  /** 允许的最大垃圾消息次数（0 = 从未被标记） */
  MAX_ALLOWED_SPAM_COUNT: 0,
  /** 自动加白时是否通知管理员 */
  NOTIFY_ADMIN_ON_AUTO_WHITELIST: true,
} as const;

export type TrustStatus = "new" | "trusted" | "monitoring";
export type WhitelistSource = "auto" | "admin";

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  error?: { message?: string };
}

export interface CallAIOptions {
  model?: string;
  temperature?: number;
  timeoutMs?: number;
}

/** 通用 OpenAI 兼容 API 调用，使用 fetch，避免引入 Node SDK */
export async function callAI(
  env: Env,
  systemPrompt: string,
  userPrompt: string,
  options?: CallAIOptions,
): Promise<string> {
  if (!env.LLM_KEY) throw new Error("Missing required environment variable: LLM_KEY");
  const base = (env.LLM_API || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = options?.model || env.LLM_MODEL || "gpt-4o-mini";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 15000);
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LLM_KEY}`,
      },
      body: JSON.stringify({
        model,
        temperature: options?.temperature ?? 0.3,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`AI API HTTP ${response.status}: ${detail}`);
    }
    const data = (await response.json()) as ChatCompletionResponse;
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("AI 返回空响应");
    return content.trim();
  } finally {
    clearTimeout(timer);
  }
}

/** 是否配置了可用的 AI 检测服务 */
export function hasAIConfig(env: Env): boolean {
  return (env.SPAM_PROVIDER ?? "llm") === "jev"
    ? Boolean(env.JEV_KEY)
    : Boolean(env.LLM_KEY);
}

/** 判断 AI 返回的判定结果是否为垃圾信息 */
export function isSpamVerdict(judgment: string): boolean {
  return judgment.trim().toUpperCase().startsWith("SPAM");
}

/**
 * 垃圾信息检测。返回 "SPAM:原因" 或 "CLEAN"。
 * 支持 llm（OpenAI 兼容接口）与 jev（TypeSafe Jev）两种服务。
 */
export async function detectSpam(
  env: Env,
  senderName: string,
  messageText: string,
  systemPrompt?: string,
): Promise<string> {
  if ((env.SPAM_PROVIDER ?? "llm") === "jev") {
    if (!env.JEV_KEY) throw new Error("Missing required environment variable: JEV_KEY");
    const { answers } = await new TypeSafeClient({
      apiKey: env.JEV_KEY,
      timeout: 5000,
      retry: { maxRetries: 0 },
    }).systemOne({
      model: "jev-latest",
      state: { senderName, messageText },
      questions: {
        spam: noul(
          "Is `messageText` from `senderName` unwanted spam, advertising, a scam, phishing, harassment, or malicious content in a one-to-one conversation? Judge the message itself; when uncertain, lean toward legitimate conversation.",
          {
            true: "Unwanted promotion, scam, phishing, harassment, or malicious content",
            false: "Legitimate conversation or uncertain intent",
          },
        ),
      },
    });
    const probability = answers.spam?.noul;
    if (
      typeof probability !== "number" ||
      !Number.isFinite(probability) ||
      probability < 0 ||
      probability > 1
    ) {
      throw new Error("Jev API returned an invalid spam probability");
    }
    return probability >= 0.85 ? `SPAM: Jev 垃圾概率 ${probability.toFixed(2)}` : "CLEAN";
  }

  const userPrompt = fillPromptTemplate(SPAM_DETECTION_USER_PROMPT, {
    senderName,
    messageText,
  });
  return callAI(
    env,
    systemPrompt?.trim() || SPAM_DETECTION_SYSTEM_PROMPT,
    userPrompt,
  );
}
