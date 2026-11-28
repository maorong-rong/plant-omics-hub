/**
 * Phytozome 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/phytozome_file_list/?api_version=2&d=asc&q=Triticum%20aestivum&x=1`
 * 返回 `{total,file_total,hits_total,organisms:[{agg_id,name,files:[…]}]}`。
 * 只核验“目录信封 + genome 身份 + 文件清单基本结构”，不断言具体物种/文件版本。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Phytozome probe: 响应不是 JSON 对象');
  }
  const envelope = payload as Record<string, unknown>;
  if (typeof envelope.total !== 'number' || envelope.total < 1) {
    throw new Error(`Phytozome probe: total=${String(envelope.total)}，不是 ≥1 的 genome 命中`);
  }
  if (!Array.isArray(envelope.organisms) || envelope.organisms.length === 0) {
    throw new Error('Phytozome probe: organisms 不是非空数组');
  }
  const first = envelope.organisms[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('Phytozome probe: organisms[0] 不是对象');
  }
  const genome = first as Record<string, unknown>;
  if (typeof genome.agg_id !== 'number' || !Number.isInteger(genome.agg_id) || genome.agg_id < 1) {
    throw new Error('Phytozome probe: organisms[0].agg_id 不是正整数');
  }
  if (typeof genome.name !== 'string' || genome.name.trim() === '') {
    throw new Error('Phytozome probe: organisms[0].name 缺失');
  }
  if (!Array.isArray(genome.files) || genome.files.length === 0) {
    throw new Error('Phytozome probe: organisms[0].files 不是非空数组');
  }
  const file = genome.files[0];
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw new Error('Phytozome probe: organisms[0].files[0] 不是对象');
  }
  const rec = file as Record<string, unknown>;
  if (typeof rec._id !== 'string' || rec._id.trim() === '') {
    throw new Error('Phytozome probe: 文件记录缺少 _id');
  }
  if (typeof rec.file_name !== 'string' || rec.file_name.trim() === '') {
    throw new Error('Phytozome probe: 文件记录缺少 file_name');
  }
}
