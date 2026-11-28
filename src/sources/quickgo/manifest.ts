import type { SourceManifest } from '../../core/types.js';

/**
 * QuickGO（EMBL-EBI）—— 跨物种 GO 注释、证据码与 GO term 本体。
 *
 * 实测（2026-11-23，本机匿名直连，证据见 fixtures/README.md 与 docs/quickgo-probe-2026-11-23/）：
 *   - GET /annotation/search?taxonId=3702&limit=2      200 / 1,037 B（QGO3-01 复现）
 *   - GET /annotation/search?taxonId=3702&limit=1      200 / 560 B（QGO2-01 复现）
 *   - GET /annotation/search?taxonId=4565&limit=2      200 / 1,095 B（小麦）
 *   - GET /annotation/search?taxonId=4577&limit=2      200 / 1,416 B（玉米）
 *   - GET /annotation/search?geneProductId=Q10MG9      200 / 15 条（水稻 PHYB；taxonId 39947）
 *   - GET /annotation/search?goId=GO:0003677&taxonId=3702&limit=100 200 / 51,952 B（7,897 条命中 / 79 页）
 *   - GET /ontology/go/terms/GO:0003677                200 / 1,407 B
 *   - GET /ontology/go/terms/GO:0003677/complete       200 / 20,180 B
 *   - GET /ontology/go/terms/GO:0003677/ancestors      200 / 1,473 B
 *   - GET /ontology/go/terms/graph?startIds=…          200 / 449 B（直接父级边）
 *   - GET /ontology/go/about                           200 / 122 B（GO release 2026-11-21）
 *
 * 许可（2026-11-23 读到原文，两个页面都读）：
 *   - GO Consortium：https://geneontology.org/docs/go-citation-policy/ 200 / 24,216 B；
 *     原文「Gene Ontology Consortium data and data products are licensed under the
 *     Creative Commons Attribution 4.0 Unported License.」并列出 CC BY 4.0 的署名要求。
 *   - EMBL-EBI Terms of Use：https://www.ebi.ac.uk/about/terms-of-use/ 200 / 30,260 B；
 *     「attribution … in accordance with good scientific practice」；资源级附加条款优先。
 *   → 数据 CC BY 4.0（A 档）：可再分发 + 署名；需标注 GO release 与访问日期。
 *
 * 口径：注释（gene product × GO term × evidence code）不是富集统计；IEA 是电子推断，
 * 不是实验证据；qualifier 原样保留；geneProductId 用 UniProt accession（本仓不做隐式映射）。
 */
export const manifest: SourceManifest = {
  id: 'quickgo',
  displayName: '基因本体注释服务（QuickGO，EMBL-EBI）',
  homepage: 'https://www.ebi.ac.uk/QuickGO/',
  apiBase: 'https://www.ebi.ac.uk/QuickGO/services',
  // 封闭服务词表里没有单独的「注释」key；GO 注释是「按基因产物取功能注释」，登记为 gene。
  // 不新增 service key（避免改契约），能力差异由工具描述与检索能力目录表达。
  services: ['gene'],
  tier: 'T1',
  docs: 'https://www.ebi.ac.uk/QuickGO/api/index.html',
  auth: 'none',
  // 四个物种都有 2026-11-23 的实测注释响应；不按「QuickGO 覆盖所有物种」声称覆盖全部。
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Triticum aestivum', 'Zea mays'],
  network: 'direct',
  probe: { path: '/annotation/search?taxonId=3702&limit=1', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    note: '/annotation/search?taxonId=3702&limit=1 实测 200 / 560 B（QGO2-01 原值复现）；'
      + 'annotation/search 另有 3702/4565/4577 与 Q10MG9 实测；ontology/go/about 返回 GO release 2026-11-21。',
  },
  versionNote: 'GO release 2026-11-21（/ontology/go/about：version=http://purl.obolibrary.org/obo/go/releases/2026-11-21/extensions/go-plus.owl，'
    + 'timestamp=2026-11-21）；注释/term 响应本身不带版本字段，工具另取 /ontology/go/about 作版本锚，取不到就写「响应未带版本」。',
  caveats: [
    'GO 注释 ≠ 富集结果：注释是「某基因产物被标注某 GO term + 证据码」，富集是统计检验；本工具不做超几何/BH/背景集，也不计算 p 值。',
    'evidence code 原样保留并分列：实验类 EXP/IDA/IPI/IMP/IGI/IEP；电子推断 IEA；其它计算 ISS/ISO/ISA/ISM/IGC/RCA；作者/策展 TAS/NAS/IC/ND；未知码单列。'
      + 'IEA 是电子推断，绝不能写成实验证据。',
    'qualifier 原样保留（enables / involved_in / located_in / contributes_to / NOT 等），不筛「正向」；NOT 表示“不被标注为该 term”，不是支持该 term。',
    'aspect 三类分列：biological_process / molecular_function / cellular_component。',
    'ID 体系：geneProductId 是 UniProt accession（可带 UniProtKB: 前缀）；GO term 是 GO:xxxxxxx；taxon 是 NCBI taxid。'
      + '本仓不做隐式跨库映射（基因名/TAIR/RAP/MSU 号不会被当成 UniProt accession）。',
    '物种覆盖不均：注释量按物种与被 UniProt/GOA 收录的程度差异很大；0 条只表示本次查询无记录，不等于该基因产物没有功能或该 term 无注释。',
    'annotation/search 的 goName / taxonName 字段实测为 null；工具另取 /ontology/go/terms 补名称，取不到就只给 GO id，不按 id 猜名称。',
    '分页口径：pageInfo.total 是总页数，numberOfHits 才是总注释条数；两者不混。page 从 1 起，limit 本仓上限 100。',
    '上游偶发 5xx/连接超时；共享层只对网络错误/5xx/429 重试，仍失败按 UPSTREAM_UNREACHABLE，不写成「没有注释」。'
      + '无效 GO id 实测是 200 + 空 results（不是 404）；上游 400 只说明参数被拒，不能据此判定“没有注释”。',
    'pageInfo / numberOfHits 在大量命中时很大（如 GO:0003677 + taxid 3702 为 7,897 条 / 79 页）；正文只展示本页摘要，完整一页明细落盘。',
  ],
};
