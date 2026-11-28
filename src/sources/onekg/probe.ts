/**
 * 1001G 源级探活断言（`npm run probe` 调用）。
 *
 * `manifest.probe.expect` 是 `any`：只核对 README 的状态码（200），因此本函数在常规 probe
 * 路径上不会执行；保留它是为了在有人把 probe 改成 JSON/文本解析时仍有一道明确的身份断言：
 * 响应必须是 1001G v3.1 的 README 文本，而不是登录页/维护页。
 */
export function validateProbe(payload: unknown): void {
  if (typeof payload !== 'string') {
    throw new Error('1001G probe: 期望 v3.1 README 文本，收到非字符串');
  }
  if (!/VCF|intersection|SHORE|GATK/i.test(payload)) {
    throw new Error('1001G probe: README 文本里没有 VCF/SHORE/GATK 等发布说明，可能不是 v3.1 README');
  }
}
