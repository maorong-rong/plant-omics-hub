import type { SourceManifest } from '../../core/types.js';

/**
 * WheatPanRef（中国农业大学，小麦泛参考基因组）—— **第 12 源**。
 *
 * 定位：39 个小麦基因组之间的权威基因 ID 同行映射 + 41 个组装 ↔ WheatPanRef v1.3
 * 的单跳坐标转换 + 三个大文件的下载入口。前两项是现有 11 源没有的能力；
 * 第三项是重、可中断的文件获取，单独一个 action 状态机工具，不阻塞 A 组查询。
 *
 * 为什么单独成源（此前的变更D1=P1）：注册表硬校验要求工具名以源 id 为前缀
 * （`src/core/registry.ts` 的 `#assertTool`），而 `wheatomics` 的 manifest 描述的是
 * 山东农大平台。折进去会让 provenance 尾注写错源、两套 caveats 混在一起。
 *
 * 探测事实见 `docs/wheatpanref-probe-2026-11-17/README.md`；本文件只写结论锚点，
 * 不在每次调用时重新探测上游。
 */
export const manifest: SourceManifest = {
  id: 'wheatpanref',
  displayName: '小麦泛参考基因组（WheatPanRef，中国农业大学）',
  homepage: 'https://wheat.cau.edu.cn/WheatPanRef',
  apiBase: 'https://wheat.cau.edu.cn/WheatPanRef/api/v1',
  // id-convert / liftover 是查询服务，genome 是三个大文件的下载入口。
  // `liftover` 是 2026-11-18 为本源新增的服务字典 key（见 src/core/catalog-services.ts
  // 与 docs/catalog契约.md §三.1）。
  services: ['id-convert', 'liftover', 'genome'],
  // 上游没有 OpenAPI/文档页：/openapi.json、/api/docs、/api/v1 均 404（2026-11-17 实测），
  // 行为以实测为准，按 T2 登记。docs 指到工具页（人可读，不是 API 文档）。
  tier: 'T2',
  docs: 'https://wheat.cau.edu.cn/WheatPanRef',
  auth: 'none',
  // 39 个基因 ID 基因组与 41 个坐标组装都是小麦（含 spelt 等小麦近缘品种），
  // 统一登记为 Triticum aestivum；不把「39 个品种」写成 39 个物种。
  species: ['Triticum aestivum'],
  network: 'direct',
  probe: { path: '/gene-id/meta', expectStatus: 200, expect: 'json' },
  lastProbe: {
    date: '2026-11-18',
    ok: true,
    status: 200,
    ms: 220,
    note:
      '2026-11-18 本机复测：`/gene-id/meta` 200 / 2,789 B / 220 ms；'
      + '`/liftover/meta` 200 / 358,985 B / 826 ms（热请求；2026-11-17 冷启动实测 13.05 s）。'
      + '两个 POST 端点（`/gene-id/convert`、`/liftover/interval`）当日 200；'
      + '并发 20 个 POST 时 13 个 503（2026-11-17 实测），所以 A 组单次调用内部串行、最多 2 个请求',
  },
  versionNote:
    'WheatPanRef v1.3。基因 ID 矩阵锚：`built_at=2026-10-26T14:28:13.161671+00:00`、'
    + '`source_sha256=79832757bb80b3072d9d1392871316fe23e5d38b8cf3680d99269e01e7fc059d`'
    + '（dataset=`WheatPanRef_all38_ID_correspondence.tsv.gz`）；'
    + '坐标转换锚：`manifest_id=a133bada643b266eb5567ed56af9a2c4f1b2fb3dda8b441b8b5d7d7d67d015d2`、'
    + '`reference="WheatPanRef v1.3"`。两个锚都由上游返回，本仓不写死结果。',
  caveats: [
    '**基因 ID 三态语义不同**：`mapped`=源与目标都有；`unmapped`=源基因组里有这个 ID 但目标为 NA'
      + '（`panref_ids` 仍可能非空，实测 `TraesCSNP1A01G0000001`）；`not_found`=输入不在所选源基因组的索引里。'
      + '`not_found` 只说明“本次这个 source 不认这个 ID”，不是“基因不存在”；任何 status 都不落 NO_DATA_CONFIRMED',
    '**两套命名不是一套**：基因 ID 工具用 `IWGSC_v1`/`WheatPanRef_ID` 这类标识；'
      + 'liftover 用小写下划线标识 `iwgsc_refseq_v1`/`wheatpanref`。把 `IWGSC_v1` 传给 liftover 会得到'
      + ' `unsupported_direction`（422），不是“没有这个组装”',
    '**liftover 只做单跳**：只支持 41 个组装 ↔ `wheatpanref`；两个组装互转（如 v1→v2）'
      + '上游直接 422 `unsupported_direction`，本仓在本地先拒',
    '**liftover 坐标口径**：入参与返回的 `start/end` 都是 1-based closed；'
      + '`bed_start=start-1`、`bed_end=end` 是 0-based half-open。`mappings[]` 只给目标区间，'
      + '没有输入子区间，因此不能计算输入覆盖率；`status=mapped` 不等于输入全长都已映射',
    '**liftover 的 unmapped 是 200 正常结果**：原因码是整次输入的（`unsupported_chromosome` / '
      + '`unmapped_by_crossmap`），不是逐段缺口；本仓对 Mt/Pt 与不在该方向染色体表里的输入本地先拒',
    '**并发会 503**：2026-11-17 实测 20 个并发 POST 有 13 个 503（HTML、无 Retry-After），'
      + '串行 30 次全部 200；A 组一次调用最多 2 个请求且串行，上游 503/429 交给共享层退避，不记成“无数据”',
    '**完整请求证据预算 1536 B**：gene_ids 名义上限 200，但 19 字符的小麦 ID 约 60 个/次就撞线；'
      + '本仓超预算时本地拒绝并算出本批最多几个、提示拆批，不截断证据',
    '**B 组三个文件无 licence/terms 声明**（2026-11-17 检查站点首页与工具页未找到）：'
      + '大流量下载前应先确认；本仓不把“未禁止”写成“允许”。两个 FASTA 合计约 9.77 GB，GFF3 约 38.6 MB',
    '**下载行为受宿主限制**：detached worker + 状态文件；宿主若禁止 detached 子进程，'
      + '`start` 会失败并给出原因（不静默降级成同步下载）。传输与续传交给 curl（`src/download/`），'
      + '不在 Node 里手写分块/续传',
  ],
};
