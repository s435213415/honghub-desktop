#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""鸿汇影 · 开鸿开发运维一体包（分卷 + 一体包）

为什么有这个脚本：一体包原先靠手工拼（panel 分卷 + src 分卷 + 两个 HAP + 一组 sh），
每次改代码都要重走一遍，容易漏文件、漏剔历史产物、漏改中枢地址。这里把口径固化：

  1) 以「上一版分卷」的成员表为骨架，从当前仓库取同名文件的内容刷新（结构不变、内容最新）
  2) 新增文件（例如 harmony/platform/kaihong/）自动补进去
  3) 剔除 dist/ 下历史 HAP、清空 ai-config.json 加密盒、重写 .env
  4) 打包成一体包：panel/ + src/ + frames/ + sh 脚本 + SHA256SUMS

用法（工程根）：
  python harmony/build_bundle.py                # 全量：重出分卷 + 一体包
  python harmony/build_bundle.py --skip-split   # 只重拼一体包，复用现有分卷
  python harmony/build_bundle.py --out D:\\x    # 指定输出目录

环境变量：
  KH_AI_API_KEY   写进 panel/.env 的智谱 key（不给则 wipes 为空待填）
  KH_BUNDLE_SRC   指定「上一版分卷」所在目录（默认 02_产物\\开发端_v<版本>）
