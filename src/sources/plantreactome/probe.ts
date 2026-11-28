/**
 * Plant Reactome 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/data/species/all` 返回 145 个物种对象（2026-11-23 实测）。
 * 只核验「身份/结构」——数组非空、对象字段齐全、水稻在目录里；
 * 不断言精确物种数（release 页写 139，API 实测 145，两个口径都在 manifest 里记着）。
 */
export function validateProbe(payload: unknown): void {
  if (!Array.isArray(payload)) {
    throw new Error('Plant Reactome probe: /data/species/all 应返回数组（空数组也说明端点变化，探活不应命中）');
  }
  if (payload.length < 100) {
    throw new Error(`Plant Reactome probe: 物种目录只有 ${payload.length} 条，低于实测口径的下限 100`);
  }
  let hasRice = false;
  for (const item of payload) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Plant Reactome probe: 物种数组成员不是对象');
    }
    const record = item as Record<string, unknown>;
    if (typeof record.displayName !== 'string' || !record.displayName.trim()) {
      throw new Error('Plant Reactome probe: 物种缺少 displayName');
    }
    if (typeof record.taxId !== 'string' && typeof record.taxId !== 'number') {
      throw new Error('Plant Reactome probe: 物种缺少 taxId');
    }
    if (typeof record.abbreviation !== 'string') {
      throw new Error('Plant Reactome probe: 物种缺少 abbreviation');
    }
    if (record.displayName === 'Oryza sativa') hasRice = true;
  }
  if (!hasRice) throw new Error('Plant Reactome probe: 目录里没有 Oryza sativa，端点内容与实测口径不符');
}
