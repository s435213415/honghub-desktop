鸿媒体骨架 · 说明（2026-11-27）
================================

doctor.js —— 一键自检（新工程排期 N10）
  四项：ffprobe / 两张底表（设备能力表、格式兼容表）/ 输出目录可写 / 磁盘余量
  退出码 0 全绿 / 1 有注意项 / 2 有缺项
  现状：ffprobe 已就位（HongHubTools\ffmpeg），底表两子表在，输出目录可写，C 盘余 120.6 GB → 只剩「底表实测」一项注意（要设备）。

decide-core.js —— 决策内核（S2 probe + S3 decide + N4 可复现 + N5 保守降级 + N8 remux 优先）
  probe(file)  ffprobe → 统一参数对象（容器/编码/ profile / 像素格式 / 分辨率 / 码率 / 音频 / 字幕轨数）；mkv 流级码率缺失时退到封装级并标 vbitrateFrom
  loadTable(f) 读设备能力表 JSON，带 sha256 版本 hash；missing / unreadable / corrupt / bad-schema 四种失败都如实返回
  decide(p, cap) 六条规则 R1 容器 R2 视频编码 R3 码率 R4 分辨率 R5 音频 R6 字幕
    全过 → playable；只有 R1/R6 不过 → remux（只换封装，画质不变）；R2–R5 任一不过 → transcode；探测失败 → unsupported
    每条结论带 tableId + tableHash + 每条规则的 expected/got，半年后能查「当初为什么这么判」
  表缺失/损坏 → 自动退 FALLBACK 保守档（mp4 + h264 Baseline/Main + 1080p + 8Mbps + aac），结果 assumed=true，并打印原因
  实测（样本由 ffmpeg 现生成）：
    本机桌面表：h264/Main mp4 → 可播；h264/High mp4 → 可播；h264/Main mkv → 可播；mpeg4 avi → 需转码（vcodec）
    开鸿备机表：h264/Main mp4 → 可播；h264/Main mkv → 换封装；h264/High mp4 → 需转码（profile）
    表缺失 / 表损坏 → 保守档结论 + assumed 标记，不崩不猜

tables/
  device-capabilities.json   本机 Windows 11（按格式兼容表 2026-11-27 口径填；HEVC/AV1 故意不列 → 命中即判转码）
  device-kaihong-box.json    开鸿备机 KaihongOS 6.1.0（只有 MP4 一条实测；measured=pending，接设备后逐条改）

用法：
  node doctor.js
  node decide-core.js "D:\片\某.mkv" "D:\片\某.mp4"                      （默认对本机桌面表）
  node decide-core.js "D:\片\某.mkv" --cap tables\device-kaihong-box.json  （对备机）
  node decide-core.js "D:\片\某.mkv" --json                                 （输出完整 probe + decision）

工具链位置：C:\Users\admin\HongHubTools\ffmpeg\ffprobe.exe（2023-02-13 gyan.dev 构建）/ ffmpeg.exe（2018 版，仅够生成测试样本，正式转码前要换新）

没做：S4 转码队列、S5 verify、S6 壳；N1 设备自测 / N3 样本归档 / N6 预算闸 等 N 系列；两张表的实测数据（等设备）。
