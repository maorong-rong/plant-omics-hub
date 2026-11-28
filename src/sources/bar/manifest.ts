import type { SourceManifest } from '../../core/types.js';

/**
 * BAR（Bio-Analytic Resource for Plant Biology，多伦多大学 Provart 实验室）。
 *
 * 定级 T1：官方 API 有机器可读 Swagger 2.0（`/api/swagger.json`，2026-11-23 实测 200 / 32,027 B），
 * `/api/` 是 Swagger UI。NAR 2025 更新文（Sullivan et al., doi:10.1093/nar/gkae920）明确
 * 「provides an API for researchers to be able to access BAR data programmatically」。
 *
 * 2026-11-23 本机匿名直连实测（详见 fixtures/README.md 与 runs/bar/）：
 *   - GET /api/efp_image/                                             200 / 8 个 eFP 图像物种
 *   - GET /api/microarray_gene_expression/arabidopsis/databases        200 / 22 个 view→database
 *   - GET /api/microarray_gene_expression/{14 物种}/databases          200 / 仅这 14 个物种有目录
 *   - GET /api/gene_expression/expression/embryo/AT3G24650             200 / 25 条表达值
 *   - GET /api/gaia/aliases/ABI3                                       200 / 跨物种别名命中
 *   - GET /api/interactions/rice/LOC_Os03g19590                        200 / 12 条互作
 *   - GET /api/loc/rice/LOC_Os03g19590.1                               200 / Nucleus
 *
 * 许可：BAR Open Data Policy「The data on the BAR - including eFP Browser and ePlant outputs -
 * are available for use under a CC-BY 4.0 licence. Please cite the appropriate data sets and
 * tools when using BAR data in a publication.」→ 数据 CC BY 4.0；无固定署名串，按数据集/工具引用。
 * SUBA 数据另有 CC BY 4.0 声明（suba.live），需引用 Hooper et al. 2017。
 *
 * 版本锚：about 页「BAR Version 23-09」；API swagger `info.version=0.0.1`；各 eFP 数据集未在 API 中声明版本。
 */
