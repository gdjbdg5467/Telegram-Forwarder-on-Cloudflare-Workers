import { InlineKeyboard } from "grammy";
import {
  FILTER_MODE_LABELS,
  keywordEntries,
  type FilterMode,
  type Rule,
} from "./types";

/** 对齐 TelegramForwarder 的 RULE_SETTINGS / MEDIA_SETTINGS / OTHER_SETTINGS 菜单 */
const FILTER_CYCLE: FilterMode[] = ["blacklist", "whitelist", "blacklist_first", "whitelist_first"];
const MEDIA_TYPES = ["photo", "video", "document", "audio", "voice"] as const;
const MEDIA_SIZES = [1, 5, 10, 20, 50, 100, 200];
const COMMON_EXTS = ["exe", "bat", "scr", "zip", "rar", "7z", "apk", "pdf", "txt", "mp4", "mp3", "jpg", "png"];

export function settingsText(rule: Rule): string {
  const c = rule.config;
  const k = keywordEntries(c);
  const bool = (v: boolean) => (v ? "开" : "关");
  return [
    `⚙️ 规则 #${rule.id}「${rule.name}」设置`,
    "",
    `是否启用规则: ${rule.enabled ? "是" : "否"}`,
    `当前关键字添加模式: ${c.addMode === "whitelist" ? "白名单" : "黑名单"}`,
    `过滤模式: ${FILTER_MODE_LABELS[c.filterMode] ?? c.filterMode}`,
    `关键字: 黑 ${k.filter((e) => e.isBlacklist).length} / 白 ${k.filter((e) => !e.isBlacklist).length}（含正则）`,
    `替换规则: ${c.replacements.length} 条 / 替换模式: ${bool(c.isReplace)}`,
    `媒体大小: ${c.media.maxSizeMB}MB / 放行文本: ${c.media.oversizeAction === "textonly" ? "开" : "关"}`,
    `AI 垃圾检测: ${bool(c.ai.enabled)} / 拦截垃圾: ${bool(c.ai.blockSpam)}`,
    "",
    "点击按钮切换设置；改动立即生效并保存。",
  ].join("\n");
}

function cd(ruleId: number, action: string): string {
  return `st:${ruleId}:${action}`;
}

function toggleRow(
  kb: InlineKeyboard,
  ruleId: number,
  left: [string, string],
  right: [string, string],
): void {
  kb.text(left[0], cd(ruleId, left[1])).text(right[0], cd(ruleId, right[1])).row();
}

export function mainKeyboard(rule: Rule): InlineKeyboard {
  const c = rule.config;
  const id = rule.id;
  const kb = new InlineKeyboard();
  kb.text(`📌 应用当前规则 (#${id})`, cd(id, "apply")).text(rule.enabled ? "✅ 是否启用规则: 是" : "⏸ 是否启用规则: 否", cd(id, "t:enable_rule")).row();
  toggleRow(kb, id,
    [`当前关键字添加模式: ${c.addMode === "whitelist" ? "白名单" : "黑名单"}`, "t:add_mode"],
    [`📥 过滤模式: ${FILTER_MODE_LABELS[c.filterMode] ?? c.filterMode}`, "t:forward_mode"]);
  toggleRow(kb, id,
    [`${c.includeSenderInKeyword ? "✅" : "⬜"} 附带发送者名称和ID过滤`, "t:is_filter_user_info"],
    [`🔄 替换模式: ${c.isReplace ? "开启" : "关闭"}`, "t:is_replace"]);
  toggleRow(kb, id,
    [`📝 消息格式: ${c.messageMode}`, "t:message_mode"],
    [`👁 预览模式: ${c.previewMode === "follow" ? "跟随原消息" : c.previewMode === "on" ? "开启" : "关闭"}`, "t:is_preview"]);
  toggleRow(kb, id,
    [`${c.invertBlacklist ? "✅" : "⬜"} 反转黑名单`, "t:reverse_blacklist"],
    [`${c.invertWhitelist ? "✅" : "⬜"} 反转白名单`, "t:reverse_whitelist"]);
  toggleRow(kb, id,
    [`${c.showSender ? "✅" : "⬜"} 原始发送者`, "t:is_original_sender"],
    [`${c.showSourceLink ? "✅" : "⬜"} 原始链接`, "t:is_original_link"]);
  toggleRow(kb, id,
    [`${c.showTime ? "✅" : "⬜"} 发送时间`, "t:is_original_time"],
    [`${c.enableSync ? "✅" : "⬜"} 同步到其他规则`, "t:enable_sync"]);
  kb.text("📹 媒体设置", cd(id, "media")).text("🔧 其他设置", cd(id, "other")).text("🤖 AI 检测", cd(id, "ai")).row();
  kb.text("❌ 关闭", cd(id, "close"));
  return kb;
}

