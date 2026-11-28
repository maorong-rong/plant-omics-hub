# NCBI BLAST fixtures

采集日期：**2026-11-24**（UTC 01:04–01:18；Asia/Shanghai 09:04–09:18）。
采集方式：本机 `curl` 匿名直连 `https://blast.ncbi.nlm.nih.gov/Blast.cgi`，无 token / cookie / 个人信息；
每个请求都带 `tool=plantomics` 与 `email=299401268+maorong-rong@users.noreply.github.com`
（NCBI 对自动化访问的要求，见下方「限流原文」）。

共 **6 份**，全部是**真实响应原文**：`rawBody` 就是上游正文（HTML/Text），
`payload` 与之逐字相等（不是重排版），`sourceSha256` 对 `rawBody` 的 UTF-8 字节计算。
因为 BLAST 的 URL API **不是 JSON**，所以本目录的 fixture 虽然以 `.json` 存放外层信封，
`capture.contentType` 如实写 `text/html`，`test/fixtures-provenance.test.ts` 按「非 JSON 原体」档校验。

## 真实比对：一次完整的提交 → 轮询 → 取结果

| 时间（UTC） | 动作 | HTTP | 字节 | 耗时 | 关键结果 |
|---|---|---:|---:|---:|---|
| 01:04:52 | `CMD=Put`，blastn / `core_nt` / 300 bp 拟南芥 ACT2 CDS / `ENTREZ_QUERY=txid3702[ORGN]` | 200 | 43,358 | 1.76 s | `RID = G9SNMXRK016`、`RTOE = 30` |
| 01:05:58 | `CMD=Get&FORMAT_OBJECT=SearchInfo&RID=G9SNMXRK016`（提交后第 66 s） | 200 | 24,952 | — | `Status=READY`、`ThereAreHits=yes` |
| 01:08:21 | `CMD=Get&RID=G9SNMXRK016&FORMAT_TYPE=Text&DESCRIPTIONS=10&ALIGNMENTS=10` | 200 | 16,057 | 2.04 s | 10 条命中全部为拟南芥 ACT2（`NM_001338359.1` 等，542 bits / E=7e-153 / 100%） |
| 01:17:38 | 同上但 `ALIGNMENTS=1`（本仓工具实际请求形状） | 200 | 3,895 | — | 同 10 条描述；用于 `results-blastn-ready.json` |

**「含植物」怎么成立（硬指标）**：这次不是打首页，而是真的跑到植物命中——
`ENTREZ_QUERY=txid3702[ORGN]` 生效后，前 10 条全部是 *Arabidopsis thaliana* ACT2，
没有跨物种命中；提交回执里也回显
`Note: Your search is limited to records matching this Entrez query`。
数据库头写明 `Core nucleotide BLAST database`、`133,279,179 sequences; 1,097,069,599,176 total letters`。
蛋白链路另提交了 blastp / `swissprot` / 100 aa ACT2 / `ENTREZ_QUERY=txid3702[ORGN]`：
01:10:21 提交 200 / 43,341 B / 1.52 s，`RID = G9SZY7M9016`、`RTOE = 46`；
01:11:35（第 74 s）SearchInfo 仍是 `Status=WAITING`；01:13:14 与 01:17:25 取 Text 结果仍返回
HTML 结果页 + `Status=WAITING`。**没有把它写成「无命中」**，也没有继续密集轮询——这正是
`status-waiting` / `results-waiting` 两份 fixture 要钉住的行为。

## 文件

