import type { SourceManifest } from '../../core/types.js';

/**
 * ThaleMine（BAR / University of Toronto）—— 第 25 源（2026-11-24 接线）。
 *
 * 定级 T1：InterMine 5.1 REST API（`/service/version|model|templates|query/results|template/results`），
 * 匿名、无 key；2026-11-24 本机直连实测（fixtures/README.md 与 runs/thalemine/ 留证据）：
 *   - `GET /thalemine/`（落到 begin.do）        200 / 152,668 B / 2.07 s，页脚 BAR ThaleMine v5.1.0-20250704
 *   - `GET /service/version`                    200 / 3 B（正文 `35`）/ 0.99 s
 *   - `GET /service/model`                      200 / 35,317 B / 1.46 s（106 个 class）
 *   - `GET /service/templates?format=json`      200 / 11,859 B / 3.25 s（11 个模板）
 *   - 基因查询 AT3G24650                        200 / 2,135 B / 0.82 s（TAIR curator summary、Chr3、3,816 bp）
 *   - 互作模板（Gene_interacting genes1.8.0）   200 / 6,438 B / 1.24 s
 *   - GeneRIF 模板（gene_generif）              200 / 9,621 B / 0.93 s
 *
 * 许可（B 档，**不写成整库 CC BY**）：BAR About 页 Open Data Policy 原文
 * 「The data on the BAR - including eFP Browser and ePlant outputs - are available for use under a
 * CC-BY 4.0 licence. Please cite the appropriate data sets and tools when using BAR data in a
 * publication.」ThaleMine 列在同一页的 Additional BAR resources 与 BAR 工具清单里，站点级按 CC BY 4.0；
 * 但 ThaleMine 自身没有独立许可页（license.do / terms.do / about.do 均 HTTP 500），且 `DataSet.licence`
 * 逐数据集混合：BioGRID=MIT、IntAct=Apache-2.0、GO/UniProt/PSI=CC BY 4.0、Panther=GPL、
 * TAIR/NCBI/InterPro 为 null（未填，不等于“没有许可”）。只做查询级元数据/注释，不做整包下载。
 *
 * 没有表达量：v35 的 model 里没有 `Expression` / `MicroArrayAtlas` 类，`DataSet` 也只有
 * BioGRID / IntAct / GeneRIF / GO / TAIR / UniProt / InterPro / Panther / PSI；
 * 主页说的 “gene expression” 指向已接入的 BAR eFP（`bar` 源），本源不重复造表达工具。
 */
export const manifest: SourceManifest = {
  id: 'thalemine',
  displayName: '拟南芥整合数据仓库（ThaleMine）',
  // 只声明实测确有的服务；没有表达量 class，因此不声明 expression。
  services: ['gene', 'interaction'],
  homepage: 'https://bar.utoronto.ca/thalemine',
  apiBase: 'https://bar.utoronto.ca/thalemine',
  tier: 'T1',
  docs: 'https://bar.utoronto.ca/thalemine/api.do',
  auth: 'none',
  // 本实例的 Organism 只有 Arabidopsis thaliana / Homo sapiens / Saccharomyces cerevisiae；
  // 后两个是互作实验的宿主/来源，不是本源的基因覆盖。检索层只按拟南芥承诺。
  species: ['Arabidopsis thaliana'],
  network: 'direct',
  probe: { path: '/service/version?format=json', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-24',
    ok: true,
    status: 200,
    ms: 660,
    note: '/service/version?format=json 200 / 106 B，version=35（第 1 次尝试）；'
      + '同批 begin.do 200 / 152,668 B、model 200 / 35,317 B、templates 200 / 11,859 B。',
  },
  versionNote:
    'InterMine API 35（/service/version，2026-11-24 实测）；页面页脚 BAR ThaleMine v5.1.0-20250704；'
    + 'BAR About 页 Additional BAR resources 写 v5.1.0-20230710，两处不一致，原样记录、不合并。'
    + '上游没有全局 release 日期；DataSet 共 19 个（BioGRID / IntAct / GeneRIF / GO / TAIR / UniProt / '
    + 'InterPro / Panther / PSI 等）。',
  caveats: [
    '许可 B 档：BAR 站点级 Open Data Policy 为 CC BY 4.0（“The data on the BAR … are available for use '
      + 'under a CC-BY 4.0 licence”），ThaleMine 列在 BAR 资源清单内；但 ThaleMine 自身没有独立许可页，'
      + 'DataSet.licence 逐数据集混合（BioGRID=MIT、IntAct=Apache-2.0、GO/UniProt/PSI=CC BY 4.0、'
      + 'Panther=GPL；TAIR/NCBI/InterPro 为 null）。不写成“整库 CC BY”，只做查询级元数据/注释，'
      + '按数据集与文献署名，不整包下载、不转售。',
    '没有表达量数据：v35 的 model 没有 Expression / MicroArrayAtlas 类，DataSet 也没有表达数据集；'
      + '主页的 “gene expression” 指向 BAR eFP（已接入的 `bar` 源）。本源三个工具都不返回表达量，'
      + '不能把 GeneRIF/TAIR 注释条数写成“表达量/实验数”。',
    'InterMine query/results 的每个 where 约束必须带 `code`；同一查询去掉 code 上游返回 HTTP 500 '
      + '“Service failed”（2026-11-24 实测），不是“数据不存在”。本仓所有查询都显式带 code。',
    'BAR 的 WAF 对共享默认 UA（`plant-omics-mcp/0.1 …`）返回 403 HTML（`Request forbidden by administrative rules`），'
      + '同一 URL 换项目 UA 返回 200 JSON；本仓只在 ThaleMine 请求上覆盖 user-agent（与 `bar` 源同一处理），'
      + '不改全局 UA。403 不是“数据不存在”。',
    '互作是 BioGRID / IntAct 的策展条目：一行对应一条证据，同一伙伴可有多条（不同检测方法/文献）；'
      + '检测方法与 PubMed 原样返回，不把互作改写成“实验验证/预测”二选一，也不是 STRING 置信网络；'
      + '含自互作；不返回 PDI（蛋白-DNA 互作）。',
    'GeneRIF 是 NCBI 策展的一句话功能语句，每条配 PubMed；`timeStamp` 是上游最后更新时间，'
      + '不是实验时间；历史语句可能已被后续工作修正，不能当表型测量值。',
    'TAIR curator summary 是自由文本，可能很长；正文按预算节选，完整字段在 raw；'
      + '它不等于结构化表型/表达记录。',
    '物种：本实例 Organism 还有 Homo sapiens / Saccharomyces cerevisiae（互作实验宿主/来源），'
      + '但基因记录只承诺 Arabidopsis thaliana；不把这两个宿主算作物种覆盖。',
    '版本：页面 v5.1.0-20250704 与 About 页 v5.1.0-20230710 不一致；API 只自报 35，无 release 日期。',
    '只做查询级：AGI/symbol 精确查询、互作与 GeneRIF；不提供全库导出、批量下载或整包镜像。',
  ],
};