export function mediaKeyboard(rule: Rule): InlineKeyboard {
  const c = rule.config;
  const m = c.media;
  const id = rule.id;
  const kb = new InlineKeyboard();
  toggleRow(kb, id,
    [`媒体类型过滤: ${m.typeFilter ? "开" : "关"}`, "t:enable_media_type_filter"],
    [`媒体大小过滤: ${m.sizeFilter === false ? "关" : "开"} (${m.maxSizeMB}MB)`, "t:enable_media_size_filter"]);
  kb.text("— 选择要屏蔽的媒体类型 —", cd(id, "noop")).row();
  MEDIA_TYPES.forEach((type, i) => {
    kb.text(`${m.types.includes(type) ? "✅" : "⬜"} ${type}`, cd(id, `type:${type}`));
    if (i % 3 === 2) kb.row();
  });
  kb.row();
  toggleRow(kb, id,
    [`扩展名过滤: ${m.extFilter ? "开" : "关"}`, "t:enable_extension_filter"],
    [`扩展名模式: ${m.extMode === "whitelist" ? "白名单" : "黑名单"}`, "t:extension_filter_mode"]);
  kb.text("— 选择要屏蔽的扩展名 —", cd(id, "noop")).row();
  COMMON_EXTS.forEach((ext, i) => {
    kb.text(`${m.extensions.includes(ext) ? "✅" : "⬜"} .${ext}`, cd(id, `ext:${ext}`));
    if (i % 4 === 3) kb.row();
  });
  kb.row();
  toggleRow(kb, id,
    [`超限时发送提醒: ${m.notifyBlocked ? "开" : "关"}`, "t:is_send_over_media_size_message"],
    [`放行文本: ${m.oversizeAction === "textonly" ? "开" : "关"}`, "t:media_allow_text"]);
  kb.text("— 媒体大小限制 (MB) —", cd(id, "noop")).row();
  MEDIA_SIZES.forEach((size, i) => {
    kb.text(`${m.maxSizeMB === size ? "✅" : ""}${size}`, cd(id, `size:${size}`));
    if (i % 4 === 3) kb.row();
  });
  kb.row();
  kb.text("⬅ 返回主设置", cd(id, "main")).text("❌ 关闭", cd(id, "close"));
  return kb;
}

export function otherKeyboard(rule: Rule): InlineKeyboard {
  const id = rule.id;
  const kb = new InlineKeyboard();
  kb.text("🗑 清空所有关键字", cd(id, "clear_keywords")).text("🗑 清空替换规则", cd(id, "clear_replace")).row();
  kb.text("📋 复制其它规则的设置", cd(id, "copy_from")).text("🔗 选择同步目标规则", cd(id, "sync_target")).row();
  kb.text("⛔ 删除本规则", cd(id, "delete_confirm")).row();
  kb.text("ℹ️ 模板: 用 /setrule 设置 userinfoTemplate / timeTemplate / originalLinkTemplate", cd(id, "noop")).row();
  kb.text("⬅ 返回主设置", cd(id, "main")).text("❌ 关闭", cd(id, "close"));
  return kb;
}

export function aiKeyboard(rule: Rule): InlineKeyboard {
  const c = rule.config.ai;
  const id = rule.id;
  const kb = new InlineKeyboard();
  toggleRow(kb, id,
    [`AI 垃圾检测: ${c.enabled ? "开" : "关"}`, "t:ai_enabled"],
    [`拦截垃圾消息: ${c.blockSpam ? "是" : "否"}`, "t:ai_block"]);
  kb.text("⬅ 返回主设置", cd(id, "main")).text("❌ 关闭", cd(id, "close"));
  return kb;
}

