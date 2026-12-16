/**
 * 4 KB UTF-8 渲染预算。
 *
 * 复用核心层 `truncateToBytes`（逐码点累加，不切断多字节字符），并保留一条
 * 明确的截断标记：模型看到「已截断」才会缩小查询范围，而不是把半截数据当全量。
 *
 * 溯源尾注必须完整：正文可以截，版本与 SHA-256 不能丢——丢了就无法复核这次调用
 * 到底读到了什么。所以预算是「正文 + 标记 + 尾注 ≤ 上限」一起算的。
 */

import { DEFAULT_MAX_BYTES, truncateToBytes, utf8Bytes } from '../core/format.js';

export const TRUNCATION_MARKER = '\n…（输出已按 4 KB UTF-8 预算截断；请缩小查询范围或分批查询）';

function markerForBudget(maxBytes: number): string {
  if (maxBytes === DEFAULT_MAX_BYTES) return TRUNCATION_MARKER;
  const label = maxBytes % 1024 === 0 ? `${maxBytes / 1024} KB` : `${maxBytes} B`;
  return `\n…（输出已按 ${label} UTF-8 预算截断；请缩小查询范围或分批查询）`;
}

export interface RenderedText {
  readonly text: string;
  /** 最终文本的 UTF-8 字节数（≤ maxBytes）。 */
  readonly bytes: number;
  readonly truncated: boolean;
}

/** 按 UTF-8 字节上限渲染一段纯文本。 */
export function renderWithinBudget(text: string, maxBytes = DEFAULT_MAX_BYTES): RenderedText {
  const clipped = truncateToBytes(text, maxBytes);
  if (!clipped.truncated) return { text: clipped.text, bytes: utf8Bytes(clipped.text), truncated: false };

  // 标记本身也要算进预算；极端小的预算下宁可只剩标记。
  const markerText = markerForBudget(maxBytes);
  const markerBytes = utf8Bytes(markerText);
  const budget = Math.max(0, maxBytes - markerBytes);
  const body = truncateToBytes(text, budget);
  const rendered = `${body.text}${markerBytes <= maxBytes ? markerText : ''}`;
  if (utf8Bytes(rendered) <= maxBytes) return { text: rendered, bytes: utf8Bytes(rendered), truncated: true };
  const fallback = truncateToBytes(rendered, maxBytes);
  return { text: fallback.text, bytes: utf8Bytes(fallback.text), truncated: true };
}

/**
 * 渲染「正文 + 溯源尾注」：尾注永远完整保留，正文按剩余预算截断。
 * `tail` 自身超过预算时（异常配置）优先保留尾注的前缀并标记截断。
 */
export function renderWithTail(body: string, tail: string, maxBytes = DEFAULT_MAX_BYTES): RenderedText {
  const tailBytes = utf8Bytes(tail);
  if (tailBytes >= maxBytes) {
    const clippedTail = truncateToBytes(tail, maxBytes);
    return { text: clippedTail.text, bytes: utf8Bytes(clippedTail.text), truncated: true };
  }
  const bodyBudget = maxBytes - tailBytes;
  const clipped = truncateToBytes(body, bodyBudget);
  if (!clipped.truncated) {
    const text = `${clipped.text}${tail}`;
    return { text, bytes: utf8Bytes(text), truncated: false };
  }
  const markerText = markerForBudget(maxBytes);
  const markerBytes = utf8Bytes(markerText);
  const marker = markerBytes <= bodyBudget ? markerText : '';
  const body2 = truncateToBytes(body, Math.max(0, bodyBudget - utf8Bytes(marker)));
  const text = `${body2.text}${marker}${tail}`;
  return { text, bytes: utf8Bytes(text), truncated: true };
}
