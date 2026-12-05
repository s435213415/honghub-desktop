#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""鸿汇影 CI 种子包：把被 gitignore 的签名材料 / 已签 HAP 安全注入 Runner。

背景：dist/、*.hap、*.p12、*.p7b 全部被 .gitignore 排除，fresh Runner 上
scripts/doctor.js 与 build-exe.js 会因为「产物 / 签名材料缺失」直接失败。
本脚本把必需材料打成私有 Release 资产（URL + Token 作为 GitHub Secrets），
CI 下载后按白名单解包，不让二进制进 Secret（GitHub Secret 单条上限 64 KB）。

用法（工程根执行）：
  python scripts/ci-seed.py --pack   --profile=reuse --out <zip>
  python scripts/ci-seed.py --restore --file <zip>
  python scripts/ci-seed.py --check

安全约束：路径白名单、拒绝 zip-slip、可选 SHA256 完整性校验；永不打印密钥内容。
"""
import argparse
import datetime
import hashlib
import json
import os
import sys
import zipfile

# Windows Runner 默认控制台编码 cp1252，中文日志会抛 UnicodeEncodeError。
# 统一切 UTF-8，保证 --pack / --restore / --check 跨平台可用。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
MANIFEST = "ci-seed-manifest.json"
SCHEMA = 1

# 复用模式：沿用已签 HAP，只出 Windows 包（不需要 OH SDK / 签名口令）
# 安全约束：CI 种子会作为 GitHub Release 资产分发；仓库为 public，资产无法设为私有。
# 因此禁止把任何 .p12 私钥打进种子——reuse 模式不重签 HAP，doctor 预检也把
# 自持密钥降级为 SKIP（official 链走 SDK 公开物料）。只保留公钥证书 ca.cer。
REUSE_FILES = [
    "dist/release.json",
    "dist/.hap-build.json",
    "dist/honghub-harmony.hap",
    "dist/HongHubMovie.hap",
    "harmony/signing/keys/sign-keys/ca.cer",
]

# 全量模式：额外带未签名壳包 + 官方链物料，CI 内按 official 链重签 HAP
FULL_EXTRA_FILES = [
    "harmony/signing/entry-default-unsigned.hap",
    "harmony/signing/keys-official/app-chain.pem",
    "harmony/signing/keys-official/profile-release.p7b",
    "harmony/signing/keys-official/profile-release-dev.p7b",
    "harmony/signing/keys-official/profile-release-store.p7b",
]

SDK_NAMES = [
    "hap-sign-tool.jar",
    "OpenHarmony.p12",
    "UnsgnedReleasedProfileTemplate.json",
    "OpenHarmonyProfileRelease.pem",
    "UnsgnedDebugProfileTemplate.json",
    "OpenHarmonyProfileDebug.pem",
]


def say(msg):
    print(msg, flush=True)


def fail(msg):
    print("[CI 种子失败] " + msg, file=sys.stderr, flush=True)
    sys.exit(1)


def sdk_lib_dir():
    """找本机 command-line-tools 的 toolchains/lib（只用于 --pack）。"""
    home = os.path.expanduser("~")
    bases = [
        os.environ.get("OH_SDK_HOME", ""),
        os.path.join(home, "Desktop", "软件开发工具", "command-line-tools"),
        os.path.join(home, "Desktop", "command-line-tools"),
        os.path.join(home, "command-line-tools"),
        "/opt/ohos/command-line-tools",
    ]
    for base in bases:
        if not base or not os.path.isdir(base):
            continue
        sdk = os.path.join(base, "sdk")
        try:
            versions = sorted(os.listdir(sdk), reverse=True)
        except OSError:
            versions = []
        for ver in versions:
            lib = os.path.join(sdk, ver, "toolchains", "lib")
            if os.path.isfile(os.path.join(lib, "hap-sign-tool.jar")):
                return ver, lib
    return "", ""


def pack_entries(profile):
    entries = list(REUSE_FILES)
    required = ["dist/release.json", "dist/honghub-harmony.hap", "dist/.hap-build.json"]

    if profile == "full":
        entries += FULL_EXTRA_FILES
        required += ["harmony/signing/entry-default-unsigned.hap"]
        ver, lib = sdk_lib_dir()
        if not lib:
            fail("全量模式需要本机 command-line-tools（sdk/*/toolchains/lib/hap-sign-tool.jar）；可设 OH_SDK_HOME")
        for name in SDK_NAMES:
            src = os.path.join(lib, name)
            if os.path.isfile(src):
                entries.append((".ci-sdk/sdk/%s/toolchains/lib/%s" % (ver, name), src))

    out = []
    for item in dict.fromkeys(entries):
        rel, src = item if isinstance(item, tuple) else (item, os.path.join(ROOT, item.replace("/", os.sep)))
        if os.path.isfile(src):
            out.append((rel, src))
        elif rel in required:
            fail("缺少必需材料：" + rel)
        else:
            say("  [SKIP] 可选材料不存在：" + rel)
    return out


def do_pack(args):
    profile = args.profile
    if profile not in ("reuse", "full"):
        fail("--profile 只能是 reuse 或 full")
    out_path = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

    entries = pack_entries(profile)
    manifest = {
        "schema": SCHEMA,
        "profile": profile,
        "createdAt": datetime.datetime.now().astimezone().isoformat(),
        "files": [rel for rel, _ in entries],
    }
    tmp = out_path + ".tmp"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(MANIFEST, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
        for rel, src in entries:
            z.write(src, rel)
    os.replace(tmp, out_path)

    sha = hashlib.sha256(open(out_path, "rb").read()).hexdigest()
    say("CI 种子已生成：" + out_path)
    say("  模式：" + profile + " · 文件 " + str(len(entries)) + " 个 · 体积 " +
        str(os.path.getsize(out_path)) + " B")
    say("  SHA256：" + sha)
    say("  请将该 zip 作为私有 Release 资产上传，并把下载地址写入 KH_CI_SEED_URL、哈希写入 KH_CI_SEED_SHA256。")


def safe_rel(name):
    n = str(name).replace("\\", "/").lstrip("/")
    if not n or n.startswith("../") or "/../" in n or ":" in n:
        fail("种子包含不安全路径：" + name)
    return n


def do_restore(args):
    zpath = os.path.abspath(args.file)
    if not os.path.isfile(zpath):
        fail("种子文件不存在：" + zpath)
    expect = (os.environ.get("KH_CI_SEED_SHA256") or "").strip().lower()
    if expect:
        actual = hashlib.sha256(open(zpath, "rb").read()).hexdigest()
        if actual != expect:
            fail("种子 SHA256 不匹配（期望 " + expect[:16] + "… / 实际 " + actual[:16] + "…）")

    with zipfile.ZipFile(zpath) as z:
        try:
            m = json.loads(z.read(MANIFEST).decode("utf-8"))
        except Exception as e:
            fail("种子缺少合法 " + MANIFEST + "：" + str(e))
        if m.get("schema") != SCHEMA or m.get("profile") not in ("reuse", "full"):
            fail("种子清单版本/模式不受支持")
        count = 0
        for raw in m.get("files") or []:
            rel = safe_rel(raw)
            target = os.path.join(ROOT, rel.replace("/", os.sep))
            base = os.path.commonpath([ROOT, os.path.abspath(target)])
            if base != ROOT:
                fail("解包路径越界：" + rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(raw) as src, open(target, "wb") as dst:
                dst.write(src.read())
            count += 1

    say("CI 种子已注入：" + m["profile"] + " 模式 · " + str(count) + " 个文件")
    if m["profile"] == "reuse":
        hap = os.path.join(ROOT, "dist", "honghub-harmony.hap")
        if not os.path.isfile(hap):
            fail("复用种子缺少 dist/honghub-harmony.hap")
    else:
        import glob
        if not glob.glob(os.path.join(ROOT, ".ci-sdk", "sdk", "*", "toolchains", "lib", "hap-sign-tool.jar")):
            fail("全量种子缺少 .ci-sdk 下的 hap-sign-tool.jar")
        say("  OH_SDK_HOME 应设为：" + os.path.join(ROOT, ".ci-sdk"))


def marker(label, ok, detail):
    say("  [" + ("OK" if ok else "MISS") + "] " + label + " — " + detail)
    return ok


def do_check(args):
    ci = (os.environ.get("KH_CI") == "1" or os.environ.get("CI", "").lower() == "true")
    reuse = os.environ.get("KH_CI_SKIP_HAP") == "1"
    bump = os.environ.get("KH_CI_BUMP") == "1"
    full = os.environ.get("KH_CI_FULL_HAP") == "1"
    problems = []

    say("=== CI 发版口径检查 ===")
    say("  模式：" + ("复用 HAP（不出新签）" if reuse else "全量重签 HAP") + " · bump=" + ("是" if bump else "否"))
    marker("种子地址", bool((os.environ.get("KH_CI_SEED_URL") or "").strip()),
           "已配置 KH_CI_SEED_URL" if (os.environ.get("KH_CI_SEED_URL") or "").strip() else "未配置（可在 CI 外预置材料）")
    marker("种子哈希", bool((os.environ.get("KH_CI_SEED_SHA256") or "").strip()),
           "下载后校验 SHA256" if (os.environ.get("KH_CI_SEED_SHA256") or "").strip() else "未配置，跳过完整性校验")
    hap = os.path.join(ROOT, "dist", "honghub-harmony.hap")
    ok_hap = marker("已签 HAP", os.path.isfile(hap), "dist/honghub-harmony.hap")
    import glob
    sdk_dir = os.path.join(ROOT, ".ci-sdk", "sdk")
    has_sdk = bool(glob.glob(os.path.join(sdk_dir, "*", "toolchains", "lib", "hap-sign-tool.jar")))
    marker("SDK 签名工具", has_sdk, ".ci-sdk 下的 hap-sign-tool.jar（全量模式必需）")

    if not ci:
        say("  [SKIP] 非 CI 环境，只报告状态不阻断。")
        return
    if bump and reuse:
        problems.append("bump=true 与 skip_hap=true 不能同时用：那会把旧 HAP 发成新版本。请升版本后先重签 HAP 再出包。")
    if reuse and not ok_hap:
        problems.append("复用模式必须有 dist/honghub-harmony.hap：请配置 KH_CI_SEED_URL 注入 reuse 种子。")
    if not reuse and not full:
        problems.append("未启用从零重签：请保持 skip_hap=true，或配置 KH_CI_FULL_HAP=1 并注入 full 种子。")
    if not reuse and full and not has_sdk:
        problems.append("全量模式缺少 hap-sign-tool.jar：请注入 full 种子并设置 OH_SDK_HOME。")

    if problems:
        for p in problems:
            print("  [失败] " + p, file=sys.stderr, flush=True)
        fail("CI 发版口径检查未通过（共 " + str(len(problems)) + " 项）")
    say("  [通过] CI 发版口径允许继续。")


def main():
    global ROOT
    ap = argparse.ArgumentParser(description="鸿汇影 CI 种子包")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--pack", action="store_true", help="从本机材料生成种子 zip")
    g.add_argument("--restore", action="store_true", help="校验并解包种子 zip")
    g.add_argument("--check", action="store_true", help="检查 CI 发版口径")
    ap.add_argument("--profile", default="reuse", choices=["reuse", "full"])
    ap.add_argument("--out", default="")
    ap.add_argument("--file", default="")
    ap.add_argument("--root", default="", help=argparse.SUPPRESS)  # 仅用于隔离测试
    a = ap.parse_args()

    if a.root:
        ROOT = os.path.abspath(a.root)

    if a.pack:
        if not a.out:
            fail("--pack 需要 --out <zip>")
        do_pack(a)
    elif a.restore:
        if not a.file:
            fail("--restore 需要 --file <zip>")
        do_restore(a)
    else:
        do_check(a)


if __name__ == "__main__":
    main()
