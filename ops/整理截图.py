import os, shutil, io, json

ROOT = r"C:\Users\admin\Desktop\鸿汇影项目"
SRC_DIR = os.path.join(ROOT, "_真机截图")
DST = os.path.join(ROOT, "截图")
os.makedirs(DST, exist_ok=True)

moves = []   # (src, dst_name)

# 1) 根目录散落的 _真机截图_*.jpeg
for fn in os.listdir(ROOT):
    if fn.startswith("_真机截图") and fn.lower().endswith((".jpeg", ".jpg", ".png")):
        base = fn[len("_真机截图"):].lstrip("_")
        new = "1213_" + base
        moves.append((os.path.join(ROOT, fn), new))

# 2) _真机截图 文件夹
if os.path.isdir(SRC_DIR):
    for fn in os.listdir(SRC_DIR):
        p = os.path.join(SRC_DIR, fn)
        if not os.path.isfile(p) or not fn.lower().endswith((".jpeg", ".jpg", ".png")):
            continue
        stem, ext = os.path.splitext(fn)
        if stem.startswith("部署_"):
            stem = "部署_" + stem[len("部署_1213_"):] if stem.startswith("部署_1213_") else stem
        elif stem.startswith("_帧"):
            stem = "帧" + stem[2:]
        elif stem.startswith("_回归_"):
            stem = "回归" + stem[len("_回归_"):]
        elif stem.startswith("_当前"):
            stem = "当前"
        elif stem.startswith("卡死_"):
            stem = "卡死" + stem[len("卡死_"):]
        if stem.startswith("1213_"):
            new = stem + ext
        else:
            new = "1213_" + stem + ext
        moves.append((p, new))

done, skip = 0, []
for src, name in moves:
    dst = os.path.join(DST, name)
    if os.path.abspath(src) == os.path.abspath(dst):
        continue
    if os.path.exists(dst):
        # 同名不覆盖：加序号
        stem, ext = os.path.splitext(name)
        i = 2
        while os.path.exists(os.path.join(DST, "%s_%d%s" % (stem, i, ext))):
            i += 1
        dst = os.path.join(DST, "%s_%d%s" % (stem, i, ext))
    shutil.move(src, dst)
    done += 1

# 3) 清掉空目录
if os.path.isdir(SRC_DIR) and not os.listdir(SRC_DIR):
    os.rmdir(SRC_DIR)

files = sorted(os.listdir(DST))
print("移入", done, "张；截图目录现有", len(files), "个文件")
for f in files:
    print("  ", f)
