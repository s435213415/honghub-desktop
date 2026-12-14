#!/usr/bin/env python3
"""同步本地排期表.py

用途：把飞书排期表导出为 xlsx，并同步到桌面 / D 盘 / 工程的 6 处副本。
用法：python 同步本地排期表.py

说明：2026-12-14 改写。旧版是把过期行硬编码进 xlsx 的补丁脚本（E1「未实测」、E2「未达成」等旧结论会被写回），已废弃。
      现在改为「飞书原生导出 → 内容签名比对 → 仅在内容变化时备份旧版并覆盖」，源只有飞书一处。
      比对用「单元格值签名」而不是文件字节哈希：同一份内容两次导出，xlsx 字节会因生成时间戳不同而变，字节比对会误判为有变化并重复备份。
"""

import hashlib
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile
from datetime import datetime

URL = "https://feishu.doubao.com/sheets/YI8psnbzqh32RNtQOsAcxCkOnHd"
NAME = "鸿汇影·未来立项排期_2026-12-13.xlsx"

HERE = os.path.dirname(os.path.abspath(__file__))          # ...\鸿汇影项目\工具
PROJ = os.path.dirname(HERE)                                # ...\鸿汇影项目
EXPORT = os.path.join(HERE, "_导出_" + NAME)

REQUIRED_SHEETS = ["立项排期总表", "闸门现状", "执行排班_一次性"]

TARGETS = [
    os.path.join(PROJ, "排期与产品", NAME),
    os.path.join(PROJ, "文档", "当前版本", NAME),
    os.path.join(r"D:\USB盘备份_20261211\鸿汇影\03_文档\01_排期与计划", NAME),
    os.path.join(r"D:\USB盘备份_20261211\鸿汇影\03_文档\当前版本", NAME),
    os.path.join(r"D:\USB盘备份_20261211\鸿汇影\01_源码\honghub-src\docs\当前版本", NAME),
    os.path.join(r"C:\Users\admin\WorkBuddy\2026-11-15-18-33-52\HongHub-Desktop\docs\当前版本", NAME),
]


