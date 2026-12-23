# 鸿汇影 · 维护规则（最小集）

> 这份文件是给 AI 助手和接手的人看的，不需要人脑记。
> 冲突时以本文件为准。

## 1. 自检 / 告警准入（最高优先级）

`boot-check.js` 里任何一条 `add('warn', ...)` 或 `add('block', ...)`，必须同时具备三样：

1. **判据代码位置**（哪个函数、哪几行）
2. **干净系统上的预期结果**（干净装机上它该不该命中）
3. **一个证明它该报警的反例**（存在某种配置下功能真的坏掉）

三样缺一，不许加。判断不了就先 `add('info', ...)`。

### 外部依赖类判据必须解耦

凡是判断「系统里有没有某个 DLL / 组件 / 运行库」的判据：

- **探测值照常算**，写进 `facts`，进诊断报告文本（排障要用）
- **是否报警由独立字段 `required` 决定**，`required: false` 时任何界面都不得标红、不得计数
- 禁止只凭「System32 里没这个文件」就 `add('warn', ...)`

反例（2026-12-18 已修）：VC++ 运行库判据。本程序纯 JS + Electron，包内 `.node` 原生模块 0 个，二进制引用命中 0，但干净 Win11 默认不带那三个 DLL，于是每台新客户机首启必报红条 —— 100% 误报。

## 2. 误报处置五步

1. **定性**：把判据人为改成「通过」，功能是否照旧？照旧=误报（改代码），异常=真故障（修环境）
2. **分类**：真故障 / 误报（判据退出 items，报告保留）/ 弱判据（降 info，不染色）/ 文案错（只改文案）
3. **解耦**：加 `required` 字段，别删判据
4. **验证三步**：正向（judge 命中时 verdict 正确）、反例（别的判据没被误伤）、端到端（干净机装新包看界面）
5. **选通道**：见第 4 节

## 3. 验收标准

客户版验收在 Hyper-V 虚拟机 `HongHub-客户验收` 跑，四层：

| 层 | 判据 |
|---|---|
| 装机 | 装到 `%LOCALAPPDATA%\Programs\honghub-desktop`，不需管理员 |
| 启动 | 版本号、频道数、源清单版本正确 |
| 播放 | 点频道出画面且进度推进（不是静帧） |
| 上报 | 问题中心显示「成功」且累计条数增长 |

**虚拟机只验「能不能播」，不验「卡不卡」**。无 GPU 加速下 105 秒只推进 9 秒属正常，流畅度回真机。

后台操作三件套（已验证可用）：
- 读屏用 `PrintWindow`，不抢前台焦点
- 注入键盘前先杀 `ctfmon` / `ChsIME` / `TextInputHost`，否则微软拼音会吃空格、把字母转汉字
- 需要多步操作时，把逻辑做成 guest 内脚本，宿主只注入一次命令名

## 4. 发布通道

| 改了什么 | 走哪条 |
|---|---|
| 只有前端 JS（`app/kh-*.js`） | 热补丁（验签后 `new Function` 执行），能即时止血已装机器 |
| 主进程 / 判据（`boot-check.js`、`electron-main.js`） | 只能出包，热补丁覆盖不到 |

客户已装一批又等不了出包时：**前端热补丁先止血，根因随下个版本正本清源**。不要把 BUG 小修包装成大版本。

## 5. 命令

```
npm run gate     # 出包前门禁：单测 + 静态检查 + 版本一致性 + 告警证据
npm run doctor   # 环境体检
npm run pack     # 出包（不递增版本）
```

## 6. 定位顺序

装不上 → 启动不了 → 播不了 → 卡/找不着片，**从下往上逐层排除**，不要从现象倒推原因。

每一层都有唯一判据（见第 3 节表格），客户侧只需一句话：「设置页点『复制现场』发我」。

## 7. 出包/发版前必跑的四条机器检查

这四条都是 2026-12-20 真踩过的坑，已写成脚本，**不要靠人眼**：