export const manifest: SourceManifest = {
  id: 'bar',
  displayName: '植物生物学分析资源（BAR）',
  homepage: 'https://bar.utoronto.ca/',
  apiBase: 'https://bar.utoronto.ca/api',
  // 「亚细胞定位」「PDI」不在 /catalog 的封闭服务词表里；不新增 key，只声明实测确有的服务。
  // 定位能力由工具描述与 capability-catalog 表达（与 Plant Reactome 的处理一致）。
  services: ['gene', 'expression', 'interaction'],
  tier: 'T1',
  docs: 'https://bar.utoronto.ca/api/',
  auth: 'none',
  // 检索层只按这 4 个物种承诺覆盖（它们有中文映射、且本仓实测有表达数据集）。
  // 工具层另实测 14 个物种的 dataset 目录（见 bar_expression_datasets 的物种清单），
  // 但 manifest.species 的语义是「主要覆盖的物种」，不把这 14 个全写进来假装检索层都路由。
  // 互作/定位 JSON 端点只有水稻；拟南芥互作/SUBA 定位走 AIV legacy CGI。
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Zea mays', 'Triticum aestivum'],
  network: 'direct',
  probe: { path: '/efp_image/', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    ms: 2146,
    note: '/api/efp_image/ 实测 200 / 152 B / 8 个物种；gene_expression、gaia、interactions、loc '
      + '四类端点均 200 JSON。网页 eFP CGI（efp_arabidopsis/cgi-bin/efpWeb.cgi）POST 实测返回'
      + '「Captcha failed」，本仓不使用该 CGI；/api/ 端点未出现 CAPTCHA。',
  },
  versionNote:
    'BAR Version 23-09（about 页，2026-11-23 读取）；API swagger info.version=0.0.1；'
    + '各 eFP 数据集/ThaleMine 未在 API 响应里给出统一版本号——本仓按“数据集名 + 查询时刻”记录，不猜版本。',
  caveats: [
    'eFP 值不是 raw counts：eFP 网页默认 Absolute 模式，帮助页说明显示的是按阈值缩放的归一化信号'
      + '（TGT 500 / RMA / TGT 100 等），Relative 模式才是相对对照值；API 不暴露 mode/阈值/归一化字段。'
      + '因此本仓只写“数据集内处理后信号值”，不写 raw counts，也不跨数据集/物种比较数值。',
    'WAF/UA：BAR 对共享默认 UA（`plant-omics-mcp/0.1 (research aggregation; see README)`）返回 403 HTML'
      + '「Request forbidden by administrative rules」；同一 URL 换成带项目地址的 UA 返回 200 JSON。'
      + '本仓只在 BAR 请求上显式覆盖 user-agent，不改全局 UA；这不是 CAPTCHA，也不是源不可用。',
    '网页 eFP CGI 有 CAPTCHA：POST /efp_arabidopsis/cgi-bin/efpWeb.cgi 返回「An error has occurred: Captcha failed」，'
      + '页面要求算术题。本仓不绕过、不提交该表单；只用 /api/ JSON 端点（实测无 CAPTCHA）。',
    '互作证据边界：官方 Swagger 只写 `/api/interactions/{species}/{query_gene}` 支持 rice，未给证据类型、实验方法、'
      + '文献字段；响应只有 protein_1/protein_2/total_hits/Num_species/Quality/pcc。'
      + '本仓不把 rice 互作称为预测或实验验证——字段语义（Quality 是否即 interolog CV）在 BAR 帮助页只对 AIV 说明，'
      + '对 rice 端点未文档化。拟南芥的文献互作走 AIV 2.0 的 legacy CGI（返回 reference + MI），见下条。',
    '拟南芥互作/定位的两条能力走 legacy CGI，不在 OpenAPI 里：'
      + '`/interactions2/cgi-bin/get_interactions_dapseq.php`（POST JSON，返回 reference/MI/pcc）与'
      + '`/interactions2/cgi-bin/suba4.php`（POST JSON，SUBA4 证据 flags + 位置计数）。'
      + '两者是 AIV 2.0 前端实际调用的端点（2026-11-23 实测 200 application/json），但未被 swagger 收录；'
      + '本仓按 T2 证据处理并在 fixtures/README.md 记录真实请求。',
    '定位证据类型：`/api/loc/rice` 只返回 `predicted_location` 字段，没有 experimental/predicted/homolog 分类；'
      + 'SUBA 是拟南芥数据库（suba.live 原文 “Arabidopsis Subcellular Database”），不能把 rice 的 predicted_location 说成 SUBA。'
      + '拟南芥 SUBA4 端点返回 `includes_predicted` / `includes_experimental` 两个基因级 flags 与位置分数，'
      + '本仓原样透出；未观察到 homolog 分类（`include_homologs` 参数实测被忽略）。',
    '物种覆盖不均：eFP 图像 API 8 个物种（arabidopsis/arachis/cannabis/grape/maize/rice/sorghum/soybean）；'
      + '表达数据集目录 14 个（工具层实测，manifest 只按拟南芥/水稻/玉米/小麦 4 个物种承诺检索层覆盖）；'
      + '互作/定位 JSON 端点只有 rice（拟南芥走 AIV CGI）。'
      + 'BAR 论文写 29–33 个物种、eFP 图像 API 只有 8 个——口径不同，不互相换算；“32 物种”未在任何官方页面找到。',
    '表达值按数据集取：微阵列数据集多数要求 Affymetrix 探针号（如 261585_at），不是基因 ID；'
      + '只有部分拟南芥 RNA-seq 数据集接受 AGI（本仓实测 klepikova/single_cell/embryo/germination/'
      + 'shoot_apex/gynoecium/silique/dna_damage）。上游没有“基因 ID → 探针号”的公开 API，本仓不猜映射。',
    '200 也可能是业务错误：部分端点用 `{"wasSuccessful": false, "error": "..."}` + HTTP 200 表示参数错'
      + '（如未知物种）。工具层必须查 `wasSuccessful`，不能只看状态码。',
    'not-found 语义：404 + `error="Nothing found"`（Gaia 无别名命中）与 404 + '
      + '`error="No expression data found for …"` 才是 NO_DATA_CONFIRMED；只表示“本次查询无记录”，'
      + '不写成“该基因不存在”。其余 400/404 一律 AMBIGUOUS_NO_DATA。',
  ],
};
