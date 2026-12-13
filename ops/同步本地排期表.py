import sys, os, shutil, hashlib
from copy import copy
from openpyxl import load_workbook

SRC = r"C:\Users\admin\Desktop\鸿汇影项目\排期与产品\鸿汇影·未来立项排期_2026-12-13.xlsx"
BACKUPS = [
    r"D:\USB盘备份_20261211\鸿汇影\03_文档\01_排期与计划\鸿汇影·未来立项排期_2026-12-13.xlsx",
    r"D:\C盘迁移\工程归档\鸿汇影项目\鸿汇影项目\排期与产品\鸿汇影·未来立项排期_2026-12-13.xlsx",
]

ROWS = [
    ["【新增】对外分发出口闸 — 六条全绿才允许外发",
     "六条全绿之前一律不外发：不做 /pair 配对链接、不开自动更新、不清理商店版、不接第二个人",
     "自用测试中（2026-12-13 起）",
     "自测工具：鸿汇影项目\\工具\\自测-启动中枢.ps1、自测-部署设备.ps1",
     "仅本人设备自测"],
    ["E1 播放主线稳",
     "真机连续看片 ≥30 分钟不崩、不白屏、不卡死；中途切清晰度 1 次、拖进度 2 次",
     "未实测",
     "com.honghub.harmony 已装机启动、无白屏、UI 完整渲染；一键部署脚本可复现，30 分钟连播尚未做",
     "进入下一轮真机功能验证"],
    ["E2 配置零手输",
     "新设备装上即可用，不要求用户手输 IP 与口令",
     "未达成（现为手填地址＋口令）",
     "客户端设置页需手填「中枢地址」「局域网访问口令」；真机上拼音输入法会把 http:// 转成中文，键盘弹起还会顶偏按钮",
     "允许给第二个人装机"],
    ["E3 版本号唯一",
     "关于页、UA、package.json 三处版本号一致",
     "未达成（三处不一致）",
     "关于页 v1.7.116（版号 1000235）、UA 自称 v1.7.121-desktop、package.json 为 1.7.121",
     "允许对外出现版本号"],
    ["E4 更新可自证",
     "设备端能自己发现新版并安装成功",
     "未达成",
     "manifest.json 中 hapAutoInstall=false；/api/releases 未接入客户端流程，现在只能手动 hdc 装包",
     "允许对外说「有新版本」"],
    ["E5 报错能自证",
     "出错时给出具体原因，而不是「重试 2 次仍失败」",
     "未达成",
     "app/kh-p2.js 的 khP2Retry 把真实原因收进 err.attempts 未透出；本次真机联调就是被这条挡住定位",
     "允许让非本人排查问题"],
    ["E6 环境可重建",
     "换一台电脑能照文档从零装出同版本包",
     "部分通过",
     "node 22.23 / python 3.13 / SDK 26.0.1 齐备，文档在；未实跑从零重建，ffmpeg、ffprobe 仍未入 PATH",
     "允许交付源码或工程"],
]

if not os.path.exists(SRC):
    print("MISSING", SRC); sys.exit(1)

wb = load_workbook(SRC)
if "闸门现状" not in wb.sheetnames:
    print("NO SHEET 闸门现状", wb.sheetnames); sys.exit(1)
ws = wb["闸门现状"]

# 幂等：已写过出口闸就不重复追加
already = any((ws.cell(row=r, column=1).value or "").__str__().startswith("E1 ") for r in range(1, ws.max_row + 1))
if already:
    print("SKIP already synced")
else:
    last = 0
    for r in range(1, ws.max_row + 1):
        if ws.cell(row=r, column=1).value not in (None, ""):
            last = r
    style_src = last  # 以最后一条已有闸门行为样式模板
    start = last + 1
    for i, row in enumerate(ROWS):
        r = start + i
        for c, val in enumerate(row, start=1):
            cell = ws.cell(row=r, column=c, value=val)
            src = ws.cell(row=style_src, column=c)
            cell._style = copy(src._style)
            if src.has_style:
                cell.alignment = copy(src.alignment)
        ws.row_dimensions[r].height = None
    # 分区标题行加粗
    for c in range(1, 6):
        cell = ws.cell(row=start, column=c)
        f = copy(cell.font)
        f.bold = True
        cell.font = f
    print("WROTE rows", start, "-", start + len(ROWS) - 1, "style_from", style_src)

wb.save(SRC)
print("SAVED", SRC)

def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]

print("MAIN", sha(SRC))
for b in BACKUPS:
    d = os.path.dirname(b)
    if not os.path.exists(d):
        print("BACKUP_DIR_MISSING", d); continue
    shutil.copy2(SRC, b)
    print("COPIED", b, sha(b))
