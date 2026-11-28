import { UpstreamShapeError } from '../../core/errors.js';

/**
 * Kew PAFTOL 的**树文本**判定（Newick 形状）。
 *
 * 为什么必须单独做、不能只靠共享层：本源的正文不是 JSON，共享层按
 * `expectText: true` 读出来后会按「非空文本 = 有数据载荷」归为 `DATA`。
 * 但 Apache/WAF 的 HTML 错误页同样是「非空文本」——不判 Newick 形状就会把
 * `<html>…</html>` 当成一棵树落盘。所以源层在落盘前必须过这一关。
 *
 * 只判**外形**（以 `(` 开头、以 `;` 结尾、括号配平），不判拓扑与支持值语义；
 * 解析正确性由离线 fixture 测试保证。
 */
export function assertNewickText(text: unknown, url: string): void {
  if (typeof text !== 'string') {
    throw new UpstreamShapeError('树正文不是文本（不是 Newick）', { url });
  }
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed === '') {
    throw new UpstreamShapeError('树正文为空（0 字节或只有空白）', { url });
  }
  if (!trimmed.startsWith('(')) {
    throw new UpstreamShapeError('树正文不是以 ( 开头的 Newick（可能是 HTML 错误页或改版）', { url });
  }
  if (!trimmed.endsWith(';')) {
    throw new UpstreamShapeError('树正文缺少结尾分号（Newick 被截断或不是 Newick）', { url });
  }
  let depth = 0;
  for (const char of trimmed) {
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) throw new UpstreamShapeError('树正文括号不配平（多了右括号）', { url });
    }
  }
  if (depth !== 0) throw new UpstreamShapeError('树正文括号不配平（未闭合的左括号）', { url });
}

/**
 * `npm run probe` 的源级断言。
 *
 * 本源的探活端点是静态 Newick（`treeoflife.4.0.order.tree`），manifest 标 T2 /
 * `expect: 'any'`，探活脚本只看状态码；这里仍提供断言，供测试与将来改探活口径时复用。
 */
export function validateProbe(payload: unknown): void {
  assertNewickText(payload, 'https://sftp.kew.org/pub/treeoflife/current_release/tree/species/treeoflife.4.0.order.tree');
}
