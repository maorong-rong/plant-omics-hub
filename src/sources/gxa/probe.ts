/**
 * GXA 源级探活断言（`npm run probe` 调用）。
 *
 * 探活端点是固定的实验详情 `/json/experiments/E-MTAB-2137`：它同时覆盖
 * 「JSON 能解析」「实验存在」「assay group 结构还在」三件事。不断言具体
 * 重复数或标题文本——上游会更新实验，标题/日期变化不应把探活判红；
 * 但 accession、species、columnHeaders 这些**身份与分组结构**必须还在。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('GXA probe: 实验详情应返回对象');
  }
  const root = payload as Record<string, unknown>;
  const experiment = root.experiment;
  if (!experiment || typeof experiment !== 'object' || Array.isArray(experiment)) {
    throw new Error('GXA probe: 缺少 experiment 对象');
  }
  const record = experiment as Record<string, unknown>;
  if (record.accession !== 'E-MTAB-2137') {
    throw new Error(`GXA probe: experiment.accession=${String(record.accession)}，期望 E-MTAB-2137`);
  }
  if (typeof record.species !== 'string' || !record.species.trim()) {
    throw new Error('GXA probe: experiment.species 缺失');
  }
  const headerList = root.columnHeaders;
  if (!Array.isArray(headerList) || headerList.length === 0) {
    throw new Error('GXA probe: columnHeaders 缺失或为空，assay group 结构不在');
  }
  for (const [index, header] of headerList.entries()) {
    if (!header || typeof header !== 'object' || Array.isArray(header)) {
      throw new Error(`GXA probe: columnHeaders[${index}] 不是对象`);
    }
    const group = header as Record<string, unknown>;
    if (typeof group.assayGroupId !== 'string' || !group.assayGroupId.trim()) {
      throw new Error(`GXA probe: columnHeaders[${index}].assayGroupId 缺失`);
    }
    const summary = group.assayGroupSummary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      throw new Error(`GXA probe: columnHeaders[${index}].assayGroupSummary 缺失`);
    }
    const replicates = (summary as Record<string, unknown>).replicates;
    if (typeof replicates !== 'number' || !Number.isSafeInteger(replicates) || replicates <= 0) {
      throw new Error(`GXA probe: columnHeaders[${index}].replicates 不是正整数`);
    }
  }
}
