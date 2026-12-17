鸿媒体骨架 · 说明（2026-11-27）
================================

doctor.js —— 一键自检（新工程排期 N10）
  检查项：ffprobe / 两张底表（设备能力表、格式兼容表）/ 两张能力表 JSON 实测状态 / 输出目录可写 / 磁盘余量
  退出码 0 全绿 / 1 有注意项 / 2 有缺项
  现状：ffprobe 已就位（HongHubTools\ffmpeg），底表两子表在，输出目录可写，C 盘余 48 GB；两张能力表 JSON 已按 2026-12-17 实测更新，doctor 会读取 measured/条目数并判定实测状态 → 当前全绿（exit 0）。

transcode-queue.js —— 转码队列（S4，2026-12-17 新增）
  消费 decide 结论：playable 跳过；remux 只换封装（-c copy → mp4）；transcode 转 H.264/Main + yuv420p + AAC 的 mp4
  字幕（R6，2026-12-17 补）：remux/transcode 均映射 0:s? 并统一转 mov_text 封进 MP4；源无字幕时不生成字幕轨
  队列状态落盘 queue-state.json（原子写），支持中断恢复（running→pending）、失败重试（maxAttempts，默认 2）、并发 consumer、超限缩放
  实测（2026-12-17，见 docs/转码队列实测_2026-12-17.json）：
    Windows 表：9 样本 → skipped 6 / done 3（TS→remux mp4，HEVC、AVI→H.264/Main/AAC）
    开鸿表：9 样本 → skipped 5 / done 4（AV1 WebM、HEVC、AVI→H.264/Main/AAC，TS→remux mp4）
    故障注入：ffmpeg 缺失连败 2 次→failed（exit 2）；同状态换回正常 ffmpeg 重跑自动重新入队→done

verify.js —— 产物校验（S5，2026-12-17 新增）
  对 S4 产物复检：存在/非空 → ffprobe 可读 → 按目标设备表 decide=playable → mp4/h264/有音频 → 时长≈源时长（±max(0.5s,10%)）→ 源有字幕时字幕轨需保留（F9）
  实测（2026-12-17，见 docs/转码产物校验_2026-12-17.json）：
    Windows 3/3 通过；开鸿 4/4 通过；反例 HEVC 源文件 / 不存在文件均判失败（exit 2）
    Windows Edge 起播 3/3 通过；开鸿浏览器起播 4/4 通过（均 loadeddata + played + 160x90）

shell.js —— 播放壳（S6，2026-12-17 新增，最小可跑链路）
  源文件 → decide-core 判定 → 可播直接放；需 remux/transcode 走 S4 队列 → S5 verify → 本机 HTTP 播放页（/ + /media Range + /api/state + /health + /subtitles）
  字幕：产物有字幕轨时自动抽 WebVTT 到 /subtitles 并用 <track default> 挂到播放器（2026-12-17 实测 2 cues 正常显示）
  默认只监听 127.0.0.1，不接正式发版链；页面显示判定、六条规则、队列表态、校验结果与实际播放器
  实测（2026-12-17，见 docs/播放壳实测_2026-12-17.json 与 docs/字幕链路实测_2026-12-17.json）：基础 4/4 通过；字幕 remux + 字幕 transcode 2/2 通过；Edge 页面起播均 160x90；/media Range 206 正常

decide-core.js —— 决策内核（S2 probe + S3 decide + N4 可复现 + N5 保守降级 + N8 remux 优先）
  probe(file)  ffprobe → 统一参数对象（容器/编码/ profile / 像素格式 / 分辨率 / 码率 / 音频 / 字幕轨数）；mkv 流级码率缺失时退到封装级并标 vbitrateFrom
  loadTable(f) 读设备能力表 JSON，带 sha256 版本 hash；missing / unreadable / corrupt / bad-schema 四种失败都如实返回
  decide(p, cap) 六条规则 R1 容器 R2 视频编码 R3 码率 R4 分辨率 R5 音频 R6 字幕
    全过 → playable；只有 R1/R6 不过 → remux（只换封装，画质不变）；R2–R5 任一不过 → transcode；探测失败 → unsupported
    每条结论带 tableId + tableHash + 每条规则的 expected/got，半年后能查「当初为什么这么判」
  表缺失/损坏 → 自动退 FALLBACK 保守档（mp4 + h264 Baseline/Main + 1080p + 8Mbps + aac），结果 assumed=true，并打印原因
  实测（2026-12-17 两端样本 + 浏览器起播，见 docs/视频兼容实测_2026-12-17.json）：
    本机桌面表：MP4/MKV(H.264)、WebM(VP9/AV1) → 可播；TS → 换封装（R1）；HEVC → 转码（R2）；AVI/MPEG-4 → 转码（R1+R2）
    开鸿备机表：MP4/MKV(H.264)、WebM(VP9) → 可播；WebM(AV1) → 转码（R2）；HEVC → 转码（R2）；TS → 换封装（R1）；AVI/MPEG-4 → 转码（R1+R2+R5）
    表缺失 / 表损坏 → 保守档结论 + assumed 标记，不崩不猜
  修正：probe 曾把 ffprobe format_name=matroska,webm 的 webm 误归成 mkv；已按扩展名区分 webm/mkv。

tables/
  device-capabilities.json   本机 Windows 11（2026-12-17 实测更新：MP4/MKV/WebM=ok，TS/AVI=fail，HEVC 不列入，AV1 实测可播）
  device-kaihong-box.json    开鸿备机 KaihongOS 6.1.0（2026-12-17 实测更新：MP4/MKV/WebM=ok，H.264 全档+VP9=ok，AV1/HEVC/TS/AVI 不列入容器或编码）

用法：
  node doctor.js
  node decide-core.js "D:\片\某.mkv" "D:\片\某.mp4"                      （默认对本机桌面表）
  node decide-core.js "D:\片\某.mkv" --cap tables\device-kaihong-box.json  （对备机）
  node decide-core.js "D:\片\某.mkv" --json                                 （输出完整 probe + decision）
  node transcode-queue.js "D:\片\某.mkv" --out D:\临时\转码 --cap tables\device-capabilities.json
  node transcode-queue.js "D:\片\某.mkv" --out D:\临时\转码 --dry-run       （只入队并打印 ffmpeg 命令）
  node verify.js --state D:\临时\转码\queue-state.json --cap tables\device-capabilities.json
  node shell.js --file "D:\片\某.mkv" --cap tables\device-capabilities.json --out D:\临时\转码

工具链位置：C:\Users\admin\HongHubTools\ffmpeg\ffprobe.exe（2023-02-13 gyan.dev 构建）/ ffmpeg.exe（2018 版，仅够生成测试样本，正式转码前要换新）

没做：N1 设备自测 / N3 样本归档 / N6 预算闸 等 N 系列；正式发版接入。
