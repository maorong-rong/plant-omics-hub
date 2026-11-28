/**
 * PlantCyc / PMN 源级探活断言（`npm run probe` 用）。
 *
 * manifest.probe 指向 GCS 桶根列表（`?prefix=pmn/Pathways/Data_dumps/&delimiter=/`），
 * 正文是 XML，不是 JSON；因此 `expect: 'any'`，脚本只核 HTTP 200 + 正文非空。
 * 这个函数供离线测试 / 将来的文本探测复用：把“200 + 任意正文”收紧成
 * “确实是一个含 PMN release 前缀的桶列表”，避免 WAF HTML 页被当成列表。
 */
import { parseRootListing } from './tools.js';

export function validateProbe(payload: unknown): void {
  if (typeof payload !== 'string' || payload.trim() === '') {
    throw new Error('PlantCyc probe: 桶列表正文不是非空文本');
  }
  const info = parseRootListing(payload, 'probe://plantcyc/data-dumps');
  if (!/^PMN[\d.]+_[A-Za-z]+\d{4}$/.test(info.release)) {
    throw new Error(`PlantCyc probe: release=${info.release}，不是 PMN<n>_<Month><Year> 形式`);
  }
}
