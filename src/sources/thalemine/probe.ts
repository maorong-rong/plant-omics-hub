/**
 * ThaleMine 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/service/version?format=json` 返回
 * `{"version":35,"executionTime":…,"wasSuccessful":true,"error":null,"statusCode":200}`。
 * 只核验“业务信封成功 + 版本号非空”，不断言具体版本值（上游升级不应让探活失败）。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('ThaleMine probe: 响应不是 JSON 对象');
  }
  const envelope = payload as Record<string, unknown>;
  if (envelope.wasSuccessful !== true) {
    throw new Error(`ThaleMine probe: wasSuccessful=${String(envelope.wasSuccessful)}，不是 true`);
  }
  const version = envelope.version;
  if (version === undefined || version === null || String(version).trim() === '') {
    throw new Error('ThaleMine probe: 响应缺少 version');
  }
  // 版本号会随上游升级变化；只要求非空，不把“升级了”判成探活失败。
}
