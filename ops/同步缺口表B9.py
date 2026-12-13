import os, shutil, hashlib
from copy import copy
from openpyxl import load_workbook

SRC = r"C:\Users\admin\Desktop\鸿汇影项目\排期与产品\鸿汇影·未来立项排期_2026-12-13.xlsx"
BACKUPS = [
    r"D:\USB盘备份_20261211\鸿汇影\03_文档\01_排期与计划\鸿汇影·未来立项排期_2026-12-13.xlsx",
    r"D:\C盘迁移\工程归档\鸿汇影项目\鸿汇影项目\排期与产品\鸿汇影·未来立项排期_2026-12-13.xlsx",
]
ROW = [
    "B 工程化与质量",
    "B-9",
    "deviceTypes 缺 pc 声明",
    "module.json5 声明 tablet/2in1/ tv/default，设备实测 devicetype=pc；装机成功靠 pc→2in1 兼容映射",
    "形式缺口",
    "随 E3 批次重打包",
    "主线",
    "排队",
    "自测期不单独立项；一行配置加 pc，消除隐式兼容（换设备/市场审核会暴露）",
]
ROW[3] = "module.json5 声明 tablet/2in1/tv/default，设备实测 devicetype=pc；装机成功靠 pc→2in1 兼容映射"
TARGET = 14  # 与飞书一致：B-8 之后、C-1 之前

wb = load_workbook(SRC)
ws = wb["系统发展缺口"]

ids = [(r, ws.cell(row=r, column=2).value) for r in range(1, ws.max_row + 1)]
if any(v == "B-9" for _, v in ids):
    print("SKIP already has B-9")
else:
    anchor = next(r for r, v in ids if v == "B-8")
    assert anchor + 1 == TARGET, ("anchor", anchor)
    ws.insert_rows(TARGET, 1)
    for c in range(1, 10):
        src = ws.cell(row=anchor, column=c)
        dst = ws.cell(row=TARGET, column=c, value=ROW[c - 1])
        dst._style = copy(src._style)
        dst.alignment = copy(src.alignment)
    ws.row_dimensions[TARGET].height = ws.row_dimensions[anchor].height
    print("INSERTED at row", TARGET)

wb.save(SRC)
print("SAVED")

def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for ch in iter(lambda: f.read(1 << 20), b""):
            h.update(ch)
    return h.hexdigest()[:16]

print("MAIN", sha(SRC))
for b in BACKUPS:
    if not os.path.isdir(os.path.dirname(b)):
        print("DIR_MISSING", os.path.dirname(b)); continue
    shutil.copy2(SRC, b)
    print("COPIED", sha(b), b)
