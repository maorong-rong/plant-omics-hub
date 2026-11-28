import type { SourceManifest } from '../../core/types.js';

/**
 * g:Profiler —— 第 22 源（功能富集 / 基因 ID 转换 / 同源映射）。
 *
 * 定级 T1：官方 API 文档 `https://biit.cs.ut.ee/gprofiler/page/apis` 明确了
 * g:GOSt / g:Convert / g:Orth / SNPense 的 URL、方法与 JSON 参数；2026-11-24 本机
 * 匿名实测 g:GOSt、g:Convert、g:Orth 均为 200 JSON（见 fixtures/README.md）。
 *
 * **许可门槛（本单先核后写）**：服务条款
 * `https://biit.cs.ut.ee/gprofiler/page/terms-of-service` 2026-11-24 实测 200，
 * §2 原文允许 “download, publish, share and reuse the results g:Profiler returns”，
 * 条件是引用 g:Profiler（§6）并遵守底层数据源条款（§4）。因此本源按“结果可再分发”
 * 接入；但 KEGG / TRANSFAC 等底层源对商业再分发有额外限制，工具默认只查 GO:BP，
 * 不把 g:Profiler 的条款当成底层源的授权。
 *
 * **只做查询级**：三个工具都按一次查询返回，不下载 GMT / 注释整包，也不做全库镜像。
 *
 * 覆盖口径：g:Profiler 的 organisms_list 实测 1,113 个物种；本仓只把六种作物
 * （拟南芥 / 水稻 / 玉米 / 小麦 / 高粱 / 大麦）写进 species，不按目录规模声称覆盖全部植物。
 * 注意 API 里没有裸 `oryza sativa` / `hordeum vulgare`：水稻用 `osativa`（粳稻）或
 * `oindica`（籼稻），大麦用 `hvgoldenpromise`（Hordeum vulgare subsp. vulgare）。
 */
export const manifest: SourceManifest = {
  id: 'gprofiler',
  displayName: '功能富集与基因转换（g:Profiler）',
  services: ['enrichment', 'id-convert', 'homology'],
  homepage: 'https://biit.cs.ut.ee/gprofiler/',
  apiBase: 'https://biit.cs.ut.ee/gprofiler/api',
  tier: 'T1',
  docs: 'https://biit.cs.ut.ee/gprofiler/page/apis',
  auth: 'none',
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Zea mays', 'Triticum aestivum', 'Sorghum bicolor', 'Hordeum vulgare'],
  network: 'direct',
  probe: {
    // 同时核“JSON 能解析”“返回的是指定物种”“extra_data 带回命名空间”三件事。
    path: '/util/organisms_list?organism=athaliana&extra_data=True',
    expectStatus: 200,
    expect: 'json',
  },
  lastProbe: {
    date: '2026-11-24',
    ok: true,
    status: 200,
    ms: 1102,
    note: '`/api/util/organisms_list?organism=athaliana&extra_data=True` 200 / 1,120 B / 1.10 s；'
      + '同批 `/api/util/organisms_list`（全量）200 / 182,990 B / 4.11 s / 1,113 个物种；'
      + 'g:GOSt POST `/api/gost/profile/` 200 / 26,039 B / 1.55 s（拟南芥 20 基因 / GO:BP / 33 条显著）；'
      + 'g:Convert POST `/api/convert/convert/` 200 / 992 B / 1.44 s；'
      + 'g:Orth POST `/api/orth/orth/` 200 / 2,221 B / 1.07 s。'
      + 'GET `/api/gost/profile/` 实测 405（该端点只接受 POST）。',
  },
  versionNote:
    'g:GOSt 响应 `meta.version` 实测 `e114_eg62_p19_9dc92ac8`（与 API 文档页页脚一致；页面写 database updated 2026-03-20）；'
    + '但 `/api/util/data_versions?organism=athaliana` 同批返回 `gprofiler_version=e114_eg59_p19_9dc92ac8`、'
    + 'Ensembl Plants `biomart_version=59`。两处版本串的 `eg59/eg62` 不一致，本仓原样引用响应里的版本，'
    + '不替上游统一、也不推断发布日期。',
  caveats: [
    '**许可**：服务条款 §2 明确允许下载、发布、共享与复用结果，条件是引用 g:Profiler 并遵守底层数据源条款（§4）；'
      + '§4 同时写“some sources restrict commercial use or redistribution of their data”。本仓只做查询级返回，'
      + '不镜像 GMT/注释整包；需要商业再分发 KEGG/TRANSFAC 等底层数据时请自行核对该源许可',
    '**分析端点只接受 POST JSON**：`GET /api/gost/profile/` 实测 405 / 153 B；本源三个工具都走 POST 白名单，'
      + '不接受 GET 参数拼接',
    '**富集是统计结果，不是因果**：p 值取决于基因列表、数据源、背景集（domain_scope）、校正方法与阈值；'
      + '显著条目只说明“该列表在该注释集中过度出现”，不能写成“该通路导致表型”或“实验验证”',
    '**默认只查 GO:BP**：g:Profiler 不传 `sources` 时等价于全部数据源（含 KEGG / TRANSFAC / MIRNA 等）；'
      + '本仓默认 `["GO:BP"]` 以避开底层源再分发限制，需要 KEGG/Reactome/WikiPathways 时必须显式指定',
    '**`converted=None` / `ortholog_ensg=N/A` 不是“不存在”**：g:Convert 对不支持的 target 命名空间、'
      + 'g:Orth 对无效 target 物种都可能返回 200 + 占位串；本仓按“本次未转换/上游未给出映射”呈现，'
      + '不据此断言基因 ID 不存在或没有同源基因',
    '**一个输入可能多行**：g:Convert 的 `n_converted>1` 与 g:Orth 的 `n_result>1` 都是多个目标；'
      + '表格逐行保留，不合并成一条、也不替用户挑一个',
    '**物种 ID 不是物种名**：本仓只内置六种作物的拉丁名 → g:Profiler ID 别名；'
      + '其余物种必须传 g:Profiler 自己的 ID（见 organisms_list），不按拉丁名猜 ID',
    '**不提供整包下载**：没有 GMT、注释表或全库导出工具；大结果只做正文裁剪，不落盘、不入库',
    '**evidence code 可选但不做实验证据分级**：`include_evidence=true` 时正文只汇总上游 `intersections` 里的证据码计数；'
      + 'IEA 是电子推断，不能写成实验证据；默认关闭以减小响应',
  ],
};
