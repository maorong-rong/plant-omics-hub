#!/usr/bin/env node
/**
 * 站点闸：`site/` 现在是**自包含单文件** `site/index.html`（0.3.0 起）。
 *
 * 2026-11-28（0.3.0 私仓发布准备）下线了旧分离结构：
 * `site/assets/`、`site/data/`、`site/market.html` 与 `site/scripts/build-data.mjs`
 * 一并删除，页面不再运行时向 `GET /catalog` 取数，也不再由构建脚本生成快照/文案。
 * 因此两条旧规则随文件一起移除：
 *
 * - 旧规则一（快照只放身份）：没有 `site/data/catalog.*` 快照可比。
 * - 旧规则四（`site/data/copy.js` 逐字等于 `market/copy.json`）：没有 `copy.js` 这份
 *   页面渲染的已发布包文案，就不存在「手改 999 无人察觉」的盲区。
 *
 * 保留的两条硬规则只约束这一个文件：
 *
 * 规则一 · 渲染路径不出现源 id：`site/index.html` 的正文（剥离 `<pre>` / `<code>` /
 * 注释 / `<script>` / `<style>` 之后）不得出现注册表里的源 id（如 `wheatomics`）。
 * 为什么：源 id 是内部标识，页面应显示给人看的中文名（`displayName`），而不是把 id
 * 漏给用户。`<script>` 里的数据对象键名不是渲染正文，按旧规则一并剥离。
 *
 * 规则二 · 数据数字面量：同一份剥离后的正文不许出现「N 个源」「N 个工具」「工具 N」
 * 这类**会漂的数字**。为什么：页面把数量渲染进内联 `<script>`，静态正文里再写一份
 * 就一定会落后。阈值（80/40）不属于此类。
 *
 * 用法：node scripts/check-site.mjs        （离线；需要先 npm run build，读 dist 注册表取源 id）
 * 退出码：任一规则不过 → 1。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRegistry } from '../dist/sources/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 参与「渲染路径不出现源 id」检查的文件（相对仓库根）。 */
export const RENDER_FILES = ['site/index.html'];

/** 规则二覆盖的文件：与规则一同一个单文件。 */
export const DATA_NUMBER_FILES = [{ file: 'site/index.html', kind: 'html' }];

/** 会漂的数据数字面量。阈值（80/40）不在此列。 */
export const DATA_NUMBER_PATTERNS = [
  { re: /\d+\s*(?:个源|个工具|个元工具)/, label: '「N 个源/工具」式数字面量' },
  { re: /(?:个源|个工具|个元工具)\s*\d+/, label: '「源/工具 N」式数字面量' },
  { re: /工具\s*\d+/, label: '「工具 N」式数字面量' },
];

/**
 * 去掉注释与配置示例（`<pre>` / `<code>`）后再扫描——注释和安装示例本来就该出现源 id。
 *
 * 单文件页面另外剥离 `<script>` 与 `<style>`：
 * - `<script>` 是页面渲染的数据源与模板，不是静态正文；
 * - `<style>` 是样式表，类名不是给读者看的文案。
 *
 * 原地空格化、保留换行：行号必须与**原文件**一致，删掉再扫会把报错行号带偏。
 */
export function stripNonRendered(text, kind) {
  const blank = (match) => match.replace(/[^\n]/g, ' ');
  let out = text;
  if (kind === 'html') {
    out = out.replace(/<!--[\s\S]*?-->/g, blank);
    out = out.replace(/<pre\b[\s\S]*?<\/pre>/gi, blank);
    out = out.replace(/<code\b[\s\S]*?<\/code>/gi, blank);
    out = out.replace(/<script\b[\s\S]*?<\/script>/gi, blank);
    out = out.replace(/<style\b[\s\S]*?<\/style>/gi, blank);
  } else {
    out = out.replace(/\/\*[\s\S]*?\*\//g, blank);
    out = out.replace(/(^|[^:])\/\/[^\n]*/g, (match, lead) => lead + match.slice(lead.length).replace(/[^\n]/g, ' '));
  }
  return out;
}

/** 返回 [{ line, id }]：在渲染文本里出现的源 id（行号即原文件行号）。 */
export function findSourceIds(text, ids, { kind }) {
  const rendered = stripNonRendered(text, kind).split('\n');
  const hits = [];
  for (let index = 0; index < rendered.length; index += 1) {
    const line = rendered[index];
    for (const id of ids) {
      // 词边界按 ASCII 判定：`wheatomics_search` 不算裸出现，`wheatomics` 才算
      if (new RegExp(`(^|[^A-Za-z0-9_-])${id}([^A-Za-z0-9_-]|$)`).test(line)) {
        hits.push({ line: index + 1, id });
      }
    }
  }
  return hits;
}

export function checkRenderPath(root = ROOT, registry = createRegistry()) {
  const problems = [];
  const ids = registry.listSources().map((bundle) => bundle.manifest.id);
  for (const file of RENDER_FILES) {
    let text;
    try {
      text = readFileSync(path.join(root, file), 'utf8');
    } catch (error) {
      problems.push(`${file} 读不到（${error.message}）`);
      continue;
    }
    const kind = file.endsWith('.html') ? 'html' : 'js';
    for (const hit of findSourceIds(text, ids, { kind })) {
      problems.push(`render-path: ${file} 第 ${hit.line} 行出现源 id "${hit.id}"`);
    }
  }
  return problems;
}

/* ------------------------------------------------------------------ *
 * 规则二：数据数字面量
 * ------------------------------------------------------------------ */

/** 返回问题串：渲染文本里出现「N 个源/N 个工具」这类会漂的数字（行号即原文件行号）。 */
export function checkDataNumbers(root = ROOT) {
  const problems = [];
  for (const { file, kind } of DATA_NUMBER_FILES) {
    let text;
    try {
      text = readFileSync(path.join(root, file), 'utf8');
    } catch (error) {
      problems.push(`${file} 读不到（${error.message}）`);
      continue;
    }
    const lines = stripNonRendered(text, kind).split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      // 每行报一条即可：同一行的「34 个工具」会同时命中两条规则，重复报只会淹没清单
      for (const { re, label } of DATA_NUMBER_PATTERNS) {
        const hit = line.match(re);
        if (!hit) continue;
        problems.push(`data-number: ${file} 第 ${index + 1} 行出现${label}「${hit[0].trim()}」`);
        break;
      }
    }
  }
  return problems;
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function main() {
  const problems = [
    ...checkRenderPath(),
    ...checkDataNumbers(),
  ];
  const registry = createRegistry();
  const ids = registry.listSources().length;

  if (problems.length === 0) {
    process.stdout.write(
      `✅ 站点闸通过：单文件 ${RENDER_FILES[0]} 的渲染路径无源 id`
        + `（${ids} 个源 id 参与核对），正文无数据数字面量`
        + `（${DATA_NUMBER_PATTERNS.length} 条规则）；旧 site/assets、site/data、site/market.html 已下线\n`,
    );
    return;
  }
  process.stderr.write('❌ 站点闸未通过\n');
  for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
