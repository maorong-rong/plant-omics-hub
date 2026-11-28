#!/usr/bin/env node
/**
 * OrthoFinder 出口的**联网**验收脚本（此前的变更）。
 *
 * 不进 `npm test`（离线回归在 `test/wheatomics-orthofinder.test.ts`）；
 * 本脚本按 issue 的 7 条验收逐条打真实上游，打印 PASS/FAIL 与耗时，任一失败 exit 1。
 *
 * 用法：
 *   npm run build && node scripts/acceptance-orthofinder.mjs
 *
 * 注意：OG0000001 的 tree 分支需要 4 次 members 请求（合计约 1.6 MB），
 * 实测 5–6 s；本脚本不会请求 31.8 MB 的 search，也不会把大组树拉下来。
 */

import { registry } from '../dist/sources/index.js';
import { invokeTool } from '../dist/core/invoke.js';
import { describeError } from '../dist/core/errors.js';

const tool = registry.getTool('wheatomics_orthofinder_lookup');
if (!tool) {
  console.error('FAIL  注册表里没有 wheatomics_orthofinder_lookup（先 npm run build）');
  process.exit(2);
}

let failed = 0;
const ok = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? ` :: ${extra}` : ''}`);
  if (!cond) failed += 1;
};
const bytes = (value) => Buffer.byteLength(JSON.stringify(value ?? {}), 'utf8');

/** 极简 Newick 解析：返回叶子数，证明返回的树不是半截文本。 */
function parseNewick(input) {
  const text = input.trim();
  if (!text.endsWith(';')) throw new Error('缺少结尾分号');
  let index = 0;
  const skip = () => { while (/\s/.test(text[index] ?? '')) index += 1; };
  const label = () => {
    skip();
    const start = index;
    while (index < text.length && !/[(),:;]/.test(text[index])) index += 1;
    return text.slice(start, index).trim();
  };
  const node = () => {
    skip();
    let leaves = 0;
    if (text[index] === '(') {
      index += 1;
      leaves += node();
      skip();
      while (text[index] === ',') { index += 1; leaves += node(); skip(); }
      if (text[index] !== ')') throw new Error('期望 )');
      index += 1;
      label();
    } else {
      if (!label()) throw new Error('叶子缺标签');
      leaves = 1;
    }
    skip();
    if (text[index] === ':') {
      index += 1;
      skip();
      const start = index;
      while (index < text.length && !/[(),;]/.test(text[index])) index += 1;
      if (!text.slice(start, index).trim()) throw new Error('分支长度为空');
    }
    return leaves;
  };
  const leaves = node();
  skip();
  if (text[index] !== ';') throw new Error('解析后仍有未消费内容');
  return leaves;
}

// 1. summary（默认）
{
  const started = Date.now();
  const out = await invokeTool(tool, { query: 'OG0022445' });
  const structured = out.structured;
  ok('summary OG0022445 gene_count=190', structured.gene_count === 190, `gene_count=${structured.gene_count}`);
  ok('summary sub_counts A89/B29/D18/Other54',
    JSON.stringify(structured.sub_counts) === JSON.stringify({ A: 89, B: 29, D: 18, Other: 54 }),
    JSON.stringify(structured.sub_counts));
  ok('summary <20 KB', bytes(out) < 20 * 1024, `${bytes(out)} B（structured ${bytes(structured)} B）`);
  ok('summary query_cluster=null（OG 查询）', structured.query_cluster === null);
  ok('summary 物种覆盖按本组实际计数（<106）',
    structured.species_coverage.species_count > 0 && structured.species_coverage.species_count < 106,
    `${structured.species_coverage.species_count}/${structured.species_coverage.catalog_total}`);
  ok('summary data_state=DATA', out.meta.dataState === 'DATA', out.meta.dataState);
  console.log(`      summary 耗时 ${Date.now() - started} ms；正文 ${Buffer.byteLength(out.text)} B`);
}

// 2. 基因 → OG
{
  const out = await invokeTool(tool, { query: 'TraesCS1A02G013100' });
  ok('TraesCS1A02G013100 → OG0022445', out.structured.orthogroup === 'OG0022445', out.structured.orthogroup);
  ok('基因查询 query_cluster=1', out.structured.query_cluster === 1, String(out.structured.query_cluster));
  ok('基因 summary <20 KB', bytes(out) < 20 * 1024, `${bytes(out)} B`);
}

// 3. 大组 tree 拒绝
{
  const started = Date.now();
  try {
    await invokeTool(tool, { query: 'OG0000001', include: 'tree' });
    ok('OG0000001 tree 被拒绝', false, '意外成功');
  } catch (error) {
    const message = describeError(error);
    ok('OG0000001 tree 被拒绝', /62,?867 个成员/.test(message) && /M=200/.test(message) && /include=summary/.test(message),
      message.slice(0, 220));
    ok('拒绝带 data_state', message.includes('data_state=PARAM_ERROR'), message.slice(0, 160));
    ok('拒绝耗时 <45 s', Date.now() - started < 45_000, `${Date.now() - started} ms`);
  }
}

// 4. members 四次合并
{
  const out = await invokeTool(tool, { query: 'OG0022445', include: 'members' });
  const structured = out.structured;
  ok('members 合并 190、truncated=false',
    structured.total_returned === 190 && structured.truncated === false,
    `returned=${structured.total_returned} truncated=${structured.truncated}`);
  ok('members sub_counts 完整',
    structured.sub_counts_complete === true
    && JSON.stringify(structured.sub_counts) === JSON.stringify({ A: 89, B: 29, D: 18, Other: 54 }),
    JSON.stringify(structured.sub_counts));
  ok('members 覆盖 119 个亚基因组标签', structured.species_coverage.genome_type_count === 119,
    `genome_type_count=${structured.species_coverage.genome_type_count}`);
  ok('members data_state=DATA', out.meta.dataState === 'DATA', out.meta.dataState);
}

// 5. tree 可解析
{
  const out = await invokeTool(tool, { query: 'OG0022445', include: 'tree', max_genes: 200 });
  let leaves = -1;
  try { leaves = parseNewick(out.structured.tree); } catch (error) { ok('tree 可解析', false, String(error)); }
  ok('tree 返回可解析 Newick（190 叶）', leaves === 190, `leaves=${leaves}，${out.structured.bytes} B`);
}

// 6. 不存在的基因：错误分支，不冒充无数据
{
  try {
    await invokeTool(tool, { query: '不存在的基因' });
    ok('不存在的基因走错误分支', false, '意外成功');
  } catch (error) {
    const message = describeError(error);
    ok('不存在的基因走错误分支',
      message.includes('该基因 ID 在 OrthoFinder 索引里不存在') && message.includes('不代表该基因不存在'),
      message.slice(0, 200));
    ok('不存在的基因 data_state=NO_DATA_SENTINEL', message.includes('data_state=NO_DATA_SENTINEL'), message.slice(0, 160));
  }
}

// 7. 工具总数
ok('工具总数 50', registry.listTools().length === 50, `tools=${registry.listTools().length}`);

console.log(failed === 0 ? '\n全部通过。' : `\n${failed} 项失败。`);
process.exit(failed === 0 ? 0 : 1);
