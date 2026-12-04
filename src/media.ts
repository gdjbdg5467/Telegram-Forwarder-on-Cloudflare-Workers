export type MediaKind =
  | "photo"
  | "video"
  | "document"
  | "audio"
  | "voice"
  | "animation"
  | "sticker"
  | "video_note";

export interface MediaInfo {
  kind: MediaKind;
  fileId: string | null;
  /** 0 means the update did not include file_size. */
  sizeBytes: number;
  fileName: string | null;
}

type LooseRecord = Record<string, any>;

const KIND_KEYS: MediaKind[] = [
  "animation",
  "video_note",
  "photo",
  "video",
  "voice",
  "audio",
  "document",
  "sticker",
];

/** Detect the media attached to a Telegram message and its declared size. */
export function detectMedia(message: unknown): MediaInfo | null {
  if (!message || typeof message !== "object") return null;
  const msg = message as LooseRecord;

  for (const kind of KIND_KEYS) {
    const value = msg[kind];
    if (!value) continue;
    if (kind === "photo") {
      const sizes = Array.isArray(value) ? value : [];
      if (sizes.length === 0) continue;
      const largest = sizes.reduce((best: LooseRecord, item: LooseRecord) => {
        const a = Number(item?.file_size ?? 0);
        const b = Number(best?.file_size ?? 0);
        return a > b ? item : best;
      }, sizes[0]);
      return {
        kind,
        fileId: String(largest?.file_id ?? ""),
        sizeBytes: Math.max(0, Number(largest?.file_size ?? 0)),
        fileName: null,
      };
    }
    return {
      kind,
      fileId: value.file_id ? String(value.file_id) : null,
      sizeBytes: Math.max(0, Number(value.file_size ?? 0)),
      fileName: value.file_name ? String(value.file_name) : null,
    };
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function extensionOf(fileName: string | null): string | null {
  if (!fileName) return null;
  const index = fileName.lastIndexOf(".");
  if (index < 0 || index === fileName.length - 1) return null;
  return fileName.slice(index + 1).toLowerCase();
}
