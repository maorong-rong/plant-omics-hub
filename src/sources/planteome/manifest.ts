import type { SourceManifest } from '../../core/types.js';

/**
 * Planteome（植物本体与注释库）—— 第 15 源。
 *
 * 定级 T1：官方 `https://planteome.org/web_services` 页面给出了四条 REST/JSON 入口
 * （`/api/search/ontology`、`/api/entity/terms`、`/api/search/annotation`、
 * `/api/entity/bioentity`），2026-11-23 本机匿名实测都返回 `application/json`。
 * 另外，同一浏览器（AmiGO 2）的 GOlr 后端 `/solr/select` 是这些 API 的数据源：
 * 官方文档化的 API 每次只回 10 条、不返回 numFound/facet，做“命中总数 + 按物种计数”
 * 时本仓直接读 `/solr/select`（同样 JSON，但 content-type 是 text/plain）。
 *
 * 实测（2026-11-23，UTC 04:4x，见 fixtures/README.md 与 runs/planteome/）：
 *   - `/api/search/ontology?q=pollen` 200 / 64,149 B / application/json
 *   - `/api/entity/terms?entity=PO:0009012` 200 / 6,038 B / application/json（data[0] 即术语文档）
 *   - `/api/search/annotation?q=AT4G32150` 200 / 71,693 B / application/json
 *   - `/solr/select?q=*:*&rows=1&wt=json&fq=document_category:ontology_class` 200 / text/plain（JSON 正文）
 *   - `/solr/select` 的 ontology_class 共 69,705 条，idspace 含 PO 1,996 / TO 1,722 / GO 51,842；
 *     annotation 共 25,863,090 条（与 release 6.0 的 25,863,090 associations 一致）。
 *
 * 覆盖口径：本体术语是物种中立的；注释关联只逐项核了 Oryza sativa / Zea mays / Sorghum bicolor /
 * Avena sativa / Hordeum vulgare 五个物种；facet 里还出现过 Cenchrus americanus（19 条），
 * 但未纳入 species 清单（release notes 写 125 taxa，未逐种采样）。
 * **不把本体术语当成基因表达注释**：`planteome_annotations` 返回的是 gene/QTL↔术语的注释关联，
 * 不是表达量、不是表型测量值。
 */
export const manifest: SourceManifest = {
  id: 'planteome',
  displayName: '植物本体与注释库（Planteome）',
  services: ['gene'],
  homepage: 'https://planteome.org/',
  apiBase: 'https://browser.planteome.org',
  tier: 'T1',
  docs: 'https://planteome.org/web_services',
  auth: 'none',
  species: ['Oryza sativa', 'Zea mays', 'Sorghum bicolor', 'Avena sativa', 'Hordeum vulgare'],
  network: 'direct',
  probe: { path: '/api/entity/terms?entity=PO:0009012', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    note: '`/api/entity/terms?entity=PO:0009012` 200 / application/json / data[0]=plant structure development stage；'
      + '同批 `/api/search/ontology?q=pollen` 200 / 64,149 B、`/api/search/annotation?q=AT4G32150` 200 / 71,693 B、'
      + '`/solr/select` 200（ontology_class 69,705 条）。',
  },
  versionNote:
    'Planteome release 6.0（2026-01）：浏览器页脚写 “Planteome release: 6.0.0” 与 “Last data loaded on 2026-01-26”；'
    + 'release notes 页（Planteome_Version_6.0_January_2026）写 56,068 ontology terms / 3,373,985 bioentities / '
    + '25,863,090 associations / 125 taxa，且 `/solr/select` 实测 annotation numFound=25,863,090 与其一致。'
    + 'JSON 响应本身不含版本号，版本锚来自页面与 release notes，不按字段猜。',
  caveats: [
    '**本体 ≠ 基因注释**：`planteome_term(s)` 返回的是 PO/TO/GO 等本体术语（定义、父子、同义名、xref）；'
      + '`planteome_annotations` 返回 gene/QTL↔术语的注释关联。两者都不是表达量或表型测量值，'
      + '不能把注释条数写成“表达量/实验数”，也不能把术语层级写成“基因在组织中的表达”',
    '与 Gramene 的重叠：Planteome 的注释主要来自 Gramene（`assigned_by` 实测为 Gramene），但本仓接它补的是'
      + '**PO/TO 术语体系 + 跨库 xref + 术语级注释汇总**；不重复 Gramene 的基因记录/表达矩阵入口',
    '官方文档化 API（`/api/*`）每次只返回 10 条文档、不返回 numFound 或 facet 计数，也没有 rows/start 分页参数；'
      + '需要“命中总数/按物种计数”的工具改读同一浏览器的 GOlr 后端 `/solr/select`（JSON 正文，content-type 为 text/plain）',
    '版本：JSON 响应不含 release 号；versionNote 的 6.0.0 是页面/release notes 的锚，不能当作每条响应的版本字段',
    'term ID 稳定性：PO:… / TO:… 等 accession 稳定，但 obsolete 术语的 `is_obsolete=true` 且可能只有 `replaced_by`、'
      + '没有名称/定义；本仓原样标出 obsolete，不静默丢弃，也不把 obsolete 改写成“不存在”',
    '`/api/entity/terms` 对未知 ID 返回 HTTP 200 + `status:"failure"` + `data:[]` + “All IDs unknown”；这是业务失败信封，'
      + '不是有文档的 not-found 哨兵，本仓按 NO_DATA_SENTINEL 呈现并明说“本次未取到”，不写“该术语不存在”',
    '跨本体映射：`database_xref` 是外部数据库 xref（AmiGO 的 Mappings 页，如 TAIR/PO_GIT），**不是** term↔term 等价映射；'
      + '本仓没有发现 Planteome 提供术语等价映射表，不把 xref 冒充成 ontology mapping',
    '注释覆盖：release notes 写 125 taxa；本仓只逐项核了五个物种（水稻/玉米/高粱/燕麦/大麦），'
      + 'facet 还出现过 Cenchrus americanus（19 条）但未纳入物种清单；不按 125 taxa 声称覆盖全部植物，'
      + '也不把某物种的注释条数外推到其它物种',
    '许可：Planteome 站点与原体数据为 **CC BY 4.0**（`/about`、`/web_services`、`/tools` 页脚原文：'
      + '“Planteome by https://planteome.org is licensed under a Creative Commons Attribution 4.0 International License. '
      + 'Based on a work at planteome.org.”）。引用数据集时按 release notes 给的 DOI；本仓不转售数据',
    '工具只读公开 API，不下载 OBO/OWL 整文件、不提供本体文件导出/子树裁剪；需要整文件请走 Planteome 官方发布物',
  ],
};
