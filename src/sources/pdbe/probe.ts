/**
 * PDBe 源级探活断言（`npm run probe` 调用）。
 *
 * 绑定 manifest.probe.path：`/api/pdb/entry/summary/1rwt`（菠菜（Spinacia oleracea）捕光复合体 LHCII）。
 * 只核验「身份/结构」——响应用 `1rwt` 作键、条目确实是 X-ray 衍射、字段齐全；
 * 不断言分辨率/R-free（那在 `/experiment/1rwt`，属于工具级证据，见 runs/pdbe/）。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('PDBe probe: /api/pdb/entry/summary/1rwt 应返回以 PDB ID 为键的对象');
  }
  const record = (payload as Record<string, unknown>)['1rwt'];
  if (!Array.isArray(record)) {
    throw new Error('PDBe probe: 响应缺少 `1rwt` 数组（端点形态变化，探活不应命中）');
  }
  if (record.length === 0) throw new Error('PDBe probe: `1rwt` 是空数组，无法确认端点仍返回条目摘要');
  const first = record[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('PDBe probe: 条目摘要不是对象');
  }
  const entry = first as Record<string, unknown>;
  if (typeof entry.title !== 'string' || entry.title.trim() === '') {
    throw new Error('PDBe probe: 条目摘要缺少 title');
  }
  const methods = entry.experimental_method;
  if (!Array.isArray(methods) || !methods.includes('X-ray diffraction')) {
    throw new Error(`PDBe probe: experimental_method 不是含 "X-ray diffraction" 的数组（收到 ${JSON.stringify(methods)}）`);
  }
  if (typeof entry.number_of_entities !== 'object' || entry.number_of_entities === null) {
    throw new Error('PDBe probe: 条目摘要缺少 number_of_entities');
  }
  if (!Array.isArray(entry.assemblies)) {
    throw new Error('PDBe probe: 条目摘要缺少 assemblies 数组');
  }
}
