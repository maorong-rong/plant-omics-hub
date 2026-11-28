/**
 * PANTHER 源级探活断言（`npm run probe` 调用）。
 *
 * 绑定 `manifest.probe.path`：`GET /supportedgenomes` 必须返回 `search.output.genomes.genome`
 * 非空数组，且能找到 Arabidopsis thaliana（taxon_id=3702）。只核验身份与基本结构；
 * 不断言基因组总数、版本字符串或其它会随 PANTHER 发布变化的字段。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('PANTHER probe: 响应不是 JSON 对象');
  }
  const search = (payload as Record<string, unknown>).search;
  if (!search || typeof search !== 'object' || Array.isArray(search)) {
    throw new Error('PANTHER probe: 缺少 search 对象');
  }
  const output = (search as Record<string, unknown>).output;
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    throw new Error('PANTHER probe: 缺少 search.output 对象');
  }
  const genomes = (output as Record<string, unknown>).genomes;
  if (!genomes || typeof genomes !== 'object' || Array.isArray(genomes)) {
    throw new Error('PANTHER probe: 缺少 search.output.genomes 对象');
  }
  const list = (genomes as Record<string, unknown>).genome;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('PANTHER probe: search.output.genomes.genome 不是非空数组');
  }
  const arabidopsis = list.find((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    return Number(record.taxon_id) === 3702;
  });
  if (!arabidopsis || typeof arabidopsis !== 'object') {
    throw new Error('PANTHER probe: supportedgenomes 里没有 Arabidopsis thaliana（taxon_id=3702）');
  }
  const record = arabidopsis as Record<string, unknown>;
  if (typeof record.name !== 'string' || !record.name.trim()) {
    throw new Error('PANTHER probe: Arabidopsis 记录缺少 name');
  }
}
