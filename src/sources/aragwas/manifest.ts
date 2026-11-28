import type { SourceManifest } from '../../core/types.js';

/**
 * AraGWAS Catalog（拟南芥 GWAS 关联库）—— 第 22 源。
 *
 * 定级 T1：`https://aragwas.1001genomes.org/docs/` 是 Django REST framework 的
 * 可读文档页（200 / 118,364 B），`/docs/schema.js` 是机器可读 coreJSON
 * （200 / 18,752 B，含每个集合端点的字段与过滤参数）；`/api/` 根列出
 * studies / phenotypes / associations / genes / snps / genotypes / koassociations。
 * 2026-11-23 本机匿名实测（见 runs/aragwas/probe.jsonl）：
 *   - `/api/version/` 200 / 263 B（version=master、build=3、date=2024-02-29、githash=fec7da4…）
 *   - `/api/studies/` 200 / 22,864 B（count=462，每页 25）
 *   - `/api/studies/1/associations/?limit=3` 200 / 3,931 B（count=205）
 *   - `/api/genes/AT1G01010/associations/?limit=3&significant=p` 200 / 5,174 B（count=28）
 *   - `/api/search/search_results/FLC/` 200 / 6,724 B（study/phenotype/gene 三组）
 *
 * 覆盖口径：**只有 Arabidopsis thaliana**（AGI 基因模型 + 公开表型 GWAS）。
 * 单物种不否决；工具描述与 caveats 都写死这条边界，不冒充跨物种。
 *
 * 许可（B 档，见 runs/aragwas/license-probes.jsonl）：
 *   - 代码仓 1001genomes/AraGWAS 的 LICENSE 是 MIT（GitHub API 200 / 6,350 B；
 *     LICENSE 原文 “Permission is hereby granted … to deal in the Software without restriction”）。
 *   - 2020 NAR 数据库更新论文（PMC7145550）是 CC BY 4.0（原文 “unrestricted reuse,
 *     distribution, and reproduction … provided the original work is properly cited”）。
 *   - 站点 FAQ 原文 “Yes, all data in the AraGWAS Catalog is public. Please cite
 *     AraGWAS Catalog, the phenotype and original study of the GWAS results …”。
 *   - **数据条目本身没有单独的数据许可**：单 study 的 DataCite 记录
 *     `10.21958/gwas:1` 的 rightsList 为空，study JSON 也没有 license 字段。
 *   ⇒ 本仓按 B 档边界接入：只做查询级摘要，不下载整包、不镜像 HDF5/基因型、不再分发数据；
 *   工具尾注保留 AraGWAS + 原始研究 + study DOI 的署名。不把 MIT/CC BY 4.0 写成“数据已获再分发许可”。
 */
export const manifest: SourceManifest = {
  id: 'aragwas',
  displayName: '拟南芥 GWAS 关联库（AraGWAS Catalog）',
  services: ['gene', 'variant'],
  homepage: 'https://aragwas.1001genomes.org/',
  apiBase: 'https://aragwas.1001genomes.org/api',
  tier: 'T1',
  docs: 'https://aragwas.1001genomes.org/docs/',
  auth: 'none',
  species: ['Arabidopsis thaliana'],
  network: 'direct',
  probe: { path: '/version/', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    ms: 640,
    note: '`/api/version/` 200 / 263 B / 640 ms（version=master、build=3、date=2024-02-29）；'
      + '同批 `/api/` 200 / 424 B、`/api/studies/` 200 / 22,864 B（count=462）、'
      + '`/api/studies/1/associations/?limit=3` 200 / 3,931 B。',
  },
  versionNote:
    'API 自报 `/api/version/`：version=master、build=3、date=2024-02-29T17:15:16Z、'
    + 'githash=fec7da4ffc753c94938226664399a675780a2098。数据库没有统一 release 号，'
    + '不把 build 3 当数据库版本；每个 study 带 DataCite DOI（`10.21958/gwas:<pk>`）作为研究级锚点。',
  caveats: [
    '**只有拟南芥（Arabidopsis thaliana）**：基因 ID 是 AGI（AT1G01010 形态），表型来自 AraPheno；'
      + '不覆盖水稻/小麦/玉米等其它物种，也不做跨物种 ID 映射',
    '**GWAS 关联是统计关联，不是因果**：`score` 是 -log10(p)，显著性阈值按 study 各自算；'
      + '`overPermutation` / `overBonferroni` / `overFDR` 是相对该 study 阈值的标记，不是效应量，也不代表实验验证',
    '**significant 的上游行为与文档不一致**：文档写默认 p，但实测不传 `significant` 时返回未过滤的 top associations'
      + '（study 1 不传=205 条，显式 p=0 条）；本工具显式传 p/b/0，p 对没有超过 permutation 阈值的 study 会返回 0 条——'
      + '这不是“没有关联”，可改用 significant=0 看全部 top associations',
    '**关联 ≠ 变异 ≠ 表型值**：本库给的是“SNP/KO 突变 × 表型”的关联统计；'
      + '不返回原始基因型矩阵、不做表型值下载、不做富集或共定位；需要表型/基因型请走 AraPheno 官方发布物',
    '**许可 B 档**：代码仓 MIT、2020 论文 CC BY 4.0、FAQ 说 “all data public”，但单 study 的 DataCite '
      + 'rightsList 为空，数据条目没有单独的数据许可；本仓只做查询级摘要，不整包下载/不再分发数据，'
      + '引用时必须同时给 AraGWAS Catalog、原始研究（study DOI）与表型来源',
    '**不镜像整包**：`/api/genotypes/download`、`/api/koassociations/bulk_download`、整库 HDF5 均不在本仓工具内；'
      + '需要 bulk 请走官方 Download Center，本仓不缓存受限/大体积数据',
    '**search 端点的上游计数与返回条数可能不一致**（实测 flowering：count=[0,16,43]，本页 study 返回 25 条）；'
      + '工具按返回条数呈现，并原样标注上游 count，不把 count 当“总数”解释',
    '**错误形态**：不存在的 study 是 404 + DRF 通用 `{"detail":"Not found."}`（不是有文档的 not-found 哨兵）；'
      + '不存在的 AGI 实测 500 HTML（不是 404）。两者都不能写成“该对象不存在”，一律落 AMBIGUOUS_NO_DATA / UPSTREAM_UNREACHABLE',
    '**版本锚**：`/api/version/` 的 build 3 / 2024-02-29 / githash 是 API 构建信息，不是数据库 release；'
      + '研究级版本用 study 的 DataCite DOI，不按字段猜',
  ],
};
