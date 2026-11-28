# fixtures 说明

这些 JSON 是**真实响应的裁剪版**，不是编的，也不是全量。

| 文件 | 真实请求 | 抓取日期 | 裁掉了什么 |
|---|---|---|---|
| `known-search.json` | `GET /genes/known/search?searchid=VRN1` | 2026-10-27 | `records` 只留前 3 条（原始 16 条） |
| `gene-detail.json` | `GET /genes/detail/TraesCS5A02G391700` | 2026-10-27 | 未裁剪 |
| `expression-projects.json` | `GET /expression/projects` | 2026-10-27 | `projects` 从数百条裁到 5 条（每个 group 留一条）；原始响应约 600 KB |
| `expression-query.json` | `GET /expression/query?gene_ids=TraesCS5A02G391700&project=PRJEB5314_paired_tbl` | 2026-10-27 | 未裁剪 |
| `papers.json` | `GET /papers?q=vernalization` | 2026-10-27 | `papers` 只留前 3 条（原始 20 条 / total 256） |
| `id-conversion.json` | `GET /id-conversion?ID=TraesCS6B01G342500.1&gene_version=IWGSCv1_result` | 2026-10-27 | 未裁剪 |

## ✅ 2026-10-29 已换成真实抓取（合成件已全部淘汰）

上游恢复后重新采集，5 个文件**全部为真实响应**，`capture.simulated = false`，原始字节数与故障前一致：

| 文件 | 请求 | 字节 | 形态 |
|---|---|---|---|
| `homologs.json` | `GET /homologs/wheat-rice-arabidopsis?gene_id=TraesCS5A02G391700&max_targets=3` | 1,777 | 200，`count=6`，Rice 3 + Arabidopsis 3 |
| `homologs-empty.json` | 同上，`gene_id=TraesCS9Z99G999999` | 141 | 200，`count=0`、`hits=[]` |
| `variant-datasets.json` | `GET /VariantHub/datasets` | 6,675 | 200，3 参考基因组 / 29 数据集 |
| `variant-query.json` | `GET /VariantHub/query?dataset=whealbi_minocc10&region=chr1A:1-200000&limit=2` | 9,398 | 200，1 条记录；`samples` 487、`genotypes` 487 原样保留 |
| `variant-query-empty.json` | 同上，`region=chr1A:1-100` | 4,697 | 200，`total=0`、`records=[]` |

**真实数据纠正了我此前三处合成假设（都写在测试里了）**：

1. **`genome_concordant` 比例反了**：真实是 **27 个 true、2 个 false**（`WEC_filtered_SNPs`、`WEC_filtered_INDELs`），我合成时几乎全留空。
2. **`references[].name` 才是参考基因组字段**，不是 `reference`。我原来优先读 `reference`、回退 `display`，导致拿不到稳定标识——已修。
3. **`qual` 是点号** `"."`（不是数值），`filter` 是 `"PASS"`，与实测一致。

**`info.ANN` 的真实字段序**（这条修正过一个真 bug）：`Allele|Consequence|IMPACT|SYMBOL|Gene|...`，索引 0 是等位基因。原来取 `parts[0..2]` 会把基因 ID 整列错位。

## 坐标基数：仍不能声称"上游是 1-based"

边界实验（2026-10-29，上游恢复后）结果：

| region | 结果 |
|---|---|
| `chr1A:168831-168831` | **400** `Region length must be > 0 and <= 5000000 bp`（长度按 `end − start` 算） |
| `chr1A:168831-168832` | 200，命中 pos=168831 |
| `chr1A:168832-168833` | 200，0 条 |
| `chr1A:168830-168831` | 200，命中 pos=168831 |

②③ 看似半开区间，但 ④ 的 `end=168831` 若排他就不会命中，**四次不足以定死端点语义**。能确定的只有 **`start === end` 非法**（上游按 `end − start` 校验长度）。因此：

