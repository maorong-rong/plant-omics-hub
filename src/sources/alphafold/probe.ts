/**
 * AlphaFold DB 源级探活断言（`npm run probe` 调用）。
 *
 * 绑定 manifest.probe.path：`/prediction/P17839`（拟南芥 AGAMOUS）。
 * 只核验「身份/结构」——数组非空、记录字段齐全、确实是 P17839 的 v6 模型；
 * 不断言模型文件/置信度文件可达（那属于工具级证据，见 runs/alphafold/）。
 */
export function validateProbe(payload: unknown): void {
  if (!Array.isArray(payload)) {
    throw new Error('AlphaFold probe: /prediction/P17839 应返回数组（空数组也说明端点变化，探活不应命中）');
  }
  if (payload.length === 0) throw new Error('AlphaFold probe: 返回空数组，无法确认端点仍按 accession 返回模型');
  const first = payload[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('AlphaFold probe: 模型记录不是对象');
  }
  const record = first as Record<string, unknown>;
  for (const key of ['modelEntityId', 'uniprotAccession', 'pdbUrl', 'cifUrl', 'plddtDocUrl']) {
    if (typeof record[key] !== 'string' || (record[key] as string).trim() === '') {
      throw new Error(`AlphaFold probe: 模型记录缺少 ${key}`);
    }
  }
  if (record.uniprotAccession !== 'P17839') {
    throw new Error(`AlphaFold probe: 探活记录不是 P17839（收到 ${String(record.uniprotAccession)}）`);
  }
  if (record.modelEntityId !== 'AF-P17839-F1') {
    throw new Error(`AlphaFold probe: modelEntityId 不是 AF-P17839-F1（收到 ${String(record.modelEntityId)}）`);
  }
  if (typeof record.latestVersion !== 'number' || !Number.isInteger(record.latestVersion)) {
    throw new Error('AlphaFold probe: latestVersion 不是整数');
  }
  if (typeof record.globalMetricValue !== 'number' || !Number.isFinite(record.globalMetricValue)) {
    throw new Error('AlphaFold probe: globalMetricValue 不是有限数字');
  }
  for (const key of ['sequenceStart', 'sequenceEnd']) {
    if (typeof record[key] !== 'number' || !Number.isInteger(record[key])) {
      throw new Error(`AlphaFold probe: ${key} 不是整数`);
    }
  }
}
