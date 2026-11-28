import type { SourceManifest } from '../../core/types.js';

/**
 * AlphaFold DB（Google DeepMind + EMBL-EBI）—— 按 UniProt accession 取**预测**蛋白结构。
 *
 * 实测（2026-11-23，本机匿名直连；证据见 fixtures/README.md 与 runs/alphafold/）：
 *   - GET /api/prediction/P17839                 200 / 1,972 B（拟南芥 AGAMOUS，252 aa，v6）
 *   - GET /api/prediction/P46290                 200 / 1,717 B（烟草 RPL31，120 aa，v6）
 *   - GET /api/prediction/P0ZZZ9                 404 / 2 B（正文 `[]`；合法格式但无预测）
 *   - GET /api/prediction/NOTANACC               400 / 101 B（非法格式）
 *   - GET /files/AF-P17839-F1-confidence_v6.json 200 / 3,452 B（逐残基 pLDDT：residueNumber + confidenceScore）
 *   - GET /files/AF-P17839-F1-model_v6.pdb       200 / 168,884 B；.cif 200 / 242,645 B
 *   - 文件主机**没有 UA 会 403**；本仓 HTTP 层固定带 UA，HEAD/GET 均 200。HEAD 不带
 *     `content-length`；`x-goog-stored-content-length` 是 **gzip 压缩后**的对象长度
 *     （P17839 PDB 38,209 B / mmCIF 53,634 B），GET 由服务端解压后落盘 168,884 / 242,645 B。
 *   - API 文档：GET /api/openapi.json 200 / 39,586 B（OpenAPI 3.0，5 条路径）。
 *
 * 许可（2026-11-23 读到的原文，见 docs/源登记表.md 与 PR 描述）：
 *   GET https://alphafold.ebi.ac.uk/about 200 / 97,478 B：
 *   「Data is available for academic and commercial use, under a CC-BY-4.0 licence.」
 *   同页要求署名 EMBL-EBI / 引用 AlphaFold DB 论文；本站另受 EMBL-EBI Terms of Use 约束。
 *   ⇒ 可再分发（CC BY 4.0），但必须署名 + 保留许可与版本注记。
 */
export const manifest: SourceManifest = {
  id: 'alphafold',
  displayName: '蛋白结构预测库（AlphaFold DB）',
  homepage: 'https://alphafold.ebi.ac.uk/',
  apiBase: 'https://alphafold.ebi.ac.uk/api',
  /**
   * `/catalog` 的「研究服务」是封闭词表，没有「蛋白结构」这一项。
   *
   * 按 Plant Reactome 的先例**不新增 key**（避免改契约）：本源按 UniProt 蛋白条目提供
   * 结构元数据/pLDDT/结构文件，归到已有的 `sequence` 服务；工具本身**不返回序列**，
   * 这一点在工具描述与 caveats 里写明，不把「结构」冒充成「序列」能力。
   */
  services: ['sequence'],
  tier: 'T1',
  docs: 'https://alphafold.ebi.ac.uk/api/openapi.json',
  auth: 'none',
  // 只列已实测有预测的物种（P17839 拟南芥 / Q10MG9 水稻 / P12299 小麦 / Q41899 玉米）。
  // 上游是 UniProt 参考蛋白质组 + Swiss-Prot 的预测，目录远大于这四个；不按目录规模声称覆盖。
  species: ['Arabidopsis thaliana', 'Oryza sativa', 'Triticum aestivum', 'Zea mays'],
  network: 'direct',
  probe: { path: '/prediction/P17839', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-23',
    ok: true,
    status: 200,
    note: '/api/prediction/P17839 实测 200 / 1,972 B（拟南芥 AGAMOUS，v6，252 aa）；'
      + 'P46290 200 / 1,717 B；P0ZZZ9 404 / 2 B；NOTANACC 400 / 101 B；'
      + 'confidence JSON 200 / 3,452 B；PDB 200 / 168,884 B、mmCIF 200 / 242,645 B。'
      + '仅证明这些端点本次可达。',
  },
  versionNote: '模型版本由 API 的 `latestVersion` 自报（2026-11-23 实测 v6，allVersions [1..6]）；'
    + '数据库没有可读的全局 release 号，不把模型版本当数据库版本。模型创建日期另见 `modelCreatedDate`。',
  caveats: [
    '**预测结构 ≠ 实验结构**：AlphaFold DB 是计算预测，不是 PDB 实验解析；'
      + '没有 PDB ID、分辨率、实验方法，不能写成「已解析/实测结构」。',
    '**pLDDT 是置信度，不是结构正确性**：分层按 Jumper et al. 2021（Nature 596:583–589）的常用口径'
      + '（>90 很高 / 70–90 可 / 50–70 低 / <50 很低）；本仓用半开区间 [90,100]、[70,90)、[50,70)、[0,50)'
      + '让 90/70/50 边界确定。低 pLDDT 只说明模型对该区段不自信，不等于该区段一定错。',
    '**fragment**：上游 download 页写明 >2,700 aa 的蛋白拆成 1,400 aa 重叠 fragment（例：Q8WZ42-F1 1–1400、'
      + 'F2 201–1600），且这些 fragment **只在人类参考蛋白质组归档文件里**，不在网站/API。'
      + 'API 记录带 `sequenceStart/sequenceEnd`；若上游返回多条记录，本仓按 fragment 列表返回，'
      + '不把单条 fragment 当全长；植物条目实测为单条。',
    '**只有 UniProt 条目**：没有 UniProt accession 的基因查不到；合法格式但未收录的 accession'
      + '实测返回 `404 + {}`（如 P0ZZZ9、A0A0A0A0A0），不能说成「该蛋白无结构」。',
    '**不接受基因名和 isoform**：AT1G65480 这类基因名未实测；isoform（P46290-2）2026-11-23 实测 404 + {}，'
      + '本仓只取 canonical accession。模型 ID `AF-<accession>-F<n>` 可作输入（实测 200）。',
    '**文件主机需要 UA**：不带 UA 的 HEAD/GET 返回 403 HTML；本仓统一走 core/http 的 UA。HEAD 没有 `content-length`，`x-goog-stored-content-length` 是 gzip 压缩后的长度（38,209 / 53,634 B），GET 落盘是解压后的 168,884 / 242,645 B：以 GET 字节 + sha256 为准。'
      + '文件是 `application/octet-stream`，但 PDB/mmCIF 是文本；bcif 未接。',
    '**单文件上限 100 MB**：超过上限拒绝落盘并说明；结构文件只落盘给路径/sha256，正文只给摘要。',
    '许可 CC BY 4.0（可再分发，需署名）：使用/再分发时署名 AlphaFold DB / Google DeepMind / EMBL-EBI，'
      + '并在尾注保留模型版本与许可；引用 Fleming et al. 2025 与 Jumper et al. 2021。',
  ],
};
