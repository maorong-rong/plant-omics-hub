import type { SourceManifest } from '../../core/types.js';

/**
 * Plant Reactome（Gramene）—— 植物通路层级 / 反应 / 基因-通路映射。
 *
 * 实测（2026-11-23，本机匿名直连，证据见 fixtures/README.md 与 runs/plantreactome/）：
 *   - GET /data/species/all                200 / 24,179 B / 145 species
 *   - GET /data/eventsHierarchy/Oryza sativa 200 / 349,766 B / 2,835 events
 *   - GET /data/pathways/top/Oryza sativa/ 200 / 1,765 B / 6 top-level
 *   - GET /data/schema/Pathway/count       200 / 38,680（全库通路数）
 *   - GET /data/schema/Pathway/count?species=Oryza sativa 200 / 351
 *   - GET /data/database/version           200 / "24"
 *
 * 许可：数据 CC BY 4.0；需署名并标注版本；改版数据不得使用 Plant Reactome 名称/标识符。
 * 版本锚：Release Summary「Version 24 (Gramene r68) - April 2025」；API 的 database/version=24。
 * 目录口径差异：release 页写 139 species，/data/species/all 实测 145 条（2026-11-23），两者都记、不合并。
 */
export const manifest: SourceManifest = {
  id: 'plantreactome',
  displayName: '植物通路数据库（Plant Reactome）',
  homepage: 'https://plantreactome.gramene.org/',
  apiBase: 'https://plantreactome.gramene.org/ContentService',
  // 「通路」不在 /catalog 的封闭服务词表里；不新增 key（避免改契约），只声明实测确有的服务。
  services: ['taxonomy'],
  tier: 'T1',
  docs: 'https://plantreactome.gramene.org/ContentService/v2/api-docs',
  auth: 'none',
  // 上游有 145 个物种，但本仓只实测这 4 个（水稻 curated；玉米/拟南芥/小麦 projected）。
  // 不把 145 个目录物种全写进来假装覆盖——manifest.species 的语义是「主要覆盖的物种」。
  species: ['Oryza sativa', 'Arabidopsis thaliana', 'Zea mays', 'Triticum aestivum'],
  network: 'direct',
  probe: { path: '/data/species/all', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    note: '/data/species/all 实测 24,179 B / 145 条；eventsHierarchy(Oryza sativa) 349,766 B / 2,835 events；'
      + 'pathways/top(Oryza sativa) 1,765 B / 6 条；/data/database/version=24。仅证明这些端点本次可达。',
  },
  versionNote: 'Version 24（Gramene r68，2025-04，release 页）；API /data/database/version 实测返回 24。'
    + 'release 页写 139 species，而 /data/species/all 本次返回 145 条——两个口径都记录，不强行合并。',
  caveats: [
    'curated vs projected：只有水稻（Oryza sativa）是人工 curated；其余物种的通路是 orthology 投影。'
      + '投影通路在单条查询里 isInferred=true、evidenceType="inferred by electronic annotation"，不能当实验证据引用。',
    '物种数两套口径：release 页 139 species，/data/species/all 实测 145 条；不把二者当成同一个数字。',
    '错误信封是双层 JSON 字符串：HTTP 404 的正文形如 "{\\"code\\":404,\\"reason\\":\\"NOT_FOUND\\",...}"（外层是 JSON 字符串，需二次解析）。',
    'not-found 有文档/实测语义：404 + reason=NOT_FOUND 才是明确 not-found；其余 404/HTML 一律按 AMBIGUOUS_NO_DATA 处理。',
    '基因反查只实测水稻索引：/search/query 能解析水稻 UniProt / RAP-DB / MSU / 基因名；玉米 Zm00001d…、拟南芥 AT…、小麦 TraesCS… 均实测 404，不做隐式映射。',
    'top-level 通路的 /data/participants/{stId} 可能非常慢/很大（实测 >60 s 未返回）；单通路工具对直接子事件 >40 的通路不展开参与者，请查子通路或实体 stId。',
    '通路/反应/蛋白总量取自 /data/schema/Pathway/count（38,680 通路）；>118,000 reactions / >263,000 proteins 来自 release 页，未逐条复核。',
  ],
};
