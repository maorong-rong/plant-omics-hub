/**
 * NCBI BLAST 源级探活断言。
 *
 * 探活端点（manifest.probe.path）是 **SearchInfo + 一个不存在的 RID**：
 * 它不提交搜索、不消耗 NCBI 的搜索配额，只证明「端点活着、返回的是 Blast.cgi 的 HTML」。
 * 2026-11-24 实测：HTTP 200 / 24,995 B，正文含
 *   `Error: Results for RID NCBIBLASTPROBE not found` 与 `Status=UNKNOWN`。
 *
 * 因为 `manifest.probe.expect = 'any'`（URL API 不是 JSON），`npm run probe` 只核状态码；
 * 这个函数给离线测试与 `--probe` 的 JSON 路径用：只核「四个状态之一」这种身份特征，
 * 不断言一定是 READY/WAITING——不存在的 RID 是 UNKNOWN，真实搜到后才是 READY。
 */
export function validateProbe(payload: unknown): void {
  if (typeof payload !== 'string') {
    throw new Error('NCBI BLAST probe: 响应不是文本');
  }
  const match = /Status\s*=\s*([A-Z]+)/.exec(payload);
  if (!match) {
    throw new Error('NCBI BLAST probe: 响应里没有 Status= 字段（端点或页面结构变了？）');
  }
  if (!['READY', 'WAITING', 'UNKNOWN', 'FAILED'].includes(match[1] as string)) {
    throw new Error(`NCBI BLAST probe: 未约定的 Status=${match[1]}`);
  }
  if (!/Blast\.cgi|NCBI BLAST|QBlastInfo/.test(payload)) {
    throw new Error('NCBI BLAST probe: 正文不像 Blast.cgi 的响应（缺少 QBlastInfo / BLAST 标识）');
  }
}