| 文件 | 真实请求 | HTTP | 字节 | 用途 |
|---|---|---:|---:|---|
| `submit-blastn-corent.json` | `CMD=Put&PROGRAM=blastn&DATABASE=core_nt&QUERY=…&ENTREZ_QUERY=txid3702[ORGN]&HITLIST_SIZE=10&FORMAT_TYPE=Text&EXPECT=10` | 200 | 43,358 | 提交回执：`RID = …` / `RTOE = 30` |
| `status-ready.json` | `CMD=Get&FORMAT_OBJECT=SearchInfo&RID=G9SNMXRK016` | 200 | 24,952 | `Status=READY` + `ThereAreHits=yes` |
| `status-waiting.json` | `CMD=Get&FORMAT_OBJECT=SearchInfo&RID=G9SZY7M9016` | 200 | 24,961 | `Status=WAITING`；本次响应**没有** RTOE 字段，解析必须允许缺失 |
| `status-unknown.json` | `CMD=Get&FORMAT_OBJECT=SearchInfo&RID=NCBIBLASTPROBE` | 200 | 24,995 | `Status=UNKNOWN` + `Error: Results for RID NCBIBLASTPROBE not found`；也是 `manifest.probe` 的实测响应 |
| `results-blastn-ready.json` | `CMD=Get&RID=G9SNMXRK016&FORMAT_TYPE=Text&DESCRIPTIONS=10&ALIGNMENTS=1` | 200 | 3,895 | READY 的 Text 报告（命中表 + 程序/数据库版本） |
| `results-waiting.json` | `CMD=Get&RID=G9SZY7M9016&FORMAT_TYPE=Text&DESCRIPTIONS=10&ALIGNMENTS=1` | 200 | 25,112 | **WAITING 时 `FORMAT_TYPE=Text` 也返回 HTML 结果页（200）**；用于钉「未完成 ≠ 0 命中」 |

注意：`status-*.json` 与 `results-waiting.json` 是完整结果页 HTML（约 24–25 KB），
`submit-*.json` 是提交回执 HTML（约 43 KB）；它们都含 NCBI 页面框架，不是我们裁剪过的片段。
`results-blastn-ready.json` 是紧凑的 Text 报告，适合直接回放命中表解析。

## URL API 与轮询

官方文档 `https://blast.ncbi.nlm.nih.gov/doc/blast-help/urlapi.html`（2026-11-24 实测 200 / 46,379 B）：
`CMD=Put` 提交（`QUERY` / `DATABASE` / `PROGRAM` 必填），`CMD=Get` + `RID` 取状态/结果；
`FORMAT_TYPE=Text` 取文本报告。文档参数表**没有** `ENTREZ_QUERY`，但实测 Put 接受并在回执里回显；
本仓按实测行为使用，不把「文档没列」写成「不存在」。

## 限流原文（`https://blast.ncbi.nlm.nih.gov/doc/blast-help/developerinfo.html`，200 / 31,377 B）

- 「Do not contact the server more often than once every 10 seconds.」
- 「Do not poll for any single RID more often than once a minute.」
- 「We will move searches of users who submit more than 100 searches in a 24 hour period to a
  slower queue, or, in extreme cases, will block the requests.」
- 「If your queries are short (less than a few hundred bases) we suggest you merge them into one
  search of up to 1,000 bases」
- 「not intended for projects that involve a large number of BLAST searches」→ 批量必须用
  Stand-alone BLAST+ / Elastic BLAST，不是本工具。

本仓据此把工具拆成 submit / status / results 三步：**一次调用只发一个请求、不自动重试、不 sleep 轮询**，
并把「同一 RID ≥60 s」写进工具正文。本次实测的所有请求间隔都 ≥10 s，同一 RID 的轮询间隔都 ≥60 s。

## 许可（B 档）

`https://www.ncbi.nlm.nih.gov/home/about/policies/` 2026-11-24 实测 200 / 38,974 B：

- 「Information that is created by or for the US government on this site is within the public domain.
  Public domain information on the National Library of Medicine (NLM) Web pages may be freely
  distributed and copied. However, it is requested that in any subsequent use of this work, NLM be
  given appropriate acknowledgment.」
- 同页紧接：「This site contains resources which incorporate material contributed or licensed by
  individuals, companies, or organizations that may be protected by U.S. and foreign copyright laws.」

⇒ BLAST 库内的序列来自 GenBank / RefSeq / PDB 等贡献数据，**不是整库公共领域**；
本仓只提交单条查询、返回比对摘要（accession / 描述 / bitscore / E 值 / 一致性），
不下载数据库、不落盘受试序列、不缓存受限全文，也不声称拿到整库再分发许可。
