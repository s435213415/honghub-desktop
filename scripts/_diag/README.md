# 一次性诊断 / 验证脚本归档

这里的脚本都是**某次排查或验收时临时写的**，跑完就归档，不再随主流程执行。
放在 `scripts\` 根目录会让「正式脚本」和「一次性脚本」混在一起，出问题时很难判断哪些能删、哪些不能动。

| 前缀 | 用途 | 例子 |
| --- | --- | --- |
| `_probe-` | 探活/探测（直播候选名、片源、空库）| `_probe-tv-cand.js` 探 19 个直播候选名 |
| `_diag-` | 定位某次问题（缓存、对比、池状态）| `_diag-cctv-token.js` |
| `_verify-` | 真浏览器/真接口验收某一版改动 | `_verify-help-sync.js` 一键求助 + 同步进度条 |
| `_apply-` | 一次性数据修正 | `_apply-domestic.js` |

约定：
- 需要长期跑的东西不要放这里，放 `scripts\` 根目录并接进 `package.json` 或计划任务。
- 归档脚本仍可直接跑：`node scripts\_diag\_probe-tv-cand.js`。移进来时已把脚本里的 `path.join(__dirname, '..')` 统一改成 `'..', '..'`（多一层目录），所以根目录定位仍然正确。
- 判断某个脚本是否还被引用：在项目根执行 `Select-String -Path *.js,*.json,scripts\*.js -Pattern <脚本名>`。
