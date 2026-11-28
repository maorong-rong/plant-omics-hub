import type { SourceManifest } from '../../core/types.js';

/**
 * NCBI BLAST（序列相似性比对）—— 第 24 源（rebase 到 main 后，Phytozome 是第 23 源）。
 *
 * 实测环境：本机 Linux 直连、无代理、无 token，2026-11-24 01:04–01:13 UTC（09:04–09:13 Asia/Shanghai）。
 * 证据（HTTP 码 / 字节数 / 原文关键句 / 耗时）见 `fixtures/README.md` 与本单此前的变更评论。
 *
 * 可达性：
 *   - `GET https://blast.ncbi.nlm.nih.gov/Blast.cgi?CMD=Get&FORMAT_OBJECT=SearchInfo&RID=NCBIBLASTPROBE`
 *     → 200 / 24,995 B；正文 `Status=UNKNOWN` + `Error: Results for RID NCBIBLASTPROBE not found`。
 *     这是**端点活着**的证据，也说明结果页是 HTML，不是 JSON。
 *   - 真实比对（不是只打首页）：
 *     提交 blastn `core_nt` + `ENTREZ_QUERY=txid3702[ORGN]`，300 bp 拟南芥 ACT2 CDS →
 *     200 / 43,358 B / 1.76 s，`RID = G9SNMXRK016`，`RTOE = 30`；
 *     第 66 s 查 SearchInfo → 200 / 24,952 B，`Status=READY`、`ThereAreHits=yes`；
 *     取 Text 结果 → 200 / 16,057 B / 2.04 s，前 10 条全部是拟南芥 ACT2（`NM_001338359.1`
 *     等，542 bits / E=7e-153 / 100%），证明 `ENTREZ_QUERY` 植物过滤确实生效。
 *   - 蛋白链路另提交 blastp `swissprot` + `ENTREZ_QUERY=txid3702[ORGN]`，100 aa ACT2 →
 *     200 / 43,341 B / 1.52 s，`RID = G9SZY7M9016`，`RTOE = 46`；第 74 s SearchInfo
 *     `Status=WAITING`（蛋白库排队比核苷酸库慢；限流与耗时是真实约束，本仓不做自动轮询）。
 *
 * 限流（NCBI BLAST Developer information 原文，2026-11-24 实测 200 / 31,377 B）：
 *   - 「Do not contact the server more often than once every 10 seconds.」
 *   - 「Do not poll for any single RID more often than once a minute.」
 *   - 「We will move searches of users who submit more than 100 searches in a 24 hour period
 *      to a slower queue, or, in extreme cases, will block the requests.」
 *   - 「If your queries are short (less than a few hundred bases) we suggest you merge them
 *      into one search of up to 1,000 bases」
 *   - 「not intended for projects that involve a large number of BLAST searches」——大批量必须用
 *     本地 BLAST+ / Elastic BLAST，不是本工具的批量出口。
 *
 * 许可（B 档，2026-11-24 实测 `GET https://www.ncbi.nlm.nih.gov/home/about/policies/` → 200 / 38,974 B）：
 *   - 原文：「Information that is created by or for the US government on this site is within the
 *     public domain. Public domain information on the National Library of Medicine (NLM) Web pages
 *     may be freely distributed and copied. However, it is requested that in any subsequent use of
 *     this work, NLM be given appropriate acknowledgment.」
 *   - 同一页紧接的限制：「This site contains resources which incorporate material contributed or
 *     licensed by individuals, companies, or organizations that may be protected by U.S. and foreign
 *     copyright laws.」——BLAST 库里的序列来自 GenBank/RefSeq/PDB 等贡献数据，**不是整库公共领域**；
 *     本仓不声称拿到整库再分发许可，也不下载/缓存整库或受限全文。
 *   - 结论：本工具只提交单条查询、返回比对摘要（accession / 描述 / bitscore / E 值 / 一致性），
 *     不落盘受试序列、不做批量、不把「NCBI 网页公共领域」外推成「整库可再分发」。
 *
 * 「含植物」怎么成立（硬指标）：
 *   - BLAST 是计算服务，本身不含物种；「含植物」由**数据库选择 + 过滤条件**共同成立：
 *     默认 `core_nt`（NCBI 核苷酸核心库，实测 133,279,179 sequences / 1,097,069,599,176 letters）
 *     与 `nr` / `refseq_protein` / `swissprot` 等蛋白库都收有植物序列；
 *   - 工具默认 `taxid=33090`（Viridiplantae，绿色植物）→ `ENTREZ_QUERY=txid33090[ORGN]`，
 *     即**默认只搜植物**；`taxid=0` 才取消过滤。上方拟南芥实测就是这条过滤生效的证据。
 *   - 不声明 `species` 清单：BLAST 能搜的物种取决于所选库与库内实际收录，
 *     本仓没有逐物种实测覆盖率，不按库规模声称「覆盖全部植物」。
 */
