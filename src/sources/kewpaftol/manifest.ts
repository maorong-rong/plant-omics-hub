import type { SourceManifest } from '../../core/types.js';

/**
 * Kew Tree of Life（PAFTOL，Royal Botanic Gardens, Kew）—— 第 14 源。
 *
 * 定级 T2：没有 JSON API，也没有 OpenAPI/Swagger；入口是 SFTP 站点的 HTTPS 镜像
 * （`https://sftp.kew.org/pub/treeoflife/`）——Apache 目录索引 + 静态 Newick 文本。
 * 路径稳定的参数化 URL（`current_release/tree/species/<file>`、`current_release/tree/gene/<gene_id>.tree`）
 * 与 README.txt 的文件命名约定，够得上 T2；够不上 T1（没有文档化 JSON 接口）。
 *
 * 2026-11-22 本机匿名 GET 实测（证据见 fixtures/README.md 与 runs/kewpaftol/）：
 *   - `current_release/tree/species/` 200 / 1,330 B（7 个条目）
 *   - `current_release/tree/gene/` 200 / 31,244 B（353 个 `<gene_id>.tree`）
 *   - `treeoflife.4.0.tree` 200 / 1,206,500 B / 2.39 s（此前的变更的「90 s 截断」本次未复现）
 *   - `gene/4471.tree` 200 / 1,281,711 B / 2.85 s
 *   - `kew_tree_of_life_release_notes_4.0.txt` 200 / 10,415 B（Licensing 段 = CC BY 4.0）
 *
 * 只把**实测在物种树里出现**的六种作物列进 species：release 4.0 覆盖 20,375 species，
 * 但本仓的物种中文名/覆盖门只核了这六个；不按目录规模声称覆盖全部被子植物。
 */
export const manifest: SourceManifest = {
  id: 'kewpaftol',
  displayName: '邱园生命之树（Kew Tree of Life / PAFTOL）',
  services: ['taxonomy', 'homology'],
  homepage: 'https://treeoflife.kew.org/',
  apiBase: 'https://sftp.kew.org/pub/treeoflife',
  tier: 'T2',
  docs: 'https://sftp.kew.org/pub/treeoflife/README.txt',
  auth: 'none',
  species: [
    'Triticum aestivum',
    'Oryza sativa',
    'Zea mays',
    'Arabidopsis thaliana',
    'Saccharum spontaneum',
    'Aegilops tauschii',
  ],
  network: 'direct',
  probe: {
    path: '/current_release/tree/species/treeoflife.4.0.order.tree',
    expectStatus: 200,
    expect: 'any',
  },
  lastProbe: {
    date: '2026-11-22',
    ok: true,
    status: 200,
    ms: 879,
    note: 'order 树 200 / 1,040 B / 879 ms（第 1 次尝试）；同一时段实测 species 目录 200 / 1,330 B、'
      + 'gene 目录 200 / 31,244 B、family 树 200 / 11,991 B、species 树 200 / 1,206,500 B / 2.39 s、'
      + 'gene 4471 树 200 / 1,281,711 B / 2.85 s、release notes 200 / 10,415 B。',
  },
  versionNote:
    'release 4.0：`current_release/` 下的 release notes 文件名为 '
    + '`kew_tree_of_life_release_notes_4.0.txt`，标题写 “Release 4.0”；物种树文件名含 `4.0`'
    + '（`treeoflife.4.0.tree`、`treeoflife.4.0.family.tree`、`treeoflife.4.0.order.tree`）。'
    + 'release notes 没有给出发布日期；目录里的 Last modified（2026-04-16/17）是文件时间，不是上游声明的发布日期。'
    + '`current_release` 是指向上游当前版本的目录（含 current 符号链接文件），换版后同名 4.0 文件内容可能变化。',
  caveats: [
    '只覆盖 `current_release/` 里的树文件；`current_release` 是上游当前版本指针，换版后同名文件内容会变，'
      + '必须看落盘 manifest 的 `body_sha256` 与 `retrieved_at`，不能拿旧缓存当当前版本',
    '物种树 1.2 MB、基因树每基因 1.1–1.4 MB；工具只把正文落盘并给摘要，不把 Newick 塞进上下文；'
      + '单棵树正文上限 8 MB，超了拒收而不是截断后当完整树',
    'tip 标签体系是 `<Order>_<Family>_<Genus>_<Species>_<Sequence_ID>`（基因树与物种树同构）；'
      + 'Sequence_ID 可能是 SRA/ENA run、基因组 accession（如 `GCF_018294505.1`）或多次 run 的下划线拼接，'
      + '**不是 taxon ID**，也不是任何物种的基因模型 ID',
    '基因 ID（如 `4471`）是 **Angiosperms353 的泛物种基因概念**；`gene_manifest.txt` 的 '
      + '`Exemplar_gene`/`Record_ID` 是 exemplar（多数为拟南芥 UniProt 记录），不能当作物种的基因模型 ID，'
      + '也不能按 ID 外观换成 TAIR/OS/GRM 等物种基因编号',
    '物种级计数以本仓解析结果为准，且与 release notes 口径不同：release notes 写 64 orders / 417 families / '
      + '12,239 genera / 20,375 species；release 4.0 物种树实测解析出 69 个 order tip、424 个 family tip、'
      + '20,383 个 genus_species 组合（含裸子植物与杂交/种下名写法）。两套口径不做换算',
    '`treeoflife.4.0.tree` 的节点标签是支持值；完整 q1/q2/q3/f1/f2/f3/pp1/pp2/pp3/QC/EN 只在 '
      + '`treeoflife.all_support_values.4.0.tree`。支持值不是置信区间，也不是分歧时间；'
      + '且**量纲不同**：2026-11-22 实测物种树节点标签在 0–1（ASTRAL 后验/quartet 一类），'
      + '基因树 4471 在 0–100（bootstrap 一类），不能跨树直接比阈值',
    '**无分歧时间/校准**：release 4.0 的树只有拓扑与支持度，不能据此给 Mya；'
      + '**无序列读取**（fasta/ 目录未接工具）；**无子树裁剪/Newick 导出**；**无物种树可视化**',
    '许可：Kew Tree of Life data 为 **CC BY 4.0**（release notes 的 `Licensing` 段原文）；'
      + '署名要求见同文件 `Citing us` 段：Baker et al. 2022, Systematic Biology 71: 301–319, '
      + 'https://doi.org/10.1093/sysbio/syab035，并引用对应 data release 编号。'
      + 'Kew 主站 Terms 页 2026-11-22 两次 Cloudflare 403 未读到；数据集之外的条款不推断',
    '目录索引的 Size 列是 Apache 列表值（1K 取整），不是 `Content-Length`；'
      + '字节数一律以实际 GET 后落盘的 `body_bytes` 为准',
    '只实测六种作物出现在 release 4.0 物种树里（小麦/水稻/玉米/拟南芥/甘蔗/节节麦）；'
      + '不按 release notes 的 20,375 species 声称覆盖全部被子植物，草莓（Fragaria）实测不在该树里',
  ],
};
