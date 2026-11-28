import type { SourceManifest } from '../../core/types.js';

/**
 * Phytozome（JGI 植物基因组与基因结构库）—— 第 23 源。
 *
 * 定级 T2：**数据端点不是公开文档化 API**，而是 JGI Data Portal 自己的
 * `/phytozome_file_list/`（`https://data.jgi.doe.gov/refine-download/phytozome` 页面调用它）。
 * 2026-11-23 本机匿名 GET 实测返回 `application/json`，包含 genome 元数据与
 * GFF3/FASTA 等文件清单（含 file id、大小、md5、状态、数据使用状态）。
 *
 * **为什么没有走 BioMart/PhytoMine**：2026-11-23 实测 `phytozome-next.jgi.doe.gov` 与
 * `phytozome.jgi.doe.gov` 的 `/biomart/martservice`、`/phytomine/service/query/results`
 * 全部返回同一张 89,418 B 的维护公告页（HTTP 200，正文不是 BioMart registry XML）：
 * “Since 7:45 AM Pacific on Monday, November 9, 2026, Phytozome’s services have been impacted
 * by unexpected maintenance … We do not yet have an estimate for when services will be back online.”
 * 这不是“端点不存在”，是站点停服；停服期仍可用 JGI Data Portal 的文件目录。
 *
 * 覆盖口径：2026-11-23 未筛选目录响应写 `total=632` 个 genome / `file_total=15,512`
 * （该响应会带每个 genome 的全部文件，体积很大；本仓工具只按 genome 取）。本 manifest 的
 * species 只列**逐个用目录检索核过**的 8 个物种，不按 632 声称覆盖全部植物。
 *
 * 许可：JGI Data Policy（https://jgi.doe.gov/data-policy-support/data-policy，2026-11-23
 * 200 / 111,059 B）。原文：“At the end of the embargo period data will be made publicly
 * available on relevant JGI portals (i.e. JGI Genome/Data Portal, MycoCosm, PhycoCosm,
 * Phytozome, or IMG) … and are unrestricted for use.”；Use-Restriction 期内“wish to
 * redistribute data in any way are required to contact the proposal PI”。本仓只返回目录元数据
 * 与下载路径，不转售、不重新打包上游数据；工具正文会回显每条记录的
 * `data_utilization_status`（本次实测 Phytozome genome/file 均为 `Unrestricted`）。
 */
