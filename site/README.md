# `site/` —— 项目站点（自包含单文件）

0.3.0 起，`site/` 只保留一个**自包含单文件**落地页：`site/index.html`。

- 单个内联 `<style>` + 单个内联 `<script>`，无外链 CSS/JS/图片，无 `fetch`，不依赖任何构建产物；
- 直接作为文件打开（`file://`）或由任意静态服务器托管即可，不需要 `npm run build`；
- 页面内的双语文案与目视数量（32 库 / 117 项能力）都是**素材快照**：站点不再运行时向
  `GET /catalog` 取数。数量真相仍以 `node scripts/counts.mjs --json` 为准，更新计数时人工同步本页。

## 1. 文件

```
site/
├── index.html            自包含落地页（内联样式 + 内联脚本，零外部依赖）
├── favicon.svg           站点图标
└── README.md             本文件
```

## 2. 本地预览

```bash
# 方式一：直接打开
xdg-open site/index.html        # Windows: start site\index.html

# 方式二：静态服务（便于手机同网段访问/截图）
python3 -m http.server 8092 --bind 127.0.0.1 --directory site
# → http://127.0.0.1:8092/
```

页面没有安装命令入口依赖，因此不需要再起 `dist/service` 或反代 `/catalog`。

## 3. 闸：`scripts/check-site.mjs`

`npm run check:site`（已含在 `npm run check` 里）只约束 `site/index.html` 这一个文件：

| 规则 | 判据 | 为什么 |
|---|---|---|
| 渲染路径不出现源 id | 剥离 `<pre>` / `<code>` / 注释 / `<script>` / `<style>` 后的正文不得出现注册表源 id（如 `wheatomics`） | 源 id 是内部标识；页面应显示给人看的中文名 |
| 正文不出现会漂的数据数字 | 同一份剥离后的正文不得出现「N 个源 / N 个工具 / 工具 N」 | 数量会随注册表变化；静态正文再抄一份必然过期 |

页面把全部文案与数据渲染逻辑放在内联 `<script>` 里，脚本内容不属于静态正文，因此剥离后再查；
同一份规则也有独立单测（`test/catalog-v12.test.ts`）。阈值（80 / 40）不在这两条规则的范围内。

## 4. 旧结构去向（0.3.0 清退）

| 旧文件 | 去向 | 理由 |
|---|---|---|
| `site/assets/{app.js,market.css,market.js,source-icons.js,style.css}` | 删除 | 新页面单文件自包含，不再有外部样式/脚本/图标依赖 |
| `site/data/{catalog.js,catalog.json,copy.js,copy.json}` | 删除 | 页面不再读构建期快照；发布口径由 `market/copy.json` 承担 |
| `site/market.html` | 下线 | 依赖上述旧 assets/data，按作者 2026-11-28 决定随旧站清退；导航与页面已无引用 |
| `site/scripts/{build-data.mjs,labels.mjs}` | 删除 | 只服务于旧 assets/data 的生成，无生成对象 |
| `site/scripts/serve.mjs` | 删除 | 旧页面预览/反代工具；单文件可直接打开或用任意静态服务器 |
| `site/screenshots/` | 删除 | 旧页面历史截图（2026-11-07～11-10）；新页面证据按 PR 单独附 |

`scripts/check-site.mjs` 与 `scripts/publish-public.mjs` 已同步：不再读旧 assets/data，
`KEEP_FROM_BASE` 移除已删的 `site/data/*`；公仓快照导出时站点只随 `site/index.html` 更新。

## 5. 截图（可复现）

用 Chromium headless 按固定视口截取，不改素材、不拿设计稿冒充：

```bash
CHROME=~/.cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell
"$CHROME" --no-sandbox --disable-gpu --disable-dev-shm-usage --hide-scrollbars \
  --window-size=1440,900 --virtual-time-budget=6000 \
  --screenshot=after-desktop-1440x900.png http://127.0.0.1:8092/index.html
"$CHROME" --no-sandbox --disable-gpu --disable-dev-shm-usage --hide-scrollbars \
  --window-size=390,844 --virtual-time-budget=6000 \
  --screenshot=after-mobile-390x844.png http://127.0.0.1:8092/index.html
```

## 6. 约定

- **中英双语**由页面内联脚本切换（右上角 `中文 / EN`），默认中文。
- 公开页面**不带**内部规则、过程记录、个人绝对路径、凭据与内部 issue/PR 编号。
- 不埋点、不加载外部字体或 CDN；页面内容与 `npm run counts -- --json` 的口径冲突时，以注册表为准并回来改本页。
