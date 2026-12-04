/**
 * 公开频道预览页（https://t.me/s/<username>）解析器。
 *
 * Bot API 无法向非成员 Bot 推送 channel_post，也无法 copyMessage 公开频道的帖子。
 * 对于「源频道不加 Bot」的公开频道，这条通道通过定时抓取预览页来补齐消息。
 * 本文件只做纯解析，不依赖任何 Cloudflare / Telegram 运行时，便于单元测试。
 */

export interface PreviewPost {
  id: number;
  date: string;
  /** 正文纯文本（保留换行） */
  text: string;
  /** 正文中出现的外部链接（GitHub Release 等） */
  links: string[];
  /** 图片 CDN 直链，可直接下载后重新上传 */
  photoUrl: string | null;
  /** 视频 CDN 直链（带时效 token，需抓取后尽快使用） */
  videoUrl: string | null;
  /** 附件名与预览页给出的大小 */
  document: { name: string; sizeText: string; sizeBytes: number } | null;
  /** 原帖链接 */
  url: string;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&nbsp;": " ",
  "&#39;": "'",
  "&#33;": "!",
  "&#x27;": "'",
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39|#33|#x27);/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)));
}

/** 预览页的正文 HTML → 可读纯文本，保留换行与链接文字 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:div|p)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** "1.7 MB" / "820 KB" / "36.4 MB" → bytes */
export function parseSize(text: string): number {
  const m = text.match(/([\d.]+)\s*(B|KB|MB|GB)\b/i);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = m[2].toUpperCase();
  const factor = unit === "GB" ? 1024 ** 3 : unit === "MB" ? 1024 ** 2 : unit === "KB" ? 1024 : 1;
  return Math.round(n * factor);
}

/** 从正文按钮 / 链接中挑出真正可下载的文件直链 */
export function pickDownloadUrl(links: string[]): string | null {
  return (
    links.find((link) => /\/releases\/download\//i.test(link)) ??
    links.find((link) => /\.(apk|zip|rar|7z|pdf|epub|mp4|mp3|xapk|apks)(\?|$)/i.test(link)) ??
    null
  );
}

function extractPhotoUrl(block: string): string | null {
  for (const match of block.matchAll(/background-image:\s*url\(([^)]+)\)/g)) {
    let url = decodeEntities(match[1]).replace(/["']/g, "").trim();
    if (!/cdn\d*\.telesco\.pe|cdn-telegram/i.test(url)) continue;
    if (url.startsWith("//")) url = "https:" + url;
    if (url.startsWith("http")) return url;
  }
  return null;
}

/** 预览页视频直链带 token 且有时效，只在本次抓取周期内有效 */
function extractVideoUrl(block: string): string | null {
  for (const match of block.matchAll(/<video[^>]*\bsrc="([^"]+)"/g)) {
    let url = decodeEntities(match[1]).trim();
    if (!/^https?:\/\//.test(url)) continue;
    if (!/cdn\d*\.telesco\.pe|cdn-telegram/i.test(url)) continue;
    return url;
  }
  return null;
}

function extractLinks(block: string): string[] {
  return [...block.matchAll(/href="(https?:\/\/[^"]+)"/g)]
    .map((m) => decodeEntities(m[1]))
    .filter((url) => !/^https?:\/\/(?:t\.me|telegram\.org)\//i.test(url))
    .filter((url, index, all) => all.indexOf(url) === index);
}

/** 解析整个预览页，返回按消息 ID 升序排列的帖子 */
export function parsePreviewPage(html: string, username: string): PreviewPost[] {
  const blocks = html.split('class="tgme_widget_message_wrap').slice(1);
  const posts: PreviewPost[] = [];

  for (const block of blocks) {
    const idMatch = block.match(new RegExp(`data-post="${username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(\\d+)"`));
    if (!idMatch) continue;
    const id = Number(idMatch[1]);
    if (!Number.isFinite(id)) continue;

    const date = (block.match(/datetime="([^"]+)"/) || [])[1] ?? "";
    const textHtml = (block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/) || [])[1] ?? "";
    const links = extractLinks(block);
    const docTitle = (block.match(/tgme_widget_message_document_title[^>]*>([^<]+)</) || [])[1];
    const docExtra = (block.match(/tgme_widget_message_document_extra[^>]*>([^<]+)</) || [])[1];

    posts.push({
      id,
      date,
      text: htmlToText(textHtml),
      links,
      photoUrl: extractPhotoUrl(block),
      videoUrl: extractVideoUrl(block),
      document: docTitle
        ? {
            name: decodeEntities(docTitle).trim(),
            sizeText: decodeEntities(docExtra ?? "").trim(),
            sizeBytes: parseSize(docExtra ?? ""),
          }
        : null,
      url: `https://t.me/${username}/${id}`,
    });
  }

  return posts.sort((a, b) => a.id - b.id);
}