export const manifest: SourceManifest = {
  id: 'phytozome',
  displayName: '植物基因组与基因结构库（Phytozome）',
  services: ['genome'],
  homepage: 'https://phytozome.jgi.doe.gov/',
  apiBase: 'https://files.jgi.doe.gov',
  tier: 'T2',
  docs: 'https://data.jgi.doe.gov/refine-download/phytozome',
  auth: 'none',
  species: [
    'Arabidopsis thaliana',
    'Oryza sativa',
    'Zea mays',
    'Triticum aestivum',
    'Sorghum bicolor',
    'Glycine max',
    'Populus trichocarpa',
    'Solanum lycopersicum',
  ],
  network: 'direct',
  probe: {
    // 检索一个已核过的物种：同时覆盖 JSON、genome 信封与文件清单，不只看 200。
    path: '/phytozome_file_list/?api_version=2&d=asc&q=Triticum%20aestivum&x=1',
    expectStatus: 200,
    expect: 'json',
  },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    ms: 11251,
    note: '`node scripts/probe.mjs --source phytozome` 200 / application/json / 32,926 B / 11,251 ms'
      + '（第 1 次尝试，业务信封与源级断言通过）；fixture 抓取同端点 32,927 B / 1,846 ms。'
      + 'total=3 个 genome、file_total=75，'
      + '首条 Triticum aestivum cv. Thatcher V1（genome_id 991）、Unrestricted。'
      + '同批 `genome_id=323&x=1` 200 / 68,301 B / 877 ms（Oryza sativa v7.0，24 文件）；'
      + '`genome_id=999999&x=1` 200 / 2,848 B（total=0）。'
      + '同一时刻 BioMart/PhytoMine 全部返回 89,418 B 维护页（见 manifest 注释）。',
  },
  versionNote:
    '目录是实时文件索引，**没有全局 release 号**；每个 genome 的注释版本在 `name` 与 '
    + '`metadata.phytozome.annotation_version`（如 `Oryza sativa v7.0`），'
    + '`metadata.phytozome.phytozome_release_id` 是 JGI 内部代次（如 `["7"]`），'
    + '不能当公开版本号。实测（2026-11-23）：Oryza sativa v7.0 = genome_id 323；'
    + 'Triticum aestivum cv. Thatcher V1 = 991；Arabidopsis thaliana Araport11 = 447；'
    + 'Zea mays 6a = 284；Sorghum bicolor v5.1 = 730；Glycine max v1.1 = 189；'
    + 'Populus trichocarpa v4.1 = 533；Solanum lycopersicum ITAG3.2 = 514。'
    + '同物种可能有多个组装/注释（如 Populus 还有 v1.1 = 50），工具按 genome_id 区分，不合并。',
  caveats: [
    '**Phytozome 自有查询端点（BioMart / PhytoMine）2026-11-23 停服**：'
      + '`/biomart/martservice?type=registry` 与 `/phytomine/service/query/results` 均 200 但正文是 '
      + '89,418 B 维护公告（2026-11-09 起，无恢复时间表）。本仓不据此写“无此端点”，而是走 '
      + 'JGI Data Portal 的文件目录；停服恢复后 BioMart/PhytoMine 可能提供更细的查询能力，'
      + '本仓当前**不做基因级查询、不做序列/区间检索、不解析 GFF3**，只给目录与下载路径',
    '**这是文件目录，不是基因记录**：工具返回 genome / 文件元数据（GFF3、CDS、蛋白、基因组 FASTA）'
      + '与下载路径；要取基因结构，请下载 GFF3 后自行解析。0 条目录命中不等于该物种在 Phytozome 不存在'
      + '（可能是关键词写法、组装未收录或索引变化）',
    '**`genome_id` 是 JGI `phytozome_genome_id`**（如 323），不是 NCBI taxid、不是 Ensembl 物种名；'
      + '同一物种有多个组装时会有多个 genome_id，必须按 ID 操作，不能按物种名合并',
    '**`q` 是文件目录的文本检索**，匹配文件名/元数据，不是精确物种名匹配；一次可能带出同物种多个组装。'
      + '上游 `total` 是命中的 genome 数，不是文件数',
    '**文件状态不是“有/无”**：`RESTORED` 可直接下载；`BACKUP_COMPLETE` 等状态在上游离线/备份介质，'
      + '需要先向上游申请恢复。非 RESTORED 不能写成“文件不存在”',
    '**数据使用状态必须回显**：只有 `data_utilization_status=Unrestricted` 才可按 JGI Data Policy '
      + '自由使用/再分发；`Use-Restriction` 期内的数据， 发表或再分发前必须联系 proposal PI 取得许可。'
      + '本仓只返回元数据与下载路径，不转售、不重新打包',
    '许可：**JGI Data Policy**（https://jgi.doe.gov/data-policy-support/data-policy）。'
      + '原文“At the end of the embargo period data will be made publicly available on relevant JGI portals '
      + '(i.e. JGI Genome/Data Portal, MycoCosm, PhycoCosm, Phytozome, or IMG) … and are unrestricted for use.”；'
      + 'Use-Restriction 定义要求再分发前取得 PI 许可。引用 Phytozome 时按站点给出的 Goodstein et al. 2012 '
      + 'Nucleic Acids Res 40(D1):D1178–D1186',
    '上游目录响应会带每个 genome 的**全部文件**（实测单 genome 473 个文件 / 586 KB JSON），'
      + '本仓只按 genome 取一次并在本地裁剪输出，不整包下载数据文件；大 genome 的元数据请求也更慢。'
      + '真要下载 GFF3/FASTA 时走 `plantomics-download`，缓存到 `~/.cache/plantomics/downloads/phytozome/<日期>/`，'
      + '工具只回清单与链接、不落数据文件',
    '目录接口没有公开文档（JGI Data Portal 页面自用），属 T2：接口或字段可能随站点改版变化；'
      + '本仓以 fixture 回放锁字段，不把目录规模（632 genome / 15,512 文件）当作“已全部核过”',
  ],
};
