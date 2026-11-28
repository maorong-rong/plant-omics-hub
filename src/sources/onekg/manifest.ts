import type { SourceManifest } from '../../core/types.js';

/**
 * 1001 Genomes（拟南芥自然变异）—— 第 25 源（计数以最新 main 为准；本单按 main 24 源/93 工具接线）。
 *
 * 三个查询级出口（都读**本地索引**，不联网）：
 *   1. `onekg_variants`：染色体区间或 TAIR10 基因 ID → imputed SNP 位点 + value=1 计数；
 *   2. `onekg_accessions`：生态型名 / admixture group / collector / 测序方 → accession 集合；
 *   3. `onekg_accession`：accession ID 或名称 → 单条元数据。
 *
 * 数据底座（2026-11-24 本机实测，全部用 `src/download` 下载、落本地缓存）：
 *   - `SNP_matrix_imputed_hdf5/1001_SNP_MATRIX.tar.gz`：332,060,175 B，sha256
 *     `015fec67d8de2048f8a46d7f3abac848ecb1e002340cbdc98eccaae5fc69ca0a`；
 *     内含 `imputed_snps_binary.hdf5`（919,098,786 B，官方 md5 `6857bf13f35d3e36d555958ef33d7b77`），
 *     `positions` 10,709,949 × int32、`snps` 10,709,949 × 1,135 int8（0/1）、`accessions` 1,135；
 *   - `https://1001genomes.org/1135/accessions`：949,570 B，sha256 `a24ff23c…`，HTML 表 1,135 行；
 *   - TAIR10 GFF3（Ensembl Plants release 57，9,539,540 B，sha256 `104479b7…`）：只用于基因 ID → 区间，
 *     **不是 1001G 发布物**。
 *
 * 可达性（2026-11-24 本机直连、匿名 GET）：
 *   - `/data/GMI-MPI/releases/v3.1/README` 200 / 569 B / 0.89 s（probe 路径）；
 *   - 首页 200 / 9,161 B / 1.20 s；release 目录 200 / 9,747 B / 1.07 s；
 *   - VCF `1001genomes_snp-short-indel_only_ACGTN.vcf.gz` HEAD 200，
 *     `Content-Length: 19,230,910,695 B`，`Last-Modified: 2015-09-25 15:48:36 GMT`；
 *     `Range: bytes=0-499999` → 206 / 500,000 B，解压 `#CHROM` 列 = 1,135 个样本；
 *   - accession 表 200 / 949,570 B / 2.41 s。
 *
 * 许可（**照录，不当作已获再分发许可**）：
 *   - <https://1001genomes.org/policy>（200 / 8,128 B，2026-11-24 实测）原文：
 *     "The data may be freely downloaded and used by all who respect the restrictions in the
 *      previous paragraphs. While still in waiting period status, the data should not be
 *      redistributed or repackaged without permission from MPI."
 *   - 同页还写 "being made available before scientific publication"，并限制全基因组/染色体级分析先发表；
 *     站点上没有 CC/OSI 许可。按 2026-11-24 作者定：**许可只记录、不作接入门槛**；但本项目的硬线是
 *     只本地研究用，不做镜像、不转售、不把数据包随仓库分发。
 *
 * 与 AraGWAS 的关系：两者同属拟南芥群体遗传，**不是互相独立的证据**；不能写成“两个独立来源互相验证”。
 *
 * 边界：矩阵是二值 imputed SNP，不含 REF/ALT 碱基、indel/SV、表达或表型；按基因查变异依赖 TAIR10
 * 注释坐标，不是 1001G 自带注释。19.2 GB 的 VCF 与 132 GB 的 with-tair10 VCF 均未整包下载。
 */
export const manifest: SourceManifest = {
  id: 'onekg',
  displayName: '1001 Genomes（拟南芥自然变异，MPI）',
  services: ['variant', 'sample-meta'],
  homepage: 'https://1001genomes.org/',
  apiBase: 'https://1001genomes.org',
  // T2：没有 JSON API；发布目录与固定文件 URL 稳定可参数化（v3.1），工具读本地索引。
  tier: 'T2',
  docs: 'https://1001genomes.org/data/GMI-MPI/releases/v3.1/',
  auth: 'none',
  species: ['Arabidopsis thaliana'],
  network: 'direct',
  probe: {
    path: '/data/GMI-MPI/releases/v3.1/README',
    expectStatus: 200,
    expect: 'any',
  },
  lastProbe: {
    date: '2026-11-24',
    ok: true,
    status: 200,
    ms: 893,
    note: '`/data/GMI-MPI/releases/v3.1/README` 200 / 569 B / 0.89 s。同批首页 200 / 9,161 B、'
      + 'release 目录 200 / 9,747 B、accession 表 200 / 949,570 B / 2.41 s；'
      + 'VCF HEAD 200 / Content-Length 19,230,910,695 B / Last-Modified 2015-09-25，Range 206 且 #CHROM=1,135 样本。',
  },
  versionNote:
    '1001 Genomes release v3.1：VCF `Last-Modified 2015-09-25 15:48:36 GMT`；SNP 矩阵 HDF5 生成于 2014，'
    + '官方 md5 `6857bf13f35d3e36d555958ef33d7b77`；accession 表 1,135 行（本仓 2026-11-24 快照，'
    + 'sha256 `a24ff23ce73488d9ceb149eb7d994e0d6c0fdfa36fdbf0d99daa9d8f2c3f473f`）。'
    + '主论文：1001 Genomes Consortium, Cell 166(2):481-491 (2016)。',
  caveats: [
    '许可照录：MPI Data Usage Policy（https://1001genomes.org/policy）原文要求 '
      + '"the data should not be redistributed or repackaged without permission from MPI"，'
      + '并仍写 pre-publication/waiting period；站点没有 CC/OSI 许可。本仓只本地研究使用，'
      + '不做镜像、不转售、不把数据包随仓库分发，不声称已获再分发许可',
    '与 AraGWAS 同属拟南芥群体遗传，**不是互相独立的证据**；不得写成两个独立来源互相验证',
    '本地索引只含 imputed SNP 矩阵：10,709,949 位点 × 1,135 accession，0/1 二值；'
      + '不携带 REF/ALT 碱基，不含 indel/SV、表达量或表型；「value=1 计数」不是经 REF/ALT 验证的 ALT 计数',
    '按基因查变异时，基因坐标来自 Ensembl Plants release 57 的 TAIR10 GFF3（27,655 个 gene），'
      + '**不是 1001G 发布物**；矩阵里没有基因注释',
    '19.2 GB 的 VCF 与 132 GB 的 with-tair10 VCF 均未整包下载；需要全量变异/indel 请走官方 release 与 '
      + '`plantomics-download`，本仓只放索引/查询工具与指针',
    '本地缓存未就位时工具会报错并给下载/建索引命令，**不返回空表**；缓存只落 '
      + '`~/.cache/plantomics/downloads/1001g/<日期>/`，不入 git、不进上下文',
    'accession 表没有国家字段；admixture group 是群体遗传分组，不是国家/地理来源',
  ],
};