"""
import io
import json
import os
import sys
import tarfile
import time
import hashlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROD_BASE = r'D:\鸿汇影\02_产物'
# 换机 / 换盘后 02_产物 的落点会变（U 盘备份拷到 D 盘时会多一层目录），按序探测
PROD_BASE_CANDIDATES = [
    PROD_BASE,
    r'D:\USB盘备份_20261211\鸿汇影\02_产物',
    r'D:\鸿汇影冷备_20261214\02_产物',
]


def prod_base():
    for p in PROD_BASE_CANDIDATES:
        if os.path.isdir(p):
            return p
    return PROD_BASE
DELIVERY = r'C:\Users\admin\Desktop\鸿汇影项目\交付\开鸿端'

BAD_IPS = [b'192.168.188.152', b'172.26.48.1', b'192.168.1.5']
LINE_FIXES = [
    (b"var KH_HUB_DEFAULT = 'http://192.168.188.152:8787';",
     b"var KH_HUB_DEFAULT = 'http://127.0.0.1:8787';"),
    (b"var KH_HUB_CANDIDATES = [\"http://192.168.188.152:8787\", \"http://192.168.188.152:8788\", \"http://192.168.188.152:8890\", \"http://172.26.48.1:8787\", \"http://172.26.48.1:8788\", \"http://172.26.48.1:8890\"];",
     "var KH_HUB_CANDIDATES = [\"http://127.0.0.1:8787\", \"http://127.0.0.1:8788\", \"http://127.0.0.1:8890\"];   // 本机中枢端口候选".encode()),
]
TEXT_EXT = ('.js', '.html', '.json', '.json5', '.sh', '.txt', '.md', '.ets', '.css', '.yml')
PANEL_OWN = {'.env', 'server/data/ai-config.json'}
# 构建隔离目录 / 本地临时产物：不进源码包（.kh-dev-hap-build 是 hvigor 出壳包的 ASCII 工作目录）
SKIP_DIRS = ('.kh-dev-hap-build', 'node_modules', '.git', '__pycache__', '.hvigor', 'build', 'dist')


def log(s):
    print(s, flush=True)


def version():
    mf = json.load(open(os.path.join(ROOT, 'server', 'manifest.json'), encoding='utf-8'))
    rel = mf.get('release', {})
    sec = rel.get('hap') or rel.get('latest') or {}
    return str(sec.get('versionName') or '0.0.0')


KH_PORT = '18887'   # 开鸿侧中枢端口；Windows 桌面端仍用 8787，本端口只作用于一体包内 Kaihong 副本


def rewrite(data, rel=''):
    # 旧局域网 IP 脱敏 → 127.0.0.1
    if any(ip in data for ip in BAD_IPS):
        for a, b in LINE_FIXES:
            data = data.replace(a, b)
        for ip in BAD_IPS:
            data = data.replace(ip, b'127.0.0.1')
    # 开鸿侧端口隔离：只改一体包内副本，仓库源码 / Windows 桌面端保持 8787
    if rel.endswith('.sh'):
        data = data.replace(b'PORT=${PORT:-8787}', ('PORT=${PORT:-%s}' % KH_PORT).encode())
        data = data.replace(b'grep 8787', ('grep %s' % KH_PORT).encode())
        data = data.replace('8787 没有监听'.encode(), ('%s 没有监听' % KH_PORT).encode())
        data = data.replace('-- D. 8787'.encode(), ('-- D. %s' % KH_PORT).encode())
        data = data.replace(b'http://127.0.0.1:8787', ('http://127.0.0.1:%s' % KH_PORT).encode())
    elif rel.startswith('app/') or '/www/' in rel or rel.endswith('.html'):
        host = ('http://127.0.0.1:%s' % KH_PORT).encode()
        for old in (b'http://127.0.0.1:8787', b'http://127.0.0.1:8788', b'http://127.0.0.1:8890'):
            data = data.replace(old, host)
    return data


def env_template(ver, key):
    return (
        '# 鸿汇影运维面板 · 开鸿侧配置（v' + ver + '）\n'
        '# key 失效时到 open.bigmodel.cn 控制台 → API Keys 新建，替换下面一行\n'
        'KH_AI_BASE_URL=https://open.bigmodel.cn/api/paas/v4\n'
        'KH_AI_API_KEY=' + key + '\n'
        'KH_AI_MODEL=glm-4-flash\n'
        'KH_AI_TIMEOUT_MS=60000\n'
        '\n'
        '# 本地 Ollama 兜底（先跑 sh 开鸿装AI.sh；容器模式地址用 http://172.17.0.1:11434/v1）\n'
        '# KH_AI_FALLBACK_BASE_URL=http://127.0.0.1:11434/v1\n'
        '# KH_AI_FALLBACK_API_KEY=ollama\n'
        '# KH_AI_FALLBACK_MODEL=qwen2.5:3b\n'
        '# KH_AI_FALLBACK_TIMEOUT_MS=120000\n'
    )


EMPTY_CFG = (json.dumps({"schema": 1, "base": "", "model": "", "timeoutMs": 60000,
                         "updatedAt": None}, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def find_inputs(ver):
    d = os.environ.get('KH_BUNDLE_SRC')
    if not d:
        d = os.path.join(prod_base(), '开发端_v' + ver)
        if not os.path.isdir(d):
            # 本版还没有分卷骨架目录：退回 02_产物 下最新的 开发端_v*
            import glob as _glob
            cands = sorted(_glob.glob(os.path.join(prod_base(), '开发端_v*')))
            if cands:
                d = cands[-1]

    def pick(kind):
        exact = os.path.join(d, '鸿汇影%s_v%s_开鸿.tar.gz' % (kind, ver))
        if os.path.exists(exact):
            return exact
        # 骨架目录里是更早版本的命名时，取同类最新一线分卷（内容会被逐文件刷新成本版）
        try:
            names = [f for f in os.listdir(d)
                     if f.startswith('鸿汇影' + kind + '_v') and f.endswith('_开鸿.tar.gz')]
        except Exception:
            names = []
        if names:
            names.sort()
            return os.path.join(d, names[-1])
        return exact

    panel = pick('运维面板')
    src = pick('开发端')
    for p in (panel, src):
        if not os.path.exists(p):
            sys.exit('[错误] 缺少上一版分卷：%s\n       换目录用 KH_BUNDLE_SRC=' % p)
    return d, panel, src


def refresh_tar(old_tar, new_tar, top_old, tag, ver, key):
    stat = {'refresh': 0, 'keep': 0, 'add': 0, 'drop': 0}
    seen = set()
    with tarfile.open(old_tar, 'r:gz') as tin:
        old_members = [(m, (tin.extractfile(m).read() if m.isfile() else None)) for m in tin]
    # 顶层目录名以分卷实际内容为准：写死旧名会在第二次刷新时按错误长度切名，
    # 把 panel/server/server.js 切成 panel/rver/server.js 这类残名。
    if old_members:
        real_top = old_members[0][0].name.split('/')[0]
        if real_top and real_top != top_old:
            log('  [%s] 顶层目录按实际分卷修正：%s → %s' % (tag, top_old, real_top))
            top_old = real_top
    dirs_done = set()

    def put_dir(tf, name):
        if name in dirs_done:
            return
        dirs_done.add(name)
        ti = tarfile.TarInfo(name)
        ti.type = tarfile.DIRTYPE
        ti.mode = 0o755
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = ''
        ti.mtime = int(time.time())
        tf.addfile(ti)

    def put(tf, name, data):
        ti = tarfile.TarInfo(name)
        ti.size = len(data)
        ti.mode = 0o755 if (name.endswith(('.sh', '.py')) or '/node/bin/' in name) else 0o644
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = ''
        ti.mtime = int(time.time())
        tf.addfile(ti, io.BytesIO(data))

    with tarfile.open(new_tar, 'w:gz', format=tarfile.PAX_FORMAT, compresslevel=6) as tout:
        put_dir(tout, tag)
        for m, data in old_members:
            if m.name == top_old:
                continue
            rel = m.name[len(top_old) + 1:]
            if not rel:
                continue
            if m.isdir():
                if rel.split('/')[0] in SKIP_DIRS and rel.split('/')[0] != 'build':
                    stat['drop'] += 1
                    continue
                put_dir(tout, tag + '/' + rel)
                continue
            if rel.endswith('.hap'):
                stat['drop'] += 1
                continue
            if rel.split('/')[0] in SKIP_DIRS and rel.split('/')[0] != 'build':
                stat['drop'] += 1
                continue
            seen.add(rel)
            local = os.path.join(ROOT, rel.replace('/', os.sep))
            if rel.startswith('node/'):
                put(tout, tag + '/' + rel, data)
                stat['keep'] += 1
                continue
            if tag == 'panel' and rel == '.env':
                data = env_template(ver, key).encode('utf-8')
            elif rel == 'server/data/ai-config.json':
                data = EMPTY_CFG      # 两份分卷都清掉旧加密盒，src 里也不留
            elif os.path.isfile(local):
                data = open(local, 'rb').read()
                stat['refresh'] += 1
            else:
                stat['keep'] += 1
            if rel.endswith(TEXT_EXT) and not (tag == 'panel' and rel in PANEL_OWN):
                data = rewrite(data, rel)
            put(tout, tag + '/' + rel, data)

        # 新增文件（旧分卷没有、仓库新加的）
        for m, _ in old_members:
            rel = m.name[len(top_old) + 1:]
            if not rel or not m.isdir() or rel.startswith(('dist', 'node')):
                continue
            local_dir = os.path.join(ROOT, rel.replace('/', os.sep))
            if not os.path.isdir(local_dir):
                continue
            for dp, dn, fn in os.walk(local_dir):
                dn[:] = [d for d in dn if d not in SKIP_DIRS]
                for f in fn:
                    fp = os.path.join(dp, f)
                    r2 = os.path.relpath(fp, ROOT).replace('\\', '/')
                    if r2 in seen or f.endswith(('.hap', '.tar', '.gz', '.zip', '.log')):
                        continue
                    if os.path.getsize(fp) > 8 * 1024 * 1024:
                        continue
                    data = open(fp, 'rb').read()
                    if r2.endswith(TEXT_EXT):
                        data = rewrite(data, r2)
                    put(tout, tag + '/' + r2, data)
                    stat['add'] += 1
    return stat


START_SH = '''#!/bin/sh
cd "$(dirname "$0")" || exit 1
ROOT=$(pwd)
PORT=${PORT:-18887}
echo "目录 : $ROOT"
echo "端口 : $PORT"
if [ -f "$ROOT/panel/启动.sh" ]; then
    echo "转交 panel/启动.sh"
    exec sh "$ROOT/panel/启动.sh"
fi
NODE="$ROOT/panel/node/bin/node"
if [ -x "$NODE" ]; then
    :
elif command -v node >/dev/null 2>&1; then
    NODE=$(command -v node)
else
    echo "[未找到 node] 先跑 sh 开鸿自检.sh 看环境"
    exit 1
fi
"$NODE" -v 2>/dev/null
echo "地址 : http://127.0.0.1:$PORT/admin"
cd "$ROOT/panel" || exit 1
PORT=$PORT exec "$NODE" server/server.js
'''

STOP_SH = '''#!/bin/sh
PIDS=$(ps -ef 2>/dev/null | grep "[s]erver/server.js" | awk '{print $2}')
if [ -z "$PIDS" ]; then
    echo "没有在跑的便携中枢进程"
else
    for p in $PIDS; do kill "$p" 2>/dev/null && echo "已停止 PID $p"; done
fi
if command -v docker >/dev/null 2>&1; then
    if docker ps --format "{{.Names}}" 2>/dev/null | grep -qx kh-panel; then
        docker stop kh-panel >/dev/null 2>&1 && echo "已停止容器 kh-panel"
    fi
fi
'''

README = '''鸿汇影 · 开鸿开发运维一体包 v{ver}
====================================================

解压：tar -xzf 鸿汇影开发运维_开鸿一体包_v{ver}.tar.gz
进入：cd 鸿汇影开发运维_{ver}

一、中枢是本机的
--------------------------------
中枢跑在这台机器的 18887 端口，前端与 HAP 的默认地址都是 http://127.0.0.1:18887。
Windows 关不关机都不影响开鸿自己用。

二、目录
--------------------------------
panel/      运维面板服务（自带 Node，不依赖系统 node 与 Docker）
src/        完整源码（harmony + server + app），可读可改
frames/     设备端 HAP（开发端）+ 面板入口壳 HAP

三、常用命令
--------------------------------
sh 启动.sh                 起中枢，浏览器开 http://127.0.0.1:18887/admin
sh 停止.sh                 停中枢
sh 开鸿中枢诊断.sh          中枢打不开时先跑这个
sh 开鸿装AI.sh             装本地 Ollama 兜底（约 3.3 GB）
sh 开鸿用智谱.sh <key>      换智谱 key

四、AI 通道
--------------------------------
主通道智谱 GLM-4-Flash（免费档，需联网），key 写在 panel/.env。
.env 里的 key 优先级高于面板页面配置，换 key 改 .env 后重启中枢。

五、能干什么、不能干什么
--------------------------------
能：改 panel 下页面与脚本，刷新浏览器即见；改 src 里源码；跑运维面板
不能：编译 HAP —— 需要 hvigor + SDK + JDK，回 Windows 出包

六、装 HAP
--------------------------------
frames/HongHubMovie-121-dev.hap     开发端（com.honghub.harmony.dev）
frames/鸿汇影运维面板_v{ver}_18887.hap   面板入口壳（com.honghub.devtools）
两个包的默认中枢都是 127.0.0.1:18887，先 启动.sh 再点图标。

七、校验
--------------------------------
sha256sum -c SHA256SUMS
'''


def build_bundle(ver, panel_tar, src_tar, out_dir):
    top = '鸿汇影开发运维_%s' % ver
    out = os.path.join(out_dir, '鸿汇影开发运维_开鸿一体包_v%s.tar.gz' % ver)
    sums = []
    count = [0]

    def add_stream(tf, name, data, mode=0o644):
        ti = tarfile.TarInfo(name)
        ti.size = len(data)
        ti.mode = mode
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = ''
        ti.mtime = int(time.time())
        tf.addfile(ti, io.BytesIO(data))

    def add_file(tf, name, data, mode=0o644):
        add_stream(tf, name, data, mode)
        count[0] += 1
        sums.append('%s  %s' % (hashlib.sha256(data).hexdigest(), name[len(top) + 1:]))

    def add_dir(tf, name):
        ti = tarfile.TarInfo(name)
        ti.type = tarfile.DIRTYPE
        ti.mode = 0o755
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = ''
        ti.mtime = int(time.time())
        tf.addfile(ti)

    frames = []
    for cand in (os.path.join(DELIVERY, 'HongHubMovie-121-dev.hap'),
                 os.path.join(ROOT, 'dist', 'honghub-harmony-dev.hap'),
                 os.path.join(ROOT, 'dist', 'HongHubMovie-dev.hap')):
        if os.path.exists(cand):
            frames.append((cand, 'HongHubMovie-121-dev.hap'))
            break
    shell_names = ('鸿汇影运维面板_v%s_18887.hap' % ver, '鸿汇影运维面板_v%s.hap' % ver)
    for sname in shell_names:
        for cand in (os.path.join(DELIVERY, sname), os.path.join(out_dir, sname)):
            if os.path.exists(cand):
                frames.append((cand, sname))
                break
        if len(frames) == 2:
            break
    if len(frames) < 2:
        log('  [警告] 只找到 %d 个 HAP，frames/ 不完整' % len(frames))

    log('打包中… %s' % out)
    with tarfile.open(out, 'w:gz', format=tarfile.PAX_FORMAT, compresslevel=6) as tout:
        add_dir(tout, top)
        for tag, tar_path in (('panel', panel_tar), ('src', src_tar)):
            with tarfile.open(tar_path, 'r:gz') as tf:
                old_top = tf.getnames()[0]
                for m in tf:
                    if m.name == old_top:
                        continue
                    rel = m.name[len(old_top) + 1:]
                    if not rel:
                        continue
                    if m.isdir():
                        add_dir(tout, '%s/%s/%s' % (top, tag, rel))
                    elif m.isfile():
                        if rel.endswith('.hap'):
                            continue          # 历史产物不进一体包，HAP 只从 frames/ 走
                        data = tf.extractfile(m).read()
                        mode = 0o755 if (rel.endswith(('.sh', '.py')) or '/node/bin/' in rel) else 0o644
                        add_file(tout, '%s/%s/%s' % (top, tag, rel), data, mode)
        for name, body, mode in (('启动.sh', START_SH, 0o755), ('停止.sh', STOP_SH, 0o755),
                                 ('说明.txt', README.replace('{ver}', ver), 0o644)):
            add_file(tout, '%s/%s' % (top, name), body.encode('utf-8'), mode)
        for sh in ('开鸿自检.sh', '开鸿中枢诊断.sh', '开鸿装AI.sh', '开鸿用智谱.sh'):
            p = os.path.join(out_dir, sh)
            if os.path.exists(p):
                body = rewrite(open(p, 'rb').read(), sh)
                add_file(tout, '%s/%s' % (top, sh), body, 0o755)
            else:
                log('  [警告] 缺脚本 %s' % p)
        for path, name in frames:
            add_file(tout, '%s/frames/%s' % (top, name), open(path, 'rb').read(), 0o644)
        add_stream(tout, top + '/SHA256SUMS', ('\n'.join(sums) + '\n').encode('utf-8'))

    h = hashlib.sha256()
    with open(out, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    digest = h.hexdigest()
    open(out + '.sha256', 'w', encoding='utf-8').write('%s  %s\n' % (digest, os.path.basename(out)))
    log('  内容文件 %d 个 · 成品 %.1f MB' % (count[0], os.path.getsize(out) / 1048576))
    log('  sha256 %s' % digest)
    return out, digest


def main():
    argv = sys.argv[1:]
    skip_split = '--skip-split' in argv
    out_dir = None
    if '--out' in argv:
        out_dir = argv[argv.index('--out') + 1]

    ver = version()
    src_dir, panel_tar, src_tar = find_inputs(ver)
    out_dir = out_dir or src_dir
    os.makedirs(out_dir, exist_ok=True)
    key = os.environ.get('KH_AI_API_KEY', '')
    log('版本 %s · 素材 %s' % (ver, src_dir))

    if not skip_split:
        pairs = (('panel', panel_tar, '鸿汇影运维面板_' + ver),
                 ('src', src_tar, '鸿汇影开发端_' + ver))
        for tag, old, top_old in pairs:
            tmp = old + '.tmp-new'
            st = refresh_tar(old, tmp, top_old, tag, ver, key)
            bak = old + '.bak-bundle'
            if os.path.exists(bak):
                os.remove(bak)
            os.replace(old, bak)
            os.replace(tmp, old)
            log('  [%s] 刷新 %d · 保留 %d · 新增 %d · 剔 HAP %d' %
                (tag, st['refresh'], st['keep'], st['add'], st['drop']))

    out, digest = build_bundle(ver, panel_tar, src_tar, out_dir)
    log('完成：%s' % out)

    try:
        import shutil
        os.makedirs(DELIVERY, exist_ok=True)
        dst = os.path.join(DELIVERY, os.path.basename(out))
        shutil.copy2(out, dst)
        shutil.copy2(out + '.sha256', dst + '.sha256')
        log('已同步交付夹：%s' % dst)
    except Exception as e:
        log('  [警告] 交付夹同步失败：%s' % e)


if __name__ == '__main__':
    main()
