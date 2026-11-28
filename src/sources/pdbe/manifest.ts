import type { SourceManifest } from '../../core/types.js';

/**
 * PDBe（Protein Data Bank in Europe，EMBL-EBI）—— 实验解析的蛋白结构条目。
 *
 * 实测（2026-11-23，UTC 15:4x；本机匿名直连、无代理；证据见 fixtures/README.md 与 runs/pdbe/）：
 *   - `GET /api/pdb/entry/summary/1rwt`        200 / 735 B（菠菜 LHCII）
 *   - `GET /api/pdb/entry/experiment/1rwt`     200 / 1,305 B（分辨率 2.72 Å / R-work 0.194 / R-free 0.221）
 *   - `GET /api/pdb/entry/summary/zzzz`        404 / 58 B `{"message":"Requested endpoint does not contain any data"}`
 *   - `GET /api/pdb/entry/foo/1rwt`（错误路由） 404 / 22 B `{"detail":"Not Found"}`（**不是**同一种 404）
 *   - `GET /search/pdb/select?…`（Solr）       200 / 正文是 JSON 但 content-type 为 `text/plain;charset=utf-8`
 *   - `GET /api/mappings/best_structures/P78348` 200 / 7,948 B；`P43247` 404 / 58 B（同一种 no-data 信封）
 *
 * 检索口径（写死在 tools.ts）：Solr 的 `numFound` 按**实体（entity/链）**计数，同一条目会重复出现；
 * 拟南芥 `numFound=4906` 而按 `pdb_id` 分组后 `ngroups=2852`。所以检索工具固定带
 * `group=true&group.field=pdb_id&group.ngroups=true`，同时报「实体文档数」与「去重条目数」。
 *
 * 许可（2026-11-23 读到的原文，见 docs/源登记表.md 与 PR 描述）：
 *   PDBe 站点页脚唯一的许可入口是 `Terms of use` → `https://www.ebi.ac.uk/about/terms-of-use`
 *   （301 → 带斜杠版本）200 / 30,260 B。原文：
 *   「EMBL-EBI imposes no additional restriction on the use of the contributed data than those provided
 *    by the data owner, unless otherwise specified in these Terms of Use. EMBL-EBI expects attribution …」
 *   ⇒ 按 **B 档（EMBL-EBI Terms，需署名）**登记。`/pdbe/about`（209,774 B）与 `/pdbe-rest-api`
 *   （215,831 B）正文都**没有** `CC0` / `Creative Commons` / `public domain` 字样，故不写 CC0、不声称可再分发。
 *
 * 与 AlphaFold 的关系（功能重叠不是不接理由；差异必须写清）：
 *   AlphaFold 是**计算预测**（无 PDB ID / 分辨率 / 实验方法，只有 pLDDT 置信度）；
 *   PDBe 是**实验解析**（X-ray / cryo-EM / NMR，带 PDB ID、分辨率、R-free、配体与文献 DOI）。
 *   两者按 `uniprot_accession` 可以对上，但**不能互相替代**：PDBe 的 coverage 是「该链覆盖 UniProt 序列的比例」，
 *   不是模型质量；AlphaFold 的 pLDDT 也不是实验可信度。
 */
export const manifest: SourceManifest = {
  id: 'pdbe',
  displayName: '蛋白结构数据库（PDBe，EMBL-EBI）',
  homepage: 'https://www.ebi.ac.uk/pdbe/',
  apiBase: 'https://www.ebi.ac.uk/pdbe',
  /**
   * `/catalog` 的研究服务是封闭词表，没有「蛋白结构」这一项。
   *
   * 按 AlphaFold 源的先例**不新增 key**（避免改契约）：本源按 UniProt 蛋白条目提供实验结构元数据，
   * 归到已有的 `sequence` 服务；工具本身**不返回序列**，这一点在工具描述与 caveats 里写明。
   */
  services: ['sequence'],
  tier: 'T1',
  docs: 'https://www.ebi.ac.uk/pdbe/pdbe-rest-api',
  auth: 'none',
  // 只列 2026-11-23 逐物种实测到 PDB 条目的四个物种（`organism_scientific_name` 精确匹配、按 pdb_id 去重）：
  // 拟南芥 2,852 / 水稻 114 / 小麦 118 / 玉米 287。PDB 的物种覆盖面远大于这四个，
  // 但不逐种核过就不写进 species（避免把「能在检索里出现」说成「已覆盖」）。
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Triticum aestivum', 'Zea mays'],
  network: 'direct',
  probe: { path: '/api/pdb/entry/summary/1rwt', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    note: '`/api/pdb/entry/summary/1rwt` 200 / application/json（菠菜 LHCII，2.72 Å）；'
      + '同批 `/api/pdb/entry/experiment/1rwt` 200 / 1,305 B、`/search/pdb/select` 200（拟南芥 ngroups 2,852）、'
      + '`/api/mappings/best_structures/P78348` 200 / 7,948 B。仅证明这些端点本次可达。',
  },
  versionNote:
    'PDB 档案没有可从 API 读到的全局 release 号；每个条目自带 `release_date` / `revision_date`'
    + '（如 1rwt release 2004-03-30 / revision 2026-08-12），工具原样给出这两个日期。'
    + '不把查询时刻当数据库版本，也不按 PDB ID 外观推断条目的新旧。',
  caveats: [
    '**实验结构 ≠ 预测结构**：本源的条目来自 X-ray / cryo-EM / NMR 实验；AlphaFold 源是计算预测，'
      + '没有 PDB ID、分辨率或实验方法。两库按 UniProt accession 可以对上，但不能互相替代。',
    '**检索计数按实体（entity/链）**：Solr 的 `numFound` 会把同一条目的多条链重复计数；'
      + '本仓用 `group=true&group.field=pdb_id` 去重，同时报「实体文档数」与「条目数（ngroups）」，两者不是一回事。',
    '**分辨率不是质量评分**：NMR / 部分 cryo-EM 条目的 `resolution` 为 null，本仓原样标「未给」，不写成 0，'
      + '也不据此判「质量差」；R-free 只在 X-ray 条目里有。',
    '**coverage 是序列覆盖比例**：`best_structures` 的 `coverage` 指该链覆盖 UniProt 序列的比例（0–1），'
      + '不是结构质量、不是置信度；低 coverage 只说明只解析了片段。',
    '**两种 404 必须分清**：路由不存在是 `{"detail":"Not Found"}`（22 B）；路由存在但该 ID 无数据是'
      + '`{"message":"Requested endpoint does not contain any data"}`（58 B）。本仓只把后者当 no-data 哨兵。',
    '**不做整包下载**：本源只提供查询级元数据（条目摘要 / 实验 / UniProt→条目映射），不下载 PDB/mmCIF 结构文件；'
      + '需要坐标文件请走 PDBe 官方下载页，或按 `docs/源登记表.md` 的「大数据一律走 plantomics-download」处理。',
    '**物种覆盖只写了实测过的四个**：拟南芥 2,852 条、水稻 114、小麦 118、玉米 287（2026-11-23，按 pdb_id 去重）。'
      + 'PDB 收录的植物物种远不止这些，未逐种核过的不写进 `species`。',
    '许可：**EMBL-EBI Terms of Use（B 档，需署名）**；PDBe 页面未读到 CC0，不声称可再分发。'
      + '引用条目时按 PDB 官方要求给 PDB ID 与对应文献 DOI。',
  ],
};