- 本地增加 `start < end` 校验，单位点查询在本地就拒绝并提示用 `pos-1-pos+1`；
- 正文与描述**不写"上游是 1-based"**，只写"按 1-based 处理，上游基数未证实"。

## 四类结果必须分开（不许混淆）

| 结果 | 形态 | 本仓行为 |
|---|---|---|
| 区间非法（`start == end` 等） | **400** + `Region length must be > 0` | 本地先拒，零请求；若上游返回 400 → `UpstreamError`，**不当查无** |
| 服务不可用 | **503** + Apache HTML | `UpstreamError`，明确"上游不可用" |
| 查无 | 200 + `total=0` + `records:[]` | 成功文本 + "0 条不等于该区间没有变异" |
| 正常 | 200 + records 非空 | 表格 + 出处 |


## 为什么裁剪

1. **PR diff 可读**：全量 fixture 会让每次改动变成几千行噪音，review 时没人看。
2. **断言只关心结构**：测试要证明的是"我们能正确解析和排版"，不是"上游有 256 篇文献"。
3. **仓库体积**：600 KB 的单个 fixture 进 git 就没法回头了（真实大响应应裁剪后入库）。

## Pfam 注释回放（2026-10-29）

- `pfam-pos.json`：`GET https://wheatomics.sdau.edu.cn/api/genes/functions/pfam?ID=PF00319`，原始响应111440 B，HTTP 200；保留全部358条记录及原始count，仅裁字段为gene_primary、chromosome、start_mb、end_mb、domain，未伪造分页。
- `pfam-neg.json`：同端点`ID=PF999999`，原始响应167 B，HTTP 200，原始count=0、records=[]。
- 请求日期和原始字节数在capture中；完整原响应时间戳保留。采集由调研者完成，本次只做离线裁剪与回放，不冒充新probe。正文与raw不透传描述或任意额外字段。

## 基因序列回放（2026-10-29）

- `sequence-pos.json`：`GET https://wheatomics.sdau.edu.cn/api/sequence/by-gene?gene_id=TraesCS5A02G391700`，原体2380 B、HTTP 200 JSON。只保留gene_id、gene_sequence、protein_sequence；FASTA正文未改，保留上游重复记录用于验证去重。gene两条同名同内容、各735碱基；protein两条同名同内容、各244残基。1611/617是含头行和换行的字段字符数，不是生物序列长度。
- `sequence-neg.json`：同端点`gene_id=TraesCS9Z99G999999`，原体104 B、HTTP 404 JSON，保留detail用于验证精确查无结构。其他404不自动判查无。
- 本次只用调研者交接的保存响应离线裁剪；没有新probe，也不接区间分支。工具输出不透传FASTA自由头、附加序列或未选类型的序列。

## 维护约定

- **上游改字段时**：重新抓一份、按同样规则裁剪、覆盖；**不要手改**导致 fixture 与真实响应不一致。
- **fixture 里不许有** token / cookie / 个人信息。
- fixture 与 `test/` 里的断言是配套的：改 fixture 必须看测试是否还需要改。

## 2026-11-10 补采：G4–G7 四出口

