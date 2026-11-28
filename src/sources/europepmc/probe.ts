/**
 * Europe PMC 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/search?query=Arabidopsis&format=json&pageSize=1`
 * 返回 200 + `{version, hitCount, resultList:{result:[record]}}`。
 * 2026-11-23 实测 200（EPM2-01 复现）。
 *
 * 只核验「身份/结构」：版本串、hitCount 为正整数、结果非空且首条带 id/source/title；
 * 不断言精确命中数（文献库每日更新）。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Europe PMC probe: 响应不是 JSON 对象');
  }
  const root = payload as Record<string, unknown>;
  if (typeof root.version !== 'string' || root.version.trim() === '') {
    throw new Error('Europe PMC probe: version 不是非空字符串');
  }
  if (typeof root.hitCount !== 'number' || !Number.isSafeInteger(root.hitCount) || root.hitCount <= 0) {
    throw new Error('Europe PMC probe: hitCount 不是正整数（空结果说明端点/参数口径变化，探活不应命中）');
  }
  const resultList = root.resultList;
  if (!resultList || typeof resultList !== 'object' || Array.isArray(resultList)) {
    throw new Error('Europe PMC probe: resultList 不是对象');
  }
  const results = (resultList as Record<string, unknown>).result;
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error('Europe PMC probe: resultList.result 不是非空数组');
  }
  const first = results[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('Europe PMC probe: resultList.result[0] 不是对象');
  }
  const row = first as Record<string, unknown>;
  for (const field of ['id', 'source', 'title'] as const) {
    if (typeof row[field] !== 'string' || (row[field] as string).trim() === '') {
      throw new Error(`Europe PMC probe: 首条结果缺少 ${field}`);
    }
  }
}
