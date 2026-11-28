/**
 * Planteome 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/api/entity/terms?entity=PO:0009012` 返回官方 JSON 信封
 * `{service,status,arguments,comments,data,time,date}`，`data[0]` 是术语文档。
 * 只核验“身份与请求一致 + 基本结构”，不断言定义文本与上下位内容。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Planteome probe: 响应不是 JSON 对象');
  }
  const envelope = payload as Record<string, unknown>;
  if (envelope.status !== 'success') {
    throw new Error(`Planteome probe: 上游 status=${String(envelope.status)}，不是 success`);
  }
  if (!Array.isArray(envelope.data) || envelope.data.length === 0) {
    throw new Error('Planteome probe: data 不是非空数组');
  }
  const first = envelope.data[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    throw new Error('Planteome probe: data[0] 不是对象');
  }
  const doc = first as Record<string, unknown>;
  if (doc.id !== 'PO:0009012') {
    throw new Error(`Planteome probe: data[0].id=${String(doc.id)} 与请求 PO:0009012 不一致`);
  }
  if (typeof doc.annotation_class_label !== 'string' || doc.annotation_class_label.trim() === '') {
    throw new Error('Planteome probe: 术语文档缺少 annotation_class_label');
  }
}