| 文件 | 真实请求 | 原体字节 | 说明 |
|---|---|---:|---|
| `synteny-interval.json` | `GET /api/synteny/search?ID=chr1A%3A8000000-9000000` | 10,397 | `count=40`，五列对应物种原样保留 |
| `synteny-gene-empty.json` | `GET /api/synteny/search?ID=TraesCS1A02G013100` | 110 | 02G 单基因在默认表 `CSsymaptbl` 回 `count=0` |
| `synteny-gene-01g.json` | `GET /api/synteny/search?ID=TraesCS1A01G018500LC` | 315 | 01G 单基因同表可查到 `count=1`（对照 02G） |
| `ppi-poppin.json` | `GET /api/ppi/query?gene_ids=…&table=PPI_poppin` | 24,023 | 87 条边，`rice_pair`/`supporting_edges`/identity 原样保留 |
| `ppi-empty.json` | `GET /api/ppi/query?gene_ids=TraesCS1A02G013100&table=PPI_poppin` | 105 | `interactions=[]`（合法空） |
| `regulatory-gene.json` | `GET /api/regulatory/gene/TraesCS1A02G013100` | 445 | `hit_count=798 / motif_count=355 / min_pvalue=5.02e-10` |
| `go-enrichment.json` | `POST /api/go`（4 个 02G 基因） | 12,590 | `N=73626 / n=3 / gene_count=4 / results=63`，实测 23.5 s |
| `kegg-enrichment.json` | `POST /api/kegg`（同一组基因） | 1,051 | `N=91160 / n=4 / gene_count=4 / results=6`，实测 0.49 s |

全部为 2026-11-10 真实响应；`capture.simulated=false`，`originalBytes` 是上游原体字节（文件本身另含 capture 包装与缩进）。这些件没有留 `rawBody`，因此登记在 `test/fixtures-provenance.test.ts` 的 `UNPROVEN` 清单里。

## 此前的变更封装层补齐的 5 份真采集件（2026-11-10）

都存了 `rawBody` 原体 + `sourceSha256`（大写 SHA-256），`capture.rawBodySource=re-collected`，可离线复算：

| 文件 | 真实请求 | 字节 | 说明 |
|---|---|---:|---|
| `regulatory-hits.json` | `GET /regulatory/gene/TraesCS1A02G013100/hits?page_size=3` | 807 | motif→target 明细：`motif_id/motif_name/motif_source/start0/end0/strand/score/pvalue/matched_sequence`；`total=798`，本件只取首页 3 条 |
| `go-genes.json` | `GET /go/genes?go_id=GO:0010022&genes=<4 个 02G+.1>` | 124 | gene→GO 明细：哪些送检基因命中该 GO 条目（4/4） |
| `kegg-genes.json` | `GET /kegg/genes?pathway=ko04726&genes=<2 个 02G+.1>` | 206 | gene→KEGG 明细：`genes` 命中 1/2，`ko_details` 给 KO 号与描述 |
| `genes-resolve.json` | `GET /genes/resolve?ID=TraesCS5A03G0935400` | 575 | 03G→02G：`gene_primary`(03G)/`gene_secondary`(02G)/`chinese_spring_02g`/坐标(Mb)/表名 |
| `genes-resolve-01g-empty.json` | `GET /genes/resolve?ID=TraesCS1A01G018500LC` | 142 | 01G 在 resolve 里 `count=0`：证明 01G 只能回退 `IWGSCv1_result` 表换 02G |

**上游原文出处**（这 6 条缺口的上游依据，不是本仓推断）：

- `/api/synteny/search` 的 OpenAPI 描述只声明五列对照物种为 ID，response 示例无坐标：`/api/synteny/search?ID=<gene or region>`。
- `/api/expression/query` 的描述写明 `value/std`，没有 missing 标记与单位字段；缺条件点即不在 `points` 里。
- `/api/ppi/query` 描述：`gene_ids` 逗号分隔（上游写 max 200），`PPI_poppin` 用 02G、`PPI_result` 用带 `.1` 的 01G 转录本。
- `/api/regulatory/gene/{gene_id}/hits`：`motif`/`strand`/`max_pvalue`/`page`/`page_size` 分页返回 motif 命中明细。
- `/api/go`（POST，超几何 + BH）与 `/api/go/genes`：前者只回 `N/n/results(k/K)`，后者才是「哪些送检基因命中该条目」。
- `/api/genes/resolve`：按 ID 扫 Genefunc 表，返回 `gene_primary/gene_secondary/chinese_spring_02g`；对 01G 返回 count=0。

## 此前的变更零值诊断的 3 份真采集件（2026-11-11）

