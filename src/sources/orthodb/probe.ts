/**
 * OrthoDB 源级探活断言（`npm run probe` 调用）。
 *
 * 探活端点固定为 v13 的 `search?query=Arabidopsis&level=33090&take=5`：
 * 同时核「JSON 能解析」「status=ok」「33090 层级过滤真的生效」三件事。
 *
 * 不断言具体 OG 名称/数量：上游版本更新会换 ID 与命中数（v12/v13 的 OG ID
 * 不保证继承），把某个 ID 写死会让探活因正常换版而红。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('OrthoDB probe: search 响应应为对象');
  }
  const root = payload as Record<string, unknown>;
  if (root.status !== 'ok') {
    throw new Error(`OrthoDB probe: status=${String(root.status)}，期望 ok`);
  }
  if (!Array.isArray(root.data) || root.data.length === 0) {
    throw new Error('OrthoDB probe: data 缺失或为空');
  }
  if (!Array.isArray(root.bigdata) || root.bigdata.length !== root.data.length) {
    throw new Error('OrthoDB probe: bigdata 与 data 长度不一致');
  }
  const count = typeof root.count === 'number' ? root.count : Number(root.count);
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new Error(`OrthoDB probe: count=${String(root.count)}，期望正整数`);
  }
  for (const [index, raw] of root.bigdata.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`OrthoDB probe: bigdata[${index}] 不是对象`);
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.id !== 'string' || !/^\d+at33090$/.test(record.id)) {
      throw new Error(`OrthoDB probe: bigdata[${index}].id=${String(record.id)}，期望 at33090 层级`);
    }
    if (record.level_name !== 'Viridiplantae') {
      throw new Error(`OrthoDB probe: bigdata[${index}].level_name=${String(record.level_name)}，期望 Viridiplantae`);
    }
    const genes = typeof record.gene_count === 'number' ? record.gene_count : Number(record.gene_count);
    const species = typeof record.present_in === 'number' ? record.present_in : Number(record.present_in);
    if (!Number.isSafeInteger(genes) || genes <= 0) {
      throw new Error(`OrthoDB probe: bigdata[${index}].gene_count 不是正整数`);
    }
    if (!Number.isSafeInteger(species) || species <= 0) {
      throw new Error(`OrthoDB probe: bigdata[${index}].present_in 不是正整数`);
    }
  }
}
