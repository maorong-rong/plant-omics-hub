#!/usr/bin/env node
/**
 * 证明 WheatOmics VariantHub 的单条变异响应里带逐样本基因型（验收项）。
 *
 * 只读 GET，不写 src/，不改上游。输出一份 pretty JSON 到 --out，
 * 并在 stdout 打印可核对的计数、字节数与 response sha256。
 *
 * 用法：
 *   node scripts/probe-wheatomics-genotypes.mjs \
 *     --out docs/gwas-interface-pilot-2026-11-17/wheatomics-query-sample.json
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const BASE = 'https://wheatomics.sdau.edu.cn/api/VariantHub';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const dataset = arg('dataset', 'whealbi_minocc10');
const region = arg('region', 'chr1A:1-200000');
const limit = Number(arg('limit', '1'));
const expectedSamples = Number(arg('expect-samples', '487'));
const out = resolve(arg('out', 'wheatomics-query-sample.json'));

const url = new URL(`${BASE}/query`);
url.searchParams.set('dataset', dataset);
url.searchParams.set('region', region);
url.searchParams.set('limit', String(limit));

const res = await fetch(url, {
  headers: { 'user-agent': 'plantomics-hub-gwas-pilot/1.0 (read-only probe)' },
  signal: AbortSignal.timeout(60_000),
});
const text = await res.text();
if (!res.ok) {
  console.error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  process.exit(1);
}

let payload;
try {
  payload = JSON.parse(text);
} catch {
  console.error('响应不是 JSON；前 500 字节：', text.slice(0, 500));
  process.exit(1);
}

const data = payload?.data;
if (!data || !Array.isArray(data.samples) || !Array.isArray(data.records)) {
  console.error('响应缺少 data.samples 或 data.records');
  process.exit(1);
}
const record = data.records[0];
if (!record || !Array.isArray(record.genotypes)) {
  console.error('响应缺少 records[0].genotypes（上游契约可能已变）');
  process.exit(1);
}
if (data.samples.length !== expectedSamples) {
  console.error(`samples=${data.samples.length}，期望 ${expectedSamples}；上游数据集可能已变`);
  process.exit(1);
}
if (record.genotypes.length !== data.samples.length) {
  console.error(`genotypes=${record.genotypes.length} 与 samples=${data.samples.length} 不一致`);
  process.exit(1);
}

const pretty = `${JSON.stringify(payload, null, 2)}\n`;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, pretty);

const bytes = Buffer.byteLength(text, 'utf8');
const sha256 = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const samplesJson = Buffer.byteLength(JSON.stringify(data.samples), 'utf8');
const genotypesJson = Buffer.byteLength(JSON.stringify(record.genotypes), 'utf8');

const summary = {
  url: url.toString(),
  http_status: res.status,
  response_bytes: bytes,
  response_sha256: sha256,
  samples: data.samples.length,
  genotypes_in_first_record: record.genotypes.length,
  samples_json_bytes: samplesJson,
  genotypes_json_bytes: genotypesJson,
  samples_plus_genotypes_bytes: samplesJson + genotypesJson,
  samples_plus_genotypes_share_pct: Number((((samplesJson + genotypesJson) / bytes) * 100).toFixed(1)),
  output: out,
  output_lines: pretty.split('\n').length - 1,
  first_samples: data.samples.slice(0, 3),
  first_genotypes: record.genotypes.slice(0, 3),
};
console.log(JSON.stringify(summary, null, 2));
