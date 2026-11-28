/**
 * QuickGO 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/annotation/search?taxonId=3702&limit=1`
 * 返回 200 + `{numberOfHits, results:[{geneProductId, goId, goEvidence, …}], pageInfo}`。
 * 2026-11-23 实测 560 B（QGO2-01 原值复现）。
 *
 * 只核验「身份/结构」：结果非空、taxon=3702、注释关键字段齐全；
 * 不断言精确命中数（注释量每天随 GOA 更新）。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('QuickGO probe: /annotation/search 应返回对象');
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.numberOfHits !== 'number' || !Number.isSafeInteger(record.numberOfHits) || record.numberOfHits <= 0) {
    throw new Error('QuickGO probe: numberOfHits 不是正整数（空结果说明端点/参数口径变化，探活不应命中）');
  }
  if (!Array.isArray(record.results) || record.results.length === 0) {
    throw new Error('QuickGO probe: results 不是非空数组');
  }
  const first = record.results[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('QuickGO probe: results 成员不是对象');
  }
  const row = first as Record<string, unknown>;
  if (row.taxonId !== 3702) {
    throw new Error(`QuickGO probe: taxonId=${String(row.taxonId)}，不是请求的 3702`);
  }
  for (const field of ['geneProductId', 'goId', 'goEvidence', 'goAspect', 'qualifier', 'reference', 'assignedBy'] as const) {
    if (typeof row[field] !== 'string' || !(row[field] as string).trim()) {
      throw new Error(`QuickGO probe: 注释缺少 ${field}`);
    }
  }
  if (!/^GO:\d{7}$/.test(String(row.goId))) {
    throw new Error(`QuickGO probe: goId 不是 GO:xxxxxxx：${String(row.goId)}`);
  }
}
