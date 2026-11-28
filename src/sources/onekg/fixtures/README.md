# 1001 Genomes fixtures（**不含数据包**）

这些文件只用于离线测试解析器/工具边界，**不是 1001G 数据镜像**。

| 文件 | 来源 | 抓取/生成 | 说明 |
|---|---|---|---|
| `accessions-excerpt.html` | <https://1001genomes.org/1135/accessions>（2026-11-24 快照 sha256 `a24ff23ce73488d9ceb149eb7d994e0d6c0fdfa36fdbf0d99daa9d8f2c3f473f`，949,570 B） | 截取表头 + 前 3 行（88 / 108 / 139） | 官方 HTML 表有 1,135 行、8 列；这里只保留解析断言用得到的行 |
| `genes-excerpt.gff3` | <https://ftp.ensemblgenomes.ebi.ac.uk/pub/plants/release-57/gff3/arabidopsis_thaliana/Arabidopsis_thaliana.TAIR10.57.gff3.gz>（sha256 `104479b7d590960639a6b9ede860f41d3e47e465456c2c1a1dd45ff1eecdd6ff`） | 截取 4 条 `gene` feature（AT1G01010/20/30 + 一条 Mt 基因用于过滤断言） | 27,655 个 gene 的完整表**不入仓**；索引在 `npm run onekg:index` 时本地生成 |

测试里的变异矩阵是**合成数据**（`test/onekg.test.ts` 临时目录写 `positions.i32` / `alt_counts.u16`），
不来自 1001G；真实矩阵只落 `~/.cache/plantomics/downloads/1001g/<日期>/`，不入 git、不进上下文。

许可：MPI Data Usage Policy（<https://1001genomes.org/policy>）要求未经 MPI 许可不得再分发/重打包；
本仓只本地研究使用，不做镜像、不转售、不把数据包随仓库分发。