def sha_bytes(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _xml_unescape(s):
    return (s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"')
             .replace("&apos;", "'").replace("&amp;", "&"))


def content_signature(path):
    """按「子表名 + 单元格坐标 + 值」计算内容签名，忽略样式与文件字节差异。"""
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        shared = []
        if "xl/sharedStrings.xml" in names:
            xml = z.read("xl/sharedStrings.xml").decode("utf-8", "replace")
            for si in re.findall(r"<si>(.*?)</si>", xml, re.S):
                shared.append(_xml_unescape("".join(re.findall(r"<t[^>]*>(.*?)</t>", si, re.S))))
        wb = z.read("xl/workbook.xml").decode("utf-8", "replace")
        rels = z.read("xl/_rels/workbook.xml.rels").decode("utf-8", "replace")
        relmap = {}
        for m in re.finditer(r"<Relationship\b[^>]*>", rels):
            tag = m.group(0)
            rid = re.search(r'Id="([^"]+)"', tag)
            tgt = re.search(r'Target="([^"]+)"', tag)
            if rid and tgt:
                relmap[rid.group(1)] = tgt.group(1)
        entries = re.findall(r"<sheet\b[^>]*>", wb)
        sig = hashlib.sha256()
        for ent in entries:
            nm = re.search(r'name="([^"]+)"', ent)
            rid = re.search(r'r:id="([^"]+)"', ent)
            if not (nm and rid):
                continue
            sheet_name = _xml_unescape(nm.group(1))
            target = relmap.get(rid.group(1), "")
            part = "xl/" + target.lstrip("/").replace("xl/", "")
            if part not in names:
                continue
            xml = z.read(part).decode("utf-8", "replace")
            sig.update(("S|" + sheet_name + "\n").encode("utf-8"))
            for cm in re.finditer(r"<c\b[^>]*?(?:/>|>.*?</c>)", xml, re.S):
                frag = cm.group(0)
                ref = re.search(r'r="([^"]+)"', frag)
                if not ref:
                    continue
                typ = re.search(r't="([^"]+)"', frag)
                t = typ.group(1) if typ else "n"
                if t == "s":
                    vm = re.search(r"<v>(\d+)</v>", frag)
                    val = shared[int(vm.group(1))] if vm and int(vm.group(1)) < len(shared) else ""
                elif t == "inlineStr":
                    val = _xml_unescape("".join(re.findall(r"<t[^>]*>(.*?)</t>", frag, re.S)))
                else:
                    vm = re.search(r"<v>(.*?)</v>", frag, re.S)
                    val = _xml_unescape(vm.group(1)) if vm else ""
                sig.update(("C|%s|%s\n" % (ref.group(1), val)).encode("utf-8"))
        return sig.hexdigest()


def sheets_in(path):
    with zipfile.ZipFile(path) as z:
        wb = z.read("xl/workbook.xml").decode("utf-8")
    return [_xml_unescape(n) for n in re.findall(r'<sheet[^>]*name="([^"]+)"', wb)]


def _is_xlsx(path):
    try:
        with open(path, "rb") as f:
            return f.read(2) == b"PK"
    except Exception:
        return False


def export_from_feishu(attempts=3):
    exe = shutil.which("lark-cli")
    if not exe:
        print("[FAIL] 找不到 lark-cli，请先确认它在 PATH 中")
        return False
    rel = "./" + os.path.basename(EXPORT)  # lark-cli 的 --output-path 只接受 cwd 内相对路径
    for i in range(1, attempts + 1):
        if os.path.exists(EXPORT):
            os.remove(EXPORT)
        r = subprocess.run(
            [exe, "sheets", "+workbook-export", "--url", URL, "--output-path", rel],
            cwd=HERE, capture_output=True, text=True, encoding="utf-8", errors="replace",
        )
        # 取 token 失败时 lark-cli 会把错误文本写进 output-path，必须按 PK 头校验真伪
        if r.returncode == 0 and os.path.exists(EXPORT) and _is_xlsx(EXPORT):
            return True
        msg = (r.stderr or r.stdout or "").strip()
        if not msg and os.path.exists(EXPORT) and not _is_xlsx(EXPORT):
            try:
                with open(EXPORT, "r", encoding="utf-8", errors="replace") as f:
                    msg = f.read().strip()
            except Exception:
                pass
        if os.path.exists(EXPORT) and not _is_xlsx(EXPORT):
            os.remove(EXPORT)
        print("[重试 %d/%d] 导出失败：%s" % (i, attempts, msg.replace("\n", " ")[:300]))
        if i < attempts:
            time.sleep(3)
    return False


def main():
    print("== 同步本地排期表 ==")
    print("源：飞书工作簿（唯一真源）")

    if not export_from_feishu():
        sys.exit(1)

    sheets = sheets_in(EXPORT)
    missing = [s for s in REQUIRED_SHEETS if s not in sheets]
    if missing:
        print("[FAIL] 导出缺少关键子表：", "、".join(missing))
        print("        实际子表：", "、".join(sheets))
        sys.exit(1)
    print("子表校验通过（%d 张）：%s" % (len(sheets), "、".join(sheets)))

    sig_new = content_signature(EXPORT)
    print("内容签名：%s    体积：%.1f KB" % (sig_new[:12], os.path.getsize(EXPORT) / 1024))

    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    changed = 0

    # 现状快照：只统计目录存在的目标
    states = {}
    for t in TARGETS:
        if not os.path.isdir(os.path.dirname(t)):
            continue
        if os.path.exists(t):
            states[t] = (content_signature(t), sha_bytes(t))
        else:
            states[t] = (None, None)

    # 六处内容都与飞书一致、且字节彼此相同时，才算「无事可做」
    all_same_content = all(
        states[t][0] == sig_new for t in states
    )
    if all_same_content and len({states[t][1] for t in states}) == 1:
        print("== 完成：0 处更新（六处内容与字节均已一致）==")
        os.remove(EXPORT)
        return

    # 选基准字节：内容都对但字节不统一时，用「排期与产品」那份统一；否则用本次导出
    if all_same_content:
        base_path = TARGETS[0]
        print("  内容一致、字节不统一 → 以「排期与产品」副本为基准字节统一")
    else:
        base_path = EXPORT
        print("  以本次飞书导出为基准字节")
    base_bin = sha_bytes(base_path)

    for t in TARGETS:
        d = os.path.dirname(t)
        if not os.path.isdir(d):
            print("  [跳过] 目录不存在：%s" % d)
            continue
        if os.path.exists(t):
            if sha_bytes(t) == base_bin:
                print("  [已是最新] %s" % t)
                continue
            if content_signature(t) != sig_new:
                bak = os.path.join(d, "_bak-%s_%s" % (stamp, NAME))
                shutil.copy2(t, bak)
                print("  [备份旧版] %s" % os.path.basename(bak))
            else:
                print("  [内容一致·统一字节] %s" % t)
        shutil.copy2(base_path, t)
        ok = content_signature(t) == sig_new and sha_bytes(t) == base_bin
        print("  [%s] %s" % ("写入" if ok else "校验失败", t))
        changed += 1

    if base_path == EXPORT:
        os.remove(EXPORT)
    print("== 完成：更新 %d 处 ==" % changed)


if __name__ == "__main__":
    main()
