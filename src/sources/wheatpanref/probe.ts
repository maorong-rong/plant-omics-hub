/**
 * WheatPanRef 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/gene-id/meta` 是只读元数据端点，没有“请求侧身份”
 * 可对账，所以只核验**能证明这个源还是它自己**的字段：`dataset`、`built_at`、
 * `source_sha256`、`genomes[]` 与 `limits.max_gene_ids`。不核验基因组数量恰为 39
 * （上游增删品种时数字会变，那不是坏；缺字段/类型漂移才是坏）。
 */
const SHA256_RE = /^[a-f0-9]{64}$/i;

export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('WheatPanRef probe: 期望顶层为对象（/gene-id/meta 的 JSON）');
  }
  const meta = payload as Record<string, unknown>;
  const sourceFile = meta.source_file;
  if (typeof sourceFile !== 'string' || !sourceFile.trim()) {
    throw new Error('WheatPanRef probe: source_file 必须是非空字符串');
  }
  const builtAt = meta.built_at;
  if (typeof builtAt !== 'string' || Number.isNaN(Date.parse(builtAt))) {
    throw new Error('WheatPanRef probe: built_at 必须是可解析的时间字符串（版本锚）');
  }
  const sha = meta.source_sha256;
  if (typeof sha !== 'string' || !SHA256_RE.test(sha)) {
    throw new Error('WheatPanRef probe: source_sha256 必须是 64 位十六进制（版本锚）');
  }
  const genomes = meta.genomes;
  if (!Array.isArray(genomes) || genomes.length === 0) {
    throw new Error('WheatPanRef probe: genomes 必须是非空数组');
  }
  for (const [index, genome] of genomes.entries()) {
    if (!genome || typeof genome !== 'object' || Array.isArray(genome)) {
      throw new Error(`WheatPanRef probe: genomes[${index}] 不是对象`);
    }
    const record = genome as Record<string, unknown>;
    for (const key of ['id', 'label', 'example']) {
      const value = record[key];
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`WheatPanRef probe: genomes[${index}].${key} 必须是非空字符串`);
      }
    }
  }
  const limits = meta.limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error('WheatPanRef probe: limits 必须是对象');
  }
  const maxGeneIds = (limits as Record<string, unknown>).max_gene_ids;
  if (typeof maxGeneIds !== 'number' || !Number.isSafeInteger(maxGeneIds) || maxGeneIds < 1) {
    throw new Error('WheatPanRef probe: limits.max_gene_ids 必须是正整数');
  }
}
