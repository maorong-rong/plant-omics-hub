# PlantOmics Hub 更新日志

首页显示最近一条更新。`#updates` 显示全部记录，`#updates/hub` 和 `#updates/db` 可分别打开产品和数据库记录。英文入口使用 `#en/updates`。页面读取 HTML 中的快照，双击本地文件也能查看。

## 同步

从仓库根目录执行，使用 Node.js 22 和可读公仓的 GitHub CLI。

```sh
node site/sync-updates.mjs
node --test site/sync-updates.test.mjs
```

- 产品更新通过 `gh api` 读取公开仓库 main 的新增提交标题，按提交 SHA 去重，附上原提交链接。初始基准来自 `changes.json` 的 since。纯日志刷新提交的标题以 `site(log):` 开头，防止下一次同步又生成一条日志。不要将未公开的内容写进公仓。
- 重要版本在 `changes.json` 的 notes 追加一条记录，包含唯一 id、日期 date、title、summary、enTitle、enSummary。已知完整提交 SHA 时填入可选 sha，替换同一提交的自动标题。这样用户能看到功能变化和使用方法。未翻译的标题按原文显示。
- PlantOmicsDB 通过公开的 `/api/v1/changelog` 分页读取。首次只保留最新公告日期的记录，后续按公告 ID 更新和去重。只保存编号、日期、版本、标题与摘要。上游目前使用 HTTP，脚本不带凭据，禁止跟随重定向，不加载 Markdown、人员字段或远程脚本。请在发布前复核内容。中文译文按公告 ID 与英文标题、摘要精确匹配。原文变更后回退到原文。
- `--database-only` 跳过 GitHub 检查。`--watch` 启动后先同步一次，随后每小时再执行一次，退出进程即停止。请在独立的站点输出副本运行，勿覆盖正在编辑的 HTML。
- 同步失败时保留受影响通道的上次记录；单次运行会返回非零状态。数据库时间只在实际读取成功后更新。发布前复查差异，再将更新的 `site/index.html` 放入常规网站发布流程。

脚本只更新相邻的 `index.html`，不会自行推送、部署、创建定时任务或修改已安装的程序。后续导出快照时请保留本目录的日志文件和 HTML 内的 `update-feed`。静态页面需要重新生成并发布才能显示新内容。

