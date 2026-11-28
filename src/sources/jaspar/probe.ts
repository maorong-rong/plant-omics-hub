/**
 * JASPAR 源级探活断言（`npm run probe` 调用）。
 *
 * 探活端点是矩阵详情 `GET /api/v1/matrix/MA0570/`（base ID，上游总是返回该 base 的
 * 最新版本，比钉死 `.3` 更耐上游换版）。它同时覆盖三件事：
 * 「JSON 能解析」「矩阵存在」「PFM 与物种结构还在」。
 *
 * 不断言具体版本号、class 文本或共识序列——上游换版时这些会合理变化，
 * 不该把探活判红；但 `base_id`、`tax_group=plants`、PFM 四碱基与物种数组
 * 这些**身份与结构**必须还在，否则说明接口契约变了。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('JASPAR probe: 矩阵详情应返回对象');
  }
  const root = payload as Record<string, unknown>;
  if (root.base_id !== 'MA0570') {
    throw new Error(`JASPAR probe: base_id=${String(root.base_id)}，期望 MA0570`);
  }
  if (typeof root.matrix_id !== 'string' || !/^MA0570\.\d+$/.test(root.matrix_id)) {
    throw new Error(`JASPAR probe: matrix_id=${String(root.matrix_id)}，期望 MA0570.<version>`);
  }
  if (root.tax_group !== 'plants') {
    throw new Error(`JASPAR probe: tax_group=${String(root.tax_group)}，期望 plants`);
  }
  const pfm = root.pfm;
  if (!pfm || typeof pfm !== 'object' || Array.isArray(pfm)) {
    throw new Error('JASPAR probe: pfm 缺失或不是对象');
  }
  const bases = ['A', 'C', 'G', 'T'] as const;
  const lengths = bases.map((base) => {
    const values = (pfm as Record<string, unknown>)[base];
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error(`JASPAR probe: pfm.${base} 缺失或为空`);
    }
    if (!values.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
      throw new Error(`JASPAR probe: pfm.${base} 含非非负数值`);
    }
    return values.length;
  });
  if (new Set(lengths).size !== 1) {
    throw new Error(`JASPAR probe: pfm 四碱基长度不一致（${lengths.join('/')}）`);
  }
  const species = root.species;
  if (!Array.isArray(species) || species.length === 0) {
    throw new Error('JASPAR probe: species 缺失或为空');
  }
  for (const [index, item] of species.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`JASPAR probe: species[${index}] 不是对象`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.tax_id !== 'number' || typeof record.name !== 'string' || !record.name.trim()) {
      throw new Error(`JASPAR probe: species[${index}] 缺 tax_id/name`);
    }
  }
}
