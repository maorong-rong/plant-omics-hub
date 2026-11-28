/**
 * g:Profiler 源级探活断言（`npm run probe` 调用）。
 *
 * 探活端点固定为 `/util/organisms_list?organism=athaliana&extra_data=True`：
 * 同时核「返回 JSON 数组」「id 是 athaliana」「scientific_name 对得上」
 * 「extra_data 带回命名空间」四件事。
 *
 * 不断言版本号或命名空间全集：上游每次更新都可能增删命名空间，把全集写死会让探活
 * 因正常换版而红。这里只要求 `ENSG` 存在——它是拟南芥条目 2026-11-24 实测里就有的
 * 常用命名空间；若上游连它都去掉，说明响应结构已变，值得人工看一眼。
 */
export function validateProbe(payload: unknown): void {
  if (!Array.isArray(payload)) {
    throw new Error('g:Profiler probe: organisms_list 响应应为数组');
  }
  if (payload.length !== 1) {
    throw new Error(`g:Profiler probe: 指定 organism=athaliana 时数组长度应为 1，实际 ${payload.length}`);
  }
  const first = payload[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('g:Profiler probe: organisms_list[0] 不是对象');
  }
  const record = first as Record<string, unknown>;
  if (record.id !== 'athaliana') {
    throw new Error(`g:Profiler probe: id=${String(record.id)}，期望 athaliana`);
  }
  if (record.scientific_name !== 'Arabidopsis thaliana') {
    throw new Error(`g:Profiler probe: scientific_name=${String(record.scientific_name)}，期望 Arabidopsis thaliana`);
  }
  if (typeof record.version !== 'string' || !record.version.trim()) {
    throw new Error('g:Profiler probe: version 缺失或不是非空字符串');
  }
  const nonnumeric = record.nonnumeric_namespaces;
  if (!Array.isArray(nonnumeric) || !nonnumeric.includes('ENSG')) {
    throw new Error('g:Profiler probe: nonnumeric_namespaces 缺失或不含 ENSG');
  }
}
