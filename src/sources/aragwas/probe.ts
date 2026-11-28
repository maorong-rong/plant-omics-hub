/**
 * AraGWAS 源级探活断言（`npm run probe` 调用）。
 *
 * 与 manifest.probe.path 绑定：`/api/version/` 返回
 * `{version, githash, build, buildUrl, githubUrl, date}`。
 * 只核「JSON 对象 + 三个身份字段非空」，不把 build 号或日期写死——
 * 上游换构建时探活应继续绿，由 versionNote/fixture 记录当前值。
 */
export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('AraGWAS probe: /version/ 响应不是 JSON 对象');
  }
  const version = payload as Record<string, unknown>;
  for (const key of ['version', 'githash', 'build'] as const) {
    const value = version[key];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`AraGWAS probe: /version/ 缺少非空 ${key}`);
    }
  }
  if (!/^[0-9a-f]{7,40}$/i.test(String(version.githash))) {
    throw new Error(`AraGWAS probe: githash=${JSON.stringify(version.githash)} 不是 7–40 位十六进制`);
  }
}