```
node scripts/maintain-check.js        # 全量维护巡检（结果同时进 /admin 看板）
node scripts/maintain-check.js --json # 机器可读
```

判定口径：

1. **公网目录必须放客户版**。`dist/public/honghub/<ver>/desktop-setup.exe` 若被开发端包（体积 130 MB 档）覆盖，客户会装到带 `/admin` 的包。判据：体积与 sha256 必须等于 `release.json` 的 desktop 条目。
2. **`dist/remote-manifest.json` 必须与最终产物同步**。5/8 客户版体积变小时清单不会自动回写，客户机按清单校验会报「体积不符」拒绝安装。`scripts/oneclick-release.js` 的 `refreshManifestDesktop()` 已修，但仍以巡检结果为准。
3. **`server/public-endpoint.json` 的指针必须是当前版本**，不能还指上一版目录。
4. **中枢必须活着且能自愈**：`HongHub-Hub-Guard` 计划任务每 5 分钟检查 8787，端口无监听或 `/health` 不通就重新拉起（`scripts/hub-guard.ps1`）。开发机关机/重启后客户仍能更新，靠的就是它。

另两条预算线：

- **HAP > 12 MB 即视为超预算**（内置片库分集已占大头），超了先拆包再出。
- **C 盘 < 20 GB 先清再出包**，否则打包与客户下载会中途失败。

## 8. 客户端界面文案的坑

- 开鸿 ArkWeb 在「静音起播 → 换源/切前后台」时必然抛 `The play() request was interrupted by a call to pause()`。这是正常时序告警，`app/index.html` 的 `unhandledrejection` 已过滤，**不要当 bug 再修一次**，更不要为此改播放状态机。
- 运维看板上报里出现英文（UA / `Win32` / `probably` / `fragLoadTimeOut`）是**展示层**问题，`server.js` 里有 `zhUA/zhPlatform/zhArch/zhModel/zhCodec/zhVer/zhKind/zhCode` 一组映射，加新字段时同步补映射，不要改数据本身（排查要看原始值）。
- 开鸿系统级权限弹窗（通知/存储）对 `uinput -T` 注入点击不响应，用返回键关闭即可，这不是安装包问题。
## 9. 播放链路维护规则（1.7.185 起）

- **动画/短剧拼接点丢音先查断点**：采集源常把多段片源用 `#EXT-X-DISCONTINUITY` 硬拼，hls.js/MSE 在断点处会静音 1~2 秒。处理入口在 `server/hls-proxy.js` + `server/hls-ts-normalize.js`：点播未加密 TS 多断点清单由代理把各分片 PTS/DTS/PCR 平移到按 EXTINF 累计的连续时间轴，并去掉断点标记。不要先怀疑声卡/Realtek 音效，也不要用全局降音量掩盖。
- **音频归一锚点用最小 DTS**：视频有 B 帧时 DTS 比 PTS 早约 40ms，以最小 DTS 对齐累计起点，避免首片 DTS 回绕；段内音画偏移保持不变。
- **代理故障分类**：播放器只在 `transport`（请求未到达代理，status 0）时才切直连/标记代理不可达；`source`（源站 404/超时/不是 m3u8）和 `ctx`（清单上下文已失效）不得关闭代理。`ctx` 最多原地重载 2 次续播。
- **超时对齐**：代理 `MANIFEST_TIMEOUT=11000` / `SEG_TIMEOUT=12000`，播放器 `manifest/levelLoadingTimeOut>=12000` / `fragLoadingTimeOut>=14000`，客户端必须晚于代理超时；`lowLatencyMode=false`，`maxMaxBufferLength<=180`。
- **缓存保护**：代理缓存淘汰只按分片淘汰，保护当前清单最近分片；清单 10 分钟过期后清理。直播清单按稳定分片 URL 合并刷新，`/api/hseg` 优先用 `s=<b64url>` 而不是易漂移的索引 `i`。
- **口令与 SSRF**：新客户端用 `X-KH-Access-Token` 请求头，不把 token 拼进 `/api/hlsp` / `/api/hseg` URL；仅保留旧客户端 `?token=` 兼容。代理只允许公网地址，回环来源（本机）才允许回环源；重定向最多 5 次，跨域剥离 Cookie/Authorization。
- **音量与音频监测**：`KH_AUDIO_HEADROOM=0.68`，WebAudio 图内增益 0.85；响度均衡 compress 参数保持温和（threshold -14/knee 20/ratio 2.5），末端限幅 -1.5dB。音频解码字节每 2 秒监测，连续 8 秒不增长且缓冲领先≥3 秒才上报 `AUDIO-STALL`/`NO-AUDIO`，直播排除；观察体验版误报率再调阈值。
- **回退与恢复**：内存/错误/卡顿降档记录 `__khAutoCap`，压力恢复或 30 秒后缓冲充足逐档恢复；`khRestoreQuality` 时清理降档状态。
- **回归测试**：`scripts/test/hls-proxy-test.js` 已随 `npm run gate` 自动执行（覆盖断点移除、PTS/DTS 连续、Content-Type、多音轨子清单、token 不入 URL）。改动代理或播放器后必须先过 `npm run gate`，再用真实多断点动画源抽测代理输出。
- **已知低风险**：源分片在断点处本身可能有约 0.04 秒时间重叠，需真机听感确认；hls.js 已升到 1.7.5，修改播放器配置或出 HAP 前需在开鸿 ArkWeb 真机确认可加载。