export const manifest: SourceManifest = {
  id: 'ncbiblast',
  displayName: '序列相似性比对（NCBI BLAST）',
  // `/catalog` 的封闭服务词表没有「序列比对 / 相似性」key。按 AlphaFold（结构 → sequence）、
  // Europe PMC（文献 → gene）的先例不新增 key：本源归到 homology，但工具正文明确写
  // 「相似性命中 ≠ 直系同源判定」，不冒充 OrthoDB 那种 curated OG。
  services: ['homology'],
  homepage: 'https://blast.ncbi.nlm.nih.gov/',
  apiBase: 'https://blast.ncbi.nlm.nih.gov/Blast.cgi',
  // 有官方文档的 URL API（Common URL API：CMD=Put/Get、RID 轮询），但响应是 HTML/Text 而非 JSON；
  // 因此 probe 显式写 `expect: 'any'`，不让默认的 T1→json 规则把 HTML 误判成失败。
  tier: 'T1',
  docs: 'https://blast.ncbi.nlm.nih.gov/doc/blast-help/urlapi.html',
  // 查询用匿名访问即可；NCBI 仅要求带上 tool/email 便于联系（见 caveats）。
  auth: 'none',
  // 不声明物种覆盖：见上方「含植物」说明，不按库规模或单次命中声称覆盖清单。
  species: [],
  network: 'direct',
  probe: {
    // 只做「端点活着」的探活：SearchInfo 对一个不存在的 RID 返回 200 + Status=UNKNOWN。
    // **不**在 probe 里提交真实 BLAST——那会消耗 NCBI 的搜索配额，且 probe 会被定时跑。
    path: '?CMD=Get&FORMAT_OBJECT=SearchInfo&RID=NCBIBLASTPROBE&tool=plantomics&email=299401268%2Bmaorong-rong%40users.noreply.github.com',
    expectStatus: 200,
    expect: 'any',
  },
  lastProbe: {
    date: '2026-11-24',
    ok: true,
    status: 200,
    note: '`CMD=Get&FORMAT_OBJECT=SearchInfo&RID=NCBIBLASTPROBE` 实测 200 / 24,995 B，'
      + '正文 Status=UNKNOWN + `Error: Results for RID NCBIBLASTPROBE not found`（未提交搜索、未消耗配额）。'
      + '同批真实比对：blastn core_nt 提交 200 / 43,358 B / 1.76 s（RTOE=30），66 s 后 READY，Text 结果 200 / 16,057 B。',
  },
  versionNote:
    'BLAST 程序版本随结果报告首行返回（实测 `BLASTN 2.17.0+`，2026-11-24）；数据库规模随结果头返回'
    + '（`core_nt` 实测 133,279,179 sequences / 1,097,069,599,176 letters，2026-11-24）。'
    + 'NCBI 不在响应里给数据库发布日期或快照号；本仓**不按 RID、文件名或访问时间推断数据版本**。',
  caveats: [
    '**默认只搜植物**：`taxid` 默认 33090（Viridiplantae），即 `ENTREZ_QUERY=txid33090[ORGN]`；'
      + '`taxid=0` 取消过滤。植物覆盖取决于所选库的实际收录，不按 `core_nt` 规模声称覆盖全部植物。',
    '**相似性 ≠ 同源判定**：BLAST 命中是统计显著的序列相似，不是直系/旁系同源结论，也不是 OrthoDB 的 curated OG；'
      + 'E 值、一致性、bitscore 原样来自上游，不做取舍或改名。',
    '**异步 + 严格限流**：提交后要等 RTOE；NCBI 原文要求「Do not poll for any single RID more often than once a minute」'
      + '「Do not contact the server more often than once every 10 seconds」。工具**不自动轮询**，一次调用只发一个请求；'
      + '调用方必须自己隔 ≥60 s 再查同一 RID。',
    '**100 次/24 小时会进慢队列或被封**（NCBI 原文）；大批量搜库请用本地 BLAST+ / Elastic BLAST，'
      + '本工具不提供批量提交，也不下载数据库。',
    '**结果只保留有限时间**：RID 过期后上游返回 `Status=UNKNOWN` + `Error: Results for RID … not found`；'
      + '这表示「结果不可取」，不是「没有命中」，工具按 AMBIGUOUS_NO_DATA 呈现。',
    '**`ENTREZ_QUERY` 不在 URL API 参数表里**：官方 Common URL API 文档未列该参数，但实测 Put 接受它，'
      + '响应回显「Note: Your search is limited to records matching this Entrez query」；本仓只按实测到的行为使用它。',
    '**不取受试序列、不落盘整库**：结果只回比对摘要（accession / 描述 / bitscore / E 值 / 一致性），'
      + '不下载数据库、不缓存受限全文；NCBI 网页的「public domain」不覆盖库内第三方贡献数据的逐条许可。',
  ],
};