/** 返回是否需要保存，以及给用户的提示 */
export function applyToggle(rule: Rule, key: string, value?: string): { saved: boolean; note: string } {
  const c = rule.config;
  const m = c.media;
  const flip = (v: boolean) => !v;
  switch (key) {
    case "enable_rule": rule.enabled = flip(rule.enabled); break;
    case "add_mode": c.addMode = c.addMode === "blacklist" ? "whitelist" : "blacklist"; break;
    case "is_filter_user_info": c.includeSenderInKeyword = flip(c.includeSenderInKeyword); break;
    case "forward_mode": {
      const i = FILTER_CYCLE.indexOf(c.filterMode);
      c.filterMode = FILTER_CYCLE[(i + 1) % FILTER_CYCLE.length];
      break;
    }
    case "is_replace": c.isReplace = flip(c.isReplace); break;
    case "message_mode": c.messageMode = c.messageMode === "Markdown" ? "HTML" : "Markdown"; break;
    case "is_preview": c.previewMode = c.previewMode === "follow" ? "on" : c.previewMode === "on" ? "off" : "follow"; break;
    case "is_original_sender": c.showSender = flip(c.showSender); break;
    case "is_original_link": c.showSourceLink = flip(c.showSourceLink); break;
    case "is_original_time": c.showTime = flip(c.showTime); break;
    case "reverse_blacklist": c.invertBlacklist = flip(c.invertBlacklist); break;
    case "reverse_whitelist": c.invertWhitelist = flip(c.invertWhitelist); break;
    case "enable_sync": c.enableSync = flip(c.enableSync); break;
    case "enable_media_type_filter": m.typeFilter = flip(m.typeFilter); break;
    case "enable_media_size_filter": m.sizeFilter = m.sizeFilter === false; break;
    case "is_send_over_media_size_message": m.notifyBlocked = flip(m.notifyBlocked); break;
    case "enable_extension_filter": m.extFilter = flip(m.extFilter); break;
    case "extension_filter_mode": m.extMode = m.extMode === "blacklist" ? "whitelist" : "blacklist"; break;
    case "media_allow_text": m.oversizeAction = m.oversizeAction === "textonly" ? "drop" : "textonly"; break;
    case "ai_enabled": c.ai.enabled = flip(c.ai.enabled); break;
    case "ai_block": c.ai.blockSpam = flip(c.ai.blockSpam); break;
    case "type": {
      if (!value) return { saved: false, note: "" };
      m.types = m.types.includes(value) ? m.types.filter((t) => t !== value) : [...m.types, value];
      break;
    }
    case "ext": {
      if (!value) return { saved: false, note: "" };
      m.extensions = m.extensions.includes(value)
        ? m.extensions.filter((t) => t !== value)
        : [...m.extensions, value];
      break;
    }
    case "size": {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return { saved: false, note: "大小无效" };
      m.maxSizeMB = n;
      m.sizeFilter = true;
      break;
    }
    default:
      return { saved: false, note: "" };
  }
  // messageMode / previewMode 是唯一真值，兼容字段同步
  c.parseMode = c.messageMode === "HTML" ? "HTML" : "MarkdownV2";
  c.linkPreview = c.previewMode === "follow" ? null : c.previewMode === "on";
  return { saved: true, note: `已切换: ${key}` };
}

export function rulePickerKeyboard(
  rules: Rule[],
  currentRuleId: number,
  action: string,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const rule of rules.slice(0, 20)) {
    kb.text(
      `${rule.id === currentRuleId ? "✅ " : ""}#${rule.id} ${rule.name.slice(0, 18)}`,
      `st:${currentRuleId}:${action}:${rule.id}`,
    ).row();
  }
  kb.text("⬅ 返回", `st:${currentRuleId}:main`);
  return kb;
}

export function rulesListKeyboard(rules: Rule[], prefix = "st"): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const rule of rules.slice(0, 20)) {
    kb.text(`#${rule.id} ${rule.enabled ? "✅" : "⏸"} ${rule.name.slice(0, 20)}`, `${prefix}:${rule.id}:main`).row();
  }
  return kb;
}
