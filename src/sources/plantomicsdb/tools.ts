import { InvalidArgumentError } from '../../core/errors.js';
import type { JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { endpoint, get, isPrivate, type Params } from './client.js';

const text = (description: string): JsonSchema => ({ type: 'string', description });
const integer = (minimum: number, maximum: number): JsonSchema => ({ type: 'integer', minimum, maximum });
const action = (...values: string[]): JsonSchema => ({ type: 'string', enum: values });
const dataset_id = text('从目录或单细胞索引取得的 dataset_id');
const genome_id = text('组装 genome_id，如 G001124');
const species = text('上游物种标识，如 Glycine_max。缺失时用 q 补搜');
const domain = text('任意域名，见 overview 的 datasets_by_domain');
const q = text('上游检索词');
const genes = text('基因 ID，多个用英文逗号分隔');
const samples = text('样本 ID，多个用英文逗号分隔，变异用面板 local_id');
const coordinates = { chrom: text('染色体原名'), start: integer(1, Number.MAX_SAFE_INTEGER),
  end: integer(1, Number.MAX_SAFE_INTEGER) };
const paging = { limit: integer(1, 500), offset: integer(0, Number.MAX_SAFE_INTEGER) };

function valid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvalidArgumentError(message);
}
function select(args: Params, allowed: string, required = '') {
  for (const key of Object.keys(args)) {
    valid(key === 'action' || allowed.split(' ').includes(key), '此查询不接受 ' + key);
  }
  for (const key of required.split(' ').filter(Boolean)) valid(args[key] !== undefined, '需要 ' + key);
}
function region(a: Params) {
  if (a.chrom === undefined && a.start === undefined && a.end === undefined) return undefined;
  valid(a.chrom && typeof a.start === 'number' && typeof a.end === 'number' && a.start <= a.end,
    '请同时给 chrom、start、end，起点不能大于终点');
  return { chrom: a.chrom, start: a.start, end: a.end };
}
function tool(name: string, description: string, properties: Record<string, JsonSchema>, required: string[],
  run: (a: Params, ctx: ToolContext) => Promise<ToolResult>): ToolDefinition {
  return {
    name: 'plantomicsdb_' + name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    async run(args, ctx) {
      const parsed: Params = {};
      for (const key of required) valid(args[key] !== undefined, '缺少 ' + key);
      for (const [key, v] of Object.entries(args)) {
        const schema = properties[key];
        valid(Object.hasOwn(properties, key) && schema, '未知参数');
        if (schema.type === 'integer') {
          valid(typeof v === 'number' && Number.isSafeInteger(v) && v >= schema.minimum! && v <= schema.maximum!,
            key + ' 必须是范围内的整数');
          parsed[key] = v;
          continue;
        }
        valid(typeof v === 'string' && v.trim() && !/[\x00-\x1f\x7f]/.test(v) && !isPrivate(v),
          key + ' 需要非空文本');
        const value = v.trim();
        valid(!schema.enum || schema.enum.includes(value), '不支持的 action');
        if (key.endsWith('_id') || key === 'chrom') {
          valid(!/[\\/?#%,\s]/.test(value) && !/^\.{1,2}$/.test(value) && value.length <= 160, key + ' 格式无效');
        }
        if (key === 'genes' || key === 'samples') {
          const ids = value.split(',').map(id => id.trim());
          valid(ids.every(id => id && !/[\s;/?#\\%]/.test(id)) && new Set(ids).size === ids.length,
            key + ' 需用英文逗号分隔非空、不重复的 ID');
          parsed[key] = ids.join(',');
        } else parsed[key] = value;
      }
      return run(parsed, ctx);
    },
  };
}

const DATASET = 'dataset_id domain title title_zh species_id cultivar genome_id n_samples n_records n_cells size_bytes status source project_accession';
const GENOME = 'genome_id species_id scientific_name cultivar assembly_name assembly_version assembly_level source taxid n_genes n_transcripts n_contigs genome_size n50 has_db status tier tier_reason is_default';
const ASSET = 'asset_id role format bytes md5 exists_flag checked_at';
const SAMPLE = 'sample_id local_id name species_id cultivar accession tissue stage treatment genotype platform n_cells run_accession biosample project_accession';
const GENE = 'gene_id chrom start stop strand description canonical_transcript family';
const SC = 'dataset_id title species_id project_accession n_cells n_genes format readable source n_obs n_vars annotated celltype_field n_celltypes has_umap';
const INDEX = '已建单细胞查询索引。原始登记目录另查 search_datasets(domain=singlecell)，有登记不保证可查。';
const SPECIES_HINT = 'species_id 可能为 null，按 species 会漏收，请去掉 species，改用 q 搜英文物种名、属名或项目号。';
const DB_HINT = 'has_db=0 表示尚无基因注释库，查基因请选择 has_db=1。';
const enc = (v: string | number) => encodeURIComponent(v);
const json = JSON.stringify;

async function overview(_: Params, ctx: ToolContext) {
  const r = await get(ctx, 'meta');
  const d = r.obj(r.data);
  r.expect(d.service === 'plantomicsdb' && d.db_schema_ok === true, 'service/db_schema_ok');
  const counts = r.pick(d.counts, 'species genomes datasets samples assets');
  const datasets_by_domain = r.rows(d.datasets_by_domain, 'domain n');
  const datasets_by_status = r.rows(d.datasets_by_status, 'status n');
  for (const n of Object.values(counts)) r.count(n, 'counts');
  for (const row of [...datasets_by_domain, ...datasets_by_status]) r.count(row.n, 'n');
  const status_meaning = r.obj(d.status_meaning, 'status_meaning');
  r.expect(Object.values(status_meaning).every(v => typeof v === 'string'), 'status_meaning');
  r.strings(d.domains, 'domains');
  const latest = await get(ctx, 'changelog/latest');
  const changelog = latest.pick(latest.data, 'id date version schema_version title summary');
  const raw = { ...r.pick(d, 'schema_version built_at'), counts, datasets_by_domain, datasets_by_status,
    status_meaning, changelog };
  return r.finish('实时库存（更新日志中的统计为历史值）\n' + json(raw)
    + '\n新域可直接用 search_datasets 的 domain 查看登记和资产。', raw, latest.citation + ' ' + latest.version);
}

async function datasets(a: Params, ctx: ToolContext) {
  const { action = a.dataset_id ? 'detail' : 'datasets', ...params } = a;
  if (action === 'detail' || action === 'assets') {
    select(a, action === 'detail' ? 'dataset_id' : 'dataset_id limit offset', 'dataset_id');
    const { dataset_id, ...page } = params;
    const path = 'datasets/' + enc(dataset_id!);
    if (action === 'assets') {
      const r = await get(ctx, path + '/assets', page);
      const rows = r.rows(r.data, ASSET);
      return r.table('assets', r.page(rows.length), ASSET, rows);
    }
    const r = await get(ctx, path);
    const d = r.obj(r.data);
    const info = r.pick(d.dataset, DATASET + ' description platform data_type n_genes doi license');
    r.expect(info.dataset_id === dataset_id, 'dataset_id');
    if (d.genome !== null) r.obj(d.genome, 'genome');
    const assets = r.rows(d.asset_summary, 'role n bytes');
    return r.table('asset-summary', json(info) + '\n资产摘要', 'role n bytes', assets);
  }
  if (action === 'genome') {
    select(a, 'genome_id', 'genome_id');
    const r = await get(ctx, 'genomes/' + enc(a.genome_id!));
    const d = r.obj(r.data);
    const genome = r.pick(d.genome, GENOME);
    r.expect(genome.genome_id === a.genome_id && (genome.has_db === 0 || genome.has_db === 1), 'genome');
    const used = r.rows(d.used_by_datasets, 'dataset_id');
    return r.table('genome-assets', `${DB_HINT}\n${json(genome)}\n关联数据集 ${used.length}，资产如下`,
      ASSET, r.rows(d.assets, ASSET));
  }
  const genomes = action === 'genomes';
  select(a, 'q species status limit offset ' + (genomes ? 'has_db' : 'domain genome_id'));
  const r = await get(ctx, String(action), params);
  const columns = genomes ? GENOME : DATASET;
  const rows = r.rows(r.data, columns);
  if (genomes) r.expect(rows.every(row => row.has_db === 0 || row.has_db === 1), 'has_db');
  const hint = genomes ? DB_HINT : '登记目录。单细胞查询能力请另查 query_singlecell 的 list。';
  return r.table(String(action), (a.species ? SPECIES_HINT + '\n' : '') + hint + '\n' + r.page(rows.length),
    columns, rows);
}

async function searchSamples(a: Params, ctx: ToolContext) {
  if (a.sample_id) {
    select(a, 'sample_id');
    const r = await get(ctx, 'samples/' + enc(a.sample_id));
    const d = r.obj(r.data);
    r.expect(d.sample_id === a.sample_id, 'sample_id');
    return r.table('sample-attributes', json(r.pick(d, SAMPLE)), 'key value value_num kind source',
      r.rows(d.attributes, 'key value value_num kind source'));
  }
  const { dataset_id, ...query } = a;
  // /samples uses dataset (dataset_id is silently ignored). Keep all filters on that route.
  const scoped = dataset_id && Object.keys(query).every(k => ['limit', 'offset'].includes(k));
  if (dataset_id && !scoped) query.dataset = dataset_id;
  const r = await get(ctx, scoped ? 'datasets/' + enc(dataset_id) + '/samples' : 'samples', query);
  const columns = scoped ? SAMPLE : SAMPLE + ' domain';
  const rows = r.rows(r.data, columns);
  return r.table('samples', r.page(rows.length), columns, rows);
}

async function searchGenes(a: Params, ctx: ToolContext) {
  const { genome_id, chrom, start, end, ...params } = a;
  valid(!a.q || Array.from(String(a.q)).length >= 3, 'FTS5 关键词至少 3 个字符');
  const interval = region(a);
  // Upstream ignores chrom/start/end. Never label a candidate page as a genome-wide search.
  const r = await get(ctx, 'genomes/' + enc(genome_id!) + '/genes', params, interval);
  const rows = r.rows(r.data, GENE);
  const hits = interval ? rows.filter(row => row.chrom === interval.chrom
    && r.count(row.start, 'start') <= interval.end && r.count(row.stop, 'stop') >= interval.start) : rows;
  const note = interval ? `仅对当前候选页做闭区间重叠筛选，命中 ${hits.length}，不能推断全基因组。候选` : '';
  return r.table('genes', note + r.page(rows.length), GENE, hits);
}

async function geneInfo(a: Params, ctx: ToolContext) {
  const path = 'genomes/' + enc(a.genome_id!) + '/genes/' + enc(a.gene_id!);
  const r = await get(ctx, path);
  const d = r.obj(r.data);
  const gene = r.pick(d.gene, GENE);
  r.expect(gene.gene_id === a.gene_id, 'gene_id');
  const transcripts = r.rows(d.transcripts, 'transcript_id protein_length');
  for (const entry of r.list(d.structures, 'structures')) {
    const structure = r.obj(entry, 'structure');
    for (const key of ['exons', 'cds', 'introns', 'utr']) r.list(structure[key], key);
  }
  const structures = r.rows(d.structures, 'transcript_id chrom start stop strand n_exons n_introns n_cds cds_length');
  const ann = await get(ctx, path + '/annotations');
  const b = ann.obj(ann.data);
  ann.expect(b.gene_id === a.gene_id && ann.version === r.version, 'gene_id/版本');
  const counts = ann.pick(b.counts, 'go kegg interpro blast');
  const interpro = ann.rows(b.interpro, 'ipr_id ipr_desc source_lib source_term start stop');
  const blast = ann.rows(b.blast, 'db rank hit_id evalue identity align_len');
  const terms = (key: string) => ann.list(b[key], key).map(v => {
    const term = ann.obj(v, key);
    return Object.fromEntries(Object.entries(term).filter(([, x]) => typeof x === 'string' || typeof x === 'number'));
  });
  const raw = { gene, counts, structures: structures.slice(0, 4), transcripts: transcripts.slice(0, 4),
    interpro: interpro.slice(0, 4), blast: blast.slice(0, 3), go: terms('go').slice(0, 5), kegg: terms('kegg').slice(0, 5) };
  const compact = json(raw, (_, value) => typeof value === 'string' && value.length > 180 ? value.slice(0, 180) + '…' : value);
  return r.finish('结构/转录本及 InterPro 各前 4，BLAST 前 3，GO/KEGG 各前 5，长文本最多 180 字。总量见 counts。\n'
    + compact, raw, ann.citation);
}

async function expression(a: Params, ctx: ToolContext) {
  const { dataset_id, ...params } = a;
  const r = await get(ctx, 'expression', { dataset: dataset_id!, ...params });
  const d = r.obj(r.data);
  const units = r.strings(d.units, 'units');
  r.expect(d.dataset === dataset_id && typeof d.truncated === 'boolean'
    && units.length && units.every(u => /^[a-zA-Z0-9_-]+$/.test(u)), 'dataset/truncated/units');
  const columns = 'gene_id sample_id ' + units.join(' ');
  const rows = r.rows(d.rows, columns);
  r.expect(d.n_rows === rows.length && rows.every(row =>
    units.every(u => row[u] === null || typeof row[u] === 'number')), 'n_rows/表达量');
  const missing = r.strings(d.missing_genes, 'missing_genes');
  const absent = r.strings(d.missing_samples, 'missing_samples');
  return r.table('expression', `${dataset_id} 行数 ${rows.length} truncated=${d.truncated}，空值不等于零。`
    + `\n缺失基因 ${json(missing)}，缺失样本 ${json(absent)}`, columns, rows);
}

async function variants(a: Params, ctx: ToolContext) {
  const { dataset_id, ...params } = a;
  valid(Boolean(region(a)) !== Boolean(a.genes), '请给出区间或 genes，二选一');
  const r = await get(ctx, 'variants', { dataset: dataset_id!, ...params });
  const d = r.obj(r.data);
  r.expect(d.dataset === dataset_id && typeof d.truncated === 'boolean', 'dataset/truncated');
  const regions = r.rows(d.regions, 'chrom start end n_records');
  if (a.genes) r.strings(d.genes, 'genes');
  else r.expect(regions.length === 1 && regions[0]?.chrom === a.chrom && regions[0]?.start === a.start
    && regions[0]?.end === a.end, 'regions');
  const sampleIds = r.strings(d.samples, 'samples');
  const absent = r.strings(d.missing_samples, 'missing_samples');
  const fields = 'chrom pos id ref qual filter';
  const records = r.list(d.records, 'records').map(value => {
    const row = r.obj(value, 'record');
    const alt = r.strings(row.alt, 'alt');
    const gene_ids = row.gene_ids === null ? null : r.strings(row.gene_ids, 'gene_ids');
    const gt = row.gt === null ? null : r.obj(row.gt, 'gt');
    r.expect(gt ? sampleIds.every(id => Object.hasOwn(gt, id))
      && Object.values(gt).every(x => x === null || typeof x === 'string') : !sampleIds.length, 'gt');
    return { ...r.pick(row, fields), alt, gene_ids, gt: gt && json(gt) };
  });
  r.expect(records.length === d.n_records, 'n_records');
  return r.table('variants', `${dataset_id}，${regions.length} 个区间，${records.length} 条，truncated=${d.truncated}`
    + `\nGT 样本 ${sampleIds.length}，缺失样本 ${json(absent)}。./. 为缺失基因型。`,
    fields + ' alt gene_ids gt', records);
}

async function singlecell(a: Params, ctx: ToolContext) {
  const { action, dataset_id, ...params } = a;
  if (action === 'list') {
    select(a, 'q limit offset');
    valid(Number(a.limit ?? 50) <= 200, 'list 每页最多 200 套');
    const r = await get(ctx, 'singlecell', params);
    const rows = r.rows(r.data, SC);
    r.expect(rows.every(row => typeof row.annotated === 'boolean'), 'annotated');
    return r.table('atlases', INDEX + '\n' + r.page(rows.length)
      + `，本页 annotated=true 共 ${rows.filter(row => row.annotated).length} 套`, SC, rows);
  }
  select(a, 'dataset_id' + (action === 'genes' ? ' q limit offset' : action === 'expression' ? ' genes' : ''),
    action === 'expression' ? 'dataset_id genes' : 'dataset_id');
  const path = 'singlecell/' + enc(dataset_id!);
  const r = await get(ctx, action === 'detail' ? path : path + '/' + action, params);
  const d = r.obj(r.data);
  if (action === 'genes') {
    const items = r.strings(d.items, 'items');
    return r.table('atlas-genes', INDEX + '\n' + r.page(items.length), 'gene', items.map(gene => ({ gene })));
  }
  const dataset = r.pick(d.dataset, 'dataset_id title n_cells n_genes');
  const matrix = r.pick(d.matrix, 'dataset_id format readable n_obs n_vars');
  r.expect(dataset.dataset_id === dataset_id && matrix.dataset_id === dataset_id, 'dataset/matrix');
  const title = `${dataset_id} 已建单细胞查询索引，${matrix.format}，readable=${matrix.readable}`;
  if (action === 'detail' || action === 'celltypes') {
    const index = action === 'detail' ? r.obj(d.index, 'index') : d;
    if (action === 'detail') r.expect(typeof index.annotated === 'boolean' && index.dataset_id === dataset_id, 'index');
    const rows = r.rows(action === 'detail' ? index.celltype_counts : d.values, 'value count');
    for (const row of rows) r.count(row.count, 'count');
    const note = index.annotated === false ? '尚未注释细胞类型。' : `细胞类型字段 ${index.celltype_field}`;
    return r.table('celltypes', `${title}\n${json(dataset)}\n${note}`, 'value count', rows);
  }
  const groups = r.strings(d.groups, 'groups');
  r.expect(new Set(groups).size === groups.length, 'groups');
  if (action === 'expression') {
    const ids = r.strings(d.genes, 'genes');
    const fields = 'gene group mean pct n_cells';
    const rows = r.rows(d.rows, fields);
    r.expect(ids.length && rows.every(row => typeof row.mean === 'number' && typeof row.pct === 'number'
      && row.pct >= 0 && row.pct <= 1 && Number.isSafeInteger(row.n_cells)), 'mean/pct/n_cells');
    const requested = String(a.genes).split(',');
    r.expect(ids.length === requested.length && requested.every(id => ids.includes(id)), 'genes');
    const dot = endpoint(path + '/plot/dot', { genes: ids.join(',') });
    const umap = endpoint(path + '/plot/umap', { gene: ids[0]! });
    return r.table('cell-expression', `${title}，pct 为比例（0–1）。官方 PNG 链接（未下载）\n${dot}`
      + `\nUMAP 仅首基因，限预计算 panel，未覆盖会返回 409 gene_not_in_panel\n${umap}`, fields, rows);
  }
  const types = r.strings(d.celltypes, 'celltypes');
  r.expect(new Set(types).size === types.length, 'celltypes');
  const counts = r.list(d.counts, 'counts').map(row => {
    const values = r.list(row, 'counts[]');
    r.expect(values.length === groups.length, 'counts 列数');
    return values.map(n => r.count(n, 'n_cells'));
  });
  r.expect(counts.length === types.length && typeof d.group_field === 'string', 'counts 行数/group_field');
  const totals = groups.map((_, j) => counts.reduce((sum, row) => sum + row[j]!, 0));
  const rows = counts.flatMap((row, i) => row.map((n, j) => ({
    group: groups[j], celltype: types[i], n_cells: n, group_total: totals[j],
    fraction: totals[j] ? n / totals[j]! : null,
  })));
  return r.table('composition', `${title}，按 ${d.group_field} 分组。fraction 为组内比例，分母为 0 时留空。`,
    'group celltype n_cells group_total fraction', rows);
}

export function createPlantomicsdbTools(): ToolDefinition[] {
  return [
    tool('overview', '获取实时库存、域和状态分布、版本与最新更新摘要。发现新域后用 search_datasets 查询。', {}, [], overview),
    tool('search_datasets', '跨域搜索登记目录（默认 datasets），传 dataset_id 查 detail 或用 assets 列资产。genomes 查组装，genome 查单个 genome_id。species_id 缺失请用 q 补搜。',
      { action: action('datasets', 'detail', 'assets', 'genomes', 'genome'), q, domain, status: text('见 overview 的状态'),
        species, genome_id, dataset_id, has_db: integer(0, 1), ...paging }, [], datasets),
    tool('search_samples', '跨库或指定 dataset_id 检索样本。单传 sample_id 查详情和属性。',
      { dataset_id, sample_id: text('完整 ID，如 ApiaceaeDB_180:C001'), q, species, domain,
        tissue: text('组织'), stage: text('时期'), treatment: text('处理'), cultivar: text('品种'),
        platform: text('测序平台'), ...paging }, [], searchSamples),
    tool('search_genes', '按 genome_id 在 has_db=1 的基因库搜索，q 至少 3 字符。可给 chrom/start/end 闭区间，仅筛当前候选页，需按提示翻页。',
      { genome_id, q, ...coordinates, ...paging }, ['genome_id'], searchGenes),
    tool('get_gene_info', '查指定基因组的基因结构和功能注释摘要，限制 BLAST 和长文本。',
      { genome_id, gene_id: text('基因 ID') }, ['genome_id', 'gene_id'], geneInfo),
    tool('query_expression', '查询 bulk 转录组基因在样本中的表达量，返回单位及缺失信息。',
      { dataset_id, genes, samples, limit: integer(1, 10000) }, ['dataset_id', 'genes'], expression),
    tool('query_variants', '按变异面板和 genes 或 chrom/start/end 闭区间查询位点，给 samples 可查 GT。',
      { dataset_id, genes, samples, ...coordinates, max_records: integer(1, 10000) }, ['dataset_id'], variants),
    tool('query_singlecell', 'list 列已建索引图谱（每页最多 200，原始登记另查 search_datasets）。其余须 dataset_id。detail 概况、celltypes 分布、genes 分页清单、expression 按 genes 查群表达和官方 PNG 链接（UMAP 限预计算 panel）、composition 组内比例。仅查询已有结果。',
      { action: action('list', 'detail', 'celltypes', 'genes', 'expression', 'composition'),
        dataset_id, genes, q, ...paging }, ['action'], singlecell),
  ];
}
