import type { RuleConfig } from "./types";

export interface TemplateVars {
  sender: string;
  source: string;
  sourceLink: string;
  time: string;
  date: string;
  senderId: string;
}

/** 同时支持本项目与原项目 TelegramForwarder 的模板变量 */
export function fillTemplate(template: string, vars: TemplateVars): string {
  return template
    .replaceAll("{name}", vars.sender)
    .replaceAll("{id}", vars.senderId)
    .replaceAll("{sender}", vars.sender)
    .replaceAll("{source}", vars.source)
    .replaceAll("{source_link}", vars.sourceLink)
    .replaceAll("{sourceLink}", vars.sourceLink)
    .replaceAll("{original_link}", vars.sourceLink)
    .replaceAll("{time}", vars.time)
    .replaceAll("{date}", vars.date);
}

/**
 * 对齐 TelegramForwarder 的 ReplaceFilter + InfoFilter：
 * is_replace 为总开关，'.*' 是全文替换，替换出错不中断转发。
 */
export function transformText(raw: string, config: RuleConfig, vars: TemplateVars): string {
  let text = raw ?? "";

  if (config.isReplace !== false) {
    for (const item of config.replacements ?? []) {
      if (!item?.pattern) continue;
      if (item.pattern === ".*") {
        text = item.replacement ?? "";
        break;
      }
      try {
        const regex = new RegExp(item.pattern, item.flags ?? "g");
        text = text.replace(regex, item.replacement ?? "");
      } catch (error) {
        console.warn("Invalid replacement regex skipped:", item.pattern, error);
      }
    }
  }

  if (config.removeLinks) text = text.replace(/https?:\/\/\S+/gi, "");
  if (config.removeMentions) text = text.replace(/@[A-Za-z0-9_]{3,}/g, "");

  const meta: string[] = [];
  if (config.showSender) meta.push(fillTemplate(config.userinfoTemplate || "**{name}**", vars));
  if (config.showSourceLink) meta.push(fillTemplate(config.originalLinkTemplate || "原始连接：{original_link}", vars));
  if (config.showTime) meta.push(fillTemplate(config.timeTemplate || "{time}", vars));

  const head = meta.join("\n");
  const prefix = fillTemplate(config.prepend ?? "", vars);
  const suffix = fillTemplate(config.append ?? "", vars);

  return [head, prefix, text, suffix].filter((part) => part !== "").join("\n").trim();
}
