import { InvalidArgumentError } from '../../core/errors.js';
import type { SourceManifest } from '../../core/types.js';

export const DEFAULT_BASE = 'http://api.moilab.net';

export function apiBase(): string {
  const value = (process.env.PLANTOMICSDB_API_BASE ?? DEFAULT_BASE).trim();
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:\/\/[^/]/i.test(value) || /[?#\\\s]/.test(value) || url.username || url.password) {
    throw new InvalidArgumentError('PLANTOMICSDB_API_BASE 必须是无凭据、查询或片段的 HTTP(S) URL');
  }
  return url.href.replace(/\/+$/, '');
}

export const manifest: SourceManifest = {
  id: 'plantomicsdb',
  displayName: '植物多组学数据库（plantomicsdb）',
  services: ['genome', 'gene', 'sample-meta', 'expression', 'variant', 'singlecell'],
  homepage: DEFAULT_BASE,
  get apiBase() { return apiBase(); },
  docs: DEFAULT_BASE + '/docs',
  tier: 'T2',
  auth: 'none',
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Glycine max', 'Apium graveolens'],
  network: 'direct',
  probe: { path: '/health', expectStatus: 200, expect: 'json' },
  lastProbe: { date: '2026-12-14', ok: true, status: 200, ms: 147, note: '直连 /health，status 和 db 均为 ok' },
  versionNote: '2026-12-14 实测 schema 2.2，实时版本与库存见 plantomicsdb_overview。物种只列代表。',
  caveats: [
    '默认 HTTP 明文，仅查公开数据。HTTPS 证书为 dsh2.moilab.net，诊断 403（曾报 502），/openapi.json 连接重置。可用 PLANTOMICSDB_API_BASE 切换。',
    '只展示公开字段，忽略 data_root、矩阵、资产及源文件路径。缺失数据容器报错。',
    '实测转录组 952/1071 缺 species_id，216/1071 缺 genome_id，变异 26/48 缺 genome_id。用 q 补搜英文物种名、属名或项目号。',
    '实测仅 574/1166 个基因组 has_db=1。FTS5 关键词至少 3 字符，位置重叠只筛当前候选页。',
    '单细胞目录与查询索引分开。实测目录 170 套，索引首页 50 套（49 已注释），取全 170 套（167 已注释）。',
    'dot 和 umap 仅提供 PNG 链接，umap 仅覆盖预计算 panel，未命中返回 409 gene_not_in_panel。不提供在线聚类。',
  ],
};
