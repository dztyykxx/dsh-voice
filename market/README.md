# 插件市场上架材料

目标目录：[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)。它同时驱动 dshmarket 和官方 Discover 的索引源。

## 当前状态

- [x] 公开 GitHub 仓库
- [x] `package.json` 声明 `dsh.bundle.patch`
- [x] 仓库添加 `dsh-plugin` topic
- [x] MIT `LICENSE`
- [x] 市场条目草稿 `market/dztyykxx__dsh-voice.yml`
- [x] 截图映射 `screenshots.json`
- [ ] 仓库创建满 24 小时（2026-12-16 18:33 +08:00 后）
- [ ] 提交 awesome-dsh-plugin PR

## 提交步骤

1. Fork `awesome-dsh-plugin/awesome-dsh-plugin`。
2. 新建分支，只添加一个文件：`data/plugins/dztyykxx__dsh-voice.yml`，内容复制本目录的 YAML。
3. 可选自检：`npm ci && node scripts/generate-readme.mjs`。
4. 向 `awesome-dsh-plugin` 的 `main` 开 PR，标题写 `Add dztyykxx/dsh-voice`。
5. 等 CI 和维护者审核；合并后 dshmarket 通常一天内刷新。

## 备注

- 当前包名 `@local/dsh-voice` 适合 GitHub 源安装；若要 npm 一键安装，需要另开分支改成公开包名并同步 `cordis.patch.yml` 与 `client.js` 的注册 id。
- 当前 Release 资产是 `.zip`，不是市场 `tarball` 字段要求的 `.tgz`；不填 `tarball` 时市场会回退到 GitHub 源安装。