都存了 `rawBody` 原体 + `sourceSha256`（大写 SHA-256），`capture.rawBodySource=re-collected`，可离线复算：

| 文件 | 真实请求 | HTTP | 字节 | 说明 |
|---|---|---:|---:|---|
| `go-03g-empty.json` | `POST /api/go`（4 个 03G 基因，`padj_threshold=0.05`） | 200 | 45 | `N=73626 / n=0 / gene_count=4 / results=[]`，1.24 s；复现静默 0，用于 `unsupported_generation` |
| `homologs-01g-empty.json` | `GET /homologs/wheat-rice-arabidopsis?gene_id=TraesCS1A01G018500LC&max_targets=3` | 200 | 143 | `count=0 / hits=[]`；01G 代次支持未声明/未测，用于 `unknown` |
| `regulatory-03g-404.json` | `GET /regulatory/gene/TraesCS1A03G0032400` | 404 | 41 | `{"detail":"Gene or transcript not found"}`；404 是端点错误，不能折成 0 条空结果，用于 `endpoint_error` |

`no_record` 情形复用已有的 `ppi-empty.json`（02G 在 `PPI_poppin` 的合法空结果，105 B，2026-11-10 真采集）。
四类情形各配 1 个测试，见 `test/wheatomics.test.ts` 的 `此前的变更零值诊断` 一节。

## 此前的变更 OrthoFinder 接入的 10 份真采集件（2026-11-16）

全部存 `rawBody` 原体 + `sourceSha256`（大写 SHA-256），`capture.rawBodySource=re-collected`，可离线复算。
树与比对是**非 JSON 文本**，`payload` 就是原文，`contentType` 为 `text/plain; charset=utf-8`。

| 文件 | 真实请求 | HTTP | 字节 | 说明 |
|---|---|---:|---:|---|
| `orthofinder-catalog.json` | `GET /orthofinder/search?action=species_catalog` | 200 | 1,786 | 106 个装配名；归一化与 `catalog_total` 的依据 |
| `orthofinder-search-gene.json` | `GET /orthofinder/search?action=search&q=TraesCS1A02G013100` | 200 | 104,294 | → `OG0022445` / 190 成员 / `sub_counts` / `query_cluster=1` / `tree_label_map` |
| `orthofinder-members-a.json` | `GET /orthofinder/search?action=members&og=OG0022445&sub=A` | 200 | 3,207 | A 亚基因组 89 个成员 |
| `orthofinder-members-b.json` | 同上 `sub=B` | 200 | 1,364 | B 亚基因组 29 个成员 |
| `orthofinder-members-d.json` | 同上 `sub=D` | 200 | 960 | D 亚基因组 18 个成员 |
| `orthofinder-members-other.json` | 同上 `sub=Other` | 200 | 2,243 | Other 54 个成员（**上游不带 sub 时只回这一份**） |
| `orthofinder-tree-og0022445.json` | `GET /orthofinder/download?og=OG0022445&type=tree` | 200 | 5,106 | Newick，190 个叶节点 |
| `orthofinder-alignment-og0022445.json` | `GET /orthofinder/download?og=OG0022445&type=alignment` | 200 | 65,752 | 蛋白 MSA FASTA，190 条序列 |
| `orthofinder-error-gene.json` | `GET /orthofinder/search?action=search&q=不存在的基因` | 200 | 37 | `{"error":"Orthogroup was not found."}`：200 也可能是错误，不能当空数据 |
| `orthofinder-error-og.json` | `GET /orthofinder/search?action=members&og=OG9999999&sub=A` | 200 | 32 | `{"error":"Orthogroup not found"}`：OG 分支错误 |

对应测试见 `test/wheatomics-orthofinder.test.ts`；OG0000001（62,867 成员）的「大组拒绝」分支不落 31.8 MB fixture，
测试用同一 OG0022445 的 190 成员加 `max_genes=100` 触发，联网验收再对真实 OG0000001 跑一次。
