/**
 * BAR 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/efp_image/` 返回 `{wasSuccessful:true,data:[efp_*]}`，
 * 不依赖任何基因/物种参数，适合判活。这里只核验信封与 eFP 物种名形态，
 * **不断言物种数量**——上游增删物种不应被误报成源坏了。
 */
export function validateProbe(payload: unknown): void {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('BAR probe: /efp_image/ 应返回对象（形状变化时探活不应命中）');
  }
  const body = payload as Record<string, unknown>;
  if (body.wasSuccessful !== true) {
    throw new Error('BAR probe: wasSuccessful 不是 true（业务信封变化或上游失败）');
  }
  const data = body.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('BAR probe: data 不是非空数组（未拿到 eFP 物种清单）');
  }
  const bad = data.find((item) => typeof item !== 'string' || !item.startsWith('efp_'));
  if (bad !== undefined) {
    throw new Error(`BAR probe: eFP 物种名形态不符：${String(bad)}`);
  }
}
