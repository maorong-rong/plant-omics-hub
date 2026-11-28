import type { SourceManifest } from '../../core/types.js';

/**
 * MaizeGDB（玉米遗传学与基因组学数据库）—— 第 25 源（按 main 最新计数；工单标注第 31 源）。
 *
 * 定级 T2：主站 / REST / qTeller / MaizeMine 全部 Cloudflare 403，没有可用的 JSON API；
 * 但官方静态数据面 `https://download.maizegdb.org/` 200，目录 + 批量文件路径稳定。
 * 本仓走**官方批量文件 + 本地索引**：下载用 `plantomics-download`，索引由
 * `npm run maizegdb:index` 在本地生成；三个工具运行时只读本地索引，不绕过 Cloudflare。
 *
 * 2026-11-24 实测（本机直连、无代理；证据见 `docs/源登记表.md` 与 `test/maizegdb.test.ts`）：
 *   - `https://www.maizegdb.org/` 403 / `cf-mitigated: challenge` / 5,588 B（5 次重试全 403，0.91–2.32 s）；
 *   - `/api`、`maizemine.maizegdb.org/service/version`、`qteller.maizegdb.org/`、`/about`、`/license` 均 403 challenge；
 *   - `https://download.maizegdb.org/` 200 / 27,116 B；B73 v5 GFF 12,251,264 B、非编码 GFF 257,316 B、
 *     GO CSV 3,556,105 B、v5 locus 125,651 B、v4 locus 151,969 B、Walley FPKM 7,269,343 B；
 *   - 上游 `.md5` 清单逐文件核对通过；`plantomics-download` 写出 manifest.json + download-log.md。
 *
 * 许可：`/about`、`/license`、`/terms` 全部 403，terms/data policy 原文**未核实**；
 * 2018 NAR 论文（PMC6323944）只声明论文本身为美国政府作品/公有领域，不是数据库数据许可。
 * 按 2026-11-24 口径：许可只记录、不设门槛；缓存仅本地研究用途、不再分发。
 */
export const manifest: SourceManifest = {
  id: 'maizegdb',
  displayName: '玉米遗传学与基因组学数据库（MaizeGDB）',
  services: ['gene', 'expression'],
  homepage: 'https://www.maizegdb.org/',
  apiBase: 'https://download.maizegdb.org',
  tier: 'T2',
  docs: 'https://download.maizegdb.org/',
  auth: 'none',
  species: ['Zea mays'],
  network: 'direct',
  probe: {
    path: '/Zm-B73-REFERENCE-NAM-5.0/Zm-B73-REFERENCE-NAM-5.0.README',
    expectStatus: 200,
    expect: 'any',
  },
  lastProbe: {
    date: '2026-11-24',
    ok: true,
    status: 200,
    ms: 1543,
    note:
      '`/Zm-B73-REFERENCE-NAM-5.0/Zm-B73-REFERENCE-NAM-5.0.README` 200 / 3,430 B（T2：只看状态码）；'
      + '同批下载 B73 v5 主 GFF 12,251,264 B / 非编码 GFF 257,316 B / GO CSV 3,556,105 B / '
      + 'v5 locus 125,651 B / v4 locus 151,969 B / Walley FPKM 7,269,343 B，md5 与上游清单一致。'
      + '主站 `www.maizegdb.org` 与 `/api`、MaizeMine、qTeller 均 Cloudflare 403 challenge（5 次重试全 403）。',
  },
  versionNote:
    'B73 NAM v5（Zm00001eb.1）：主 GFF 头写 `genebuild 2019-cshl`、文件生成 2020-07-02；'
    + '非编码 GFF 同批（4,547 个 non_coding gene）。GO CSV 标注 `annotation_version=Zm00001eb.1`。'
    + '表达是 Walley et al. 2016 Science 353:814-818 的 FPKM，B73 **v4**（Zm-B73-REFERENCE-GRAMENE-4.0，'
    + 'Zm00001d.2），23 个组织/条件；**不是** v5 自产表达，也不是 raw counts/TPM。'
    + '不把 GFF 的 2020 生成日期、GO CSV 的 2025 更新时间与 Walley 2016 混成单一 release 号。',
  caveats: [
    '**主站/JSON API 不可用**：`www.maizegdb.org`、`/api`、`maizemine.maizegdb.org`、`qteller.maizegdb.org` '
      + '2026-11-24 实测全部 Cloudflare 403（`cf-mitigated: challenge`）；不要写「MaizeGDB 没有数据」或猜 API 路径。'
      + '本仓只走官方静态批量面 `download.maizegdb.org`（200）',
    '**运行时只读本地索引**：三个工具不联网；缓存目录 `~/.cache/plantomics/downloads/maizegdb/<日期>/`，'
      + '不入 git、不进上下文。索引未就位时工具明确报缓存缺失并给下载/建索引命令，**不返回空结果**',
    '**许可未核实**：`/about`、`/license`、`/terms` 均 403；2018 NAR 论文（PMC6323944）的「US Government work / '
      + 'public domain」只覆盖论文本身，不是数据库条款。按 2026-11-24 口径只记录、不设门槛；'
      + '缓存仅本地研究用途、不再分发，不声称已获再分发许可',
    '**表达是 B73 v4 的 Walley 2016 数据集，不是 v5**：FPKM 不是 raw counts、也不是 TPM；'
      + 'v5 gene 经 locus 名映射到 v4，一对多时列出候选、不自动合并/平均；没有映射就明确说「没有映射」，'
      + '不写成「不表达」',
    '**一个 locus 可有多个 gene model**：locus 名是 MaizeGDB 的关联单位（数字或 symbol），不是跨库通用基因 ID；'
      + '不要把 locus 名当 TAIR/OS/GRM 等编号，也不要把一个 locus 的多个 gene model 合成一条',
    '**基因结构来自 GFF3**：坐标 1-based；只给基因/转录本/外显子/CDS/UTR 结构与位置，'
      + '不返回序列、变异、表型、蛋白结构或表达值；表达用 `maizegdb_expression`',
    '**版本口径分开写**：GFF 头写 `genebuild 2019-cshl`、生成于 2020-07-02；非编码 GFF 同批；'
      + 'GO CSV 的 `annotation_version=Zm00001eb.1`；Walley 表达是 2016 年 B73 v4。'
      + '不按 gene ID 外观猜版本，也不把三者合成一个 release',
    '**只做查询级**：不提供全库镜像、批量打包、BLAST、序列导出、qTeller 网页抓取或变体查询；'
      + '整包原始文件由用户按 manifest 自行下载，仓库只放索引/工具与哈希指针',
  ],
};