## 10. 工具链 1.7.185 升级备忘

- 依赖：Electron 45.8.2、electron-builder 26.18.0、playwright-core 1.66.1；内嵌 hls.js 1.7.5（`app/lib/hls.min.js` 与开鸿 rawfile 同步，`scripts/test/hls-lib-test.js` 校验版本与副本一致）。
- electron-builder 26 不再带 `node_modules/7zip-bin`，7za 在 `%LOCALAPPDATA%\electron-builder\Cache\7zip@*\...\bin\7za.exe`；统一用 `scripts/lib/seven.js` 定位，不要再写死旧路径。
- 7za 24 对绝对路径会把目录内容平铺到 zip 根；打免安装包必须切到父目录传目录名（`cwd + path.basename`），保证 zip 顶层目录存在。

## 11. 片库数据口径（1.7.196 起）

- **seed 与全库的关系**：`harmony/.../www` 与 HAP 内置的 seed 是**离线兜底**，不是主库。口径：seed 只保证「新机断网也有片可看」，每类上限 800 条、优先放高热度整剧；主库（`server/data/vod.jsonl`）才是完整片单，条数不设上限。任何时候都不要为了压 HAP 体积去删主库条目，也不要为了 seed 好看去改主库排序——两者独立维护。
- **入库口径**：一条记录 = 一部片（剧集按片名+年份合并，分集挂在 `eps` 上）。同一部片跨站有多路源时合并成多 source，不复制成多条记录，否则分类计数和「约 N 部」会虚高。
- **分集口径**：`eps` 只增不减；站点截断（`STATION_CAP=300`）视为不可信，本地已到上限的放行重采（`atLocalCap`）。`partial=true` 表示声明集数和实际可播集数不自洽（如标 40 集其实 1 集），前端要提示「实际 N 集」，不能直接按声明集数展示。
- **页面源抓取**：只采元数据（片名/年份/分类/演员/导演/分集清单），不落直链——直链 1 小时过期。播放靠跨站换源。站点 403/429 退避 10 分钟，死镜像黑名单 30 分钟，连续 2 轮零产出自停，都要在运维面板可见，不许静默降级。
- **体检报告**：`server/data/片库体检报告.txt` 是人读版，运维面板「查看体检报告全文」直接读它；死链率是结论，具体死链清单才是能动手的线索，两者都要保留。
- **性能护栏**：`readAll()` 全量解析超过 1500ms 会在日志告警。25259 条实测 857ms，过线就该切分片（按月分片 + 索引，属独立改造，需单独一轮验证后再上，不要在出包前临时动数据结构）。
