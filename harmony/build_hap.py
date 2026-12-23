#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
HongHub HAP（深开鸿 KaihongOS / OpenHarmony）构建脚本
-----------------------------------------------------------
把复用的纯前端影站（桌面版 app/ 已构建好的前端）改造成可在深开鸿端运行的 HAP 工程：

  1) 把前端整体拷入 entry/src/main/resources/rawfile/www/（该目录是生成物，别手改，改 app/ 或本脚本）
  2) 中和桌面专属开关（KH_DESKTOP），注入 HAP 专属适配（KH_HARMONY）
  3) 自动写入「桌面中枢（hub）」候选地址：构建机局域网 IP + 公网兜底 + 本机回环，
     设备启动时逐个探测，命中即用，装完不用手动填地址（1.7.161）。
     也可用环境变量 KH_HUB 指定首选地址（如 KH_HUB=http://192.168.1.50:8787），
     用 KH_HUB_PUBLIC 换掉公网兜底域名。
  4) 让 /api/* 自动走中枢；内置免代码「中枢地址」面板可随时改；
     深开鸿端因此成为桌面端的随身客户端（看片 + 远程看板 + 触发自愈/自治）。

用法：
    python build_hap.py                # 默认中枢 = 本机局域网IP:8787
    KH_HUB=http://192.168.1.50:8787 python build_hap.py

产物：
    harmony/entry/src/main/resources/rawfile/www/index.html
然后用 DevEco Studio 打开 harmony/ 工程 → 自动签名 → 运行到 KaihongOS 设备。
"""
import os, json, shutil, sys, socket, re, hashlib, tempfile, subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC_APP = os.path.normpath(os.path.join(ROOT, '..', 'app'))            # 桌面版已构建前端
ALT_SRC = os.path.normpath(os.path.join(ROOT, '..', '..', 'HongHubMovie',
    'entry', 'src', 'main', 'resources', 'rawfile', 'movie-site'))     # 纯净源（可选）
WWW = os.path.join(ROOT, 'entry', 'src', 'main', 'resources', 'rawfile', 'www')
FEATURES_FILE = os.path.normpath(os.path.join(ROOT, '..', 'features', 'manifest.json'))
STAMP_FILE = os.path.normpath(os.path.join(ROOT, '..', 'server', 'feature-version.json'))

PRODUCT_NAME = os.environ.get('PRODUCT_NAME') or '鸿汇影'


def lan_ip():
    """探测本机局域网 IPv4（用于默认中枢地址）。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip


def default_hub():
    """默认中枢地址。

    1.7.121-2 起默认走设备本机回环：开鸿一体包里的中枢与前端同机，
    构建机的局域网 IP 写进包里，换到开鸿上就连的不是本机中枢（历史坑）。
    要让设备连另一台机器，构建时设 KH_HUB=http://<那台IP>:8787 即可。
    """
    env = (os.environ.get('KH_HUB') or '').strip().rstrip('/')
    if env:
        return env
    return 'http://127.0.0.1:8787'


def lan_ips():
    """枚举本机所有 IPv4（多网卡 / 路由器重新分配 IP 都能覆盖）。"""
    ips = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET, socket.SOCK_STREAM):
            ip = info[4][0]
            if ip not in ('127.0.0.1', '0.0.0.0') and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
        if ip not in ('127.0.0.1', '0.0.0.0') and ip not in ips:
            ips.append(ip)
    except Exception:
        pass
    finally:
        s.close()
    return ips


# 公网兜底中枢（Tailscale Funnel）。设备不在同一局域网、或中枢机换了网络时，
# 仍能从这里拉到实时片单。要换域名，构建时设 KH_HUB_PUBLIC 覆盖。
PUBLIC_FALLBACK = 'https://desktop-cc04793.tailfd4f80.ts.net'


def _usable_lan_ip(ip):
    """排除设备上必然连不通的虚拟网卡，免得探测白等超时：
    Tailscale CGNAT(100.64/10)、链路本地(169.254)、VirtualBox 宿主(192.168.56/99)、Docker(172.17/18)。"""
    if not re.match(r'^\d{1,3}(\.\d{1,3}){3}$', ip or ''):
        return False
    if ip.startswith('169.254.'):
        return False
    if ip.startswith('192.168.56.') or ip.startswith('192.168.99.'):
        return False
    if ip.startswith('172.17.') or ip.startswith('172.18.'):
        return False
    try:
        o = [int(x) for x in ip.split('.')]
    except Exception:
        return False
    if o[0] == 100 and 64 <= o[1] <= 127:
        return False          # Tailscale CGNAT
    return True


def hub_candidates():
    """生成供深开鸿端启动时并行探测的地址列表（注入为 JS 数组字面量）。

    1.7.161 起按「命中概率」排序，探测是串行的、命中即停：
      1) 构建机局域网 IP —— 设备与 PC 同 WiFi 时最快，通常 200ms 内命中；
      2) 公网兜底（Tailscale Funnel）—— 不同网段 / PC 换了网络也能连；
      3) 本机回环 8787/8788/8890 —— 仅 hdc 反向转发场景。
    KH_HUB 显式指定时排最前。
    """
    out = []
    # 出口 IP 一定来自真实网卡（连接默认路由时取到的源地址），排最前，通常 200ms 命中
    primary = lan_ip()
    if _usable_lan_ip(primary):
        out.append('http://%s:8787' % primary)
    for ip in lan_ips():
        if _usable_lan_ip(ip):
            u = 'http://%s:8787' % ip
            if u not in out:
                out.append(u)
    pub = (os.environ.get('KH_HUB_PUBLIC') or PUBLIC_FALLBACK).strip().rstrip('/')
    if pub and pub not in out:
        out.append(pub)
    for p in (8787, 8788, 8890):
        u = 'http://127.0.0.1:%d' % p
        if u not in out:
            out.append(u)
    env = (os.environ.get('KH_HUB') or '').strip().rstrip('/')
    if env and env not in out:
        out.insert(0, env)
    return json.dumps(out[:16], ensure_ascii=False)




PLATFORM_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'platform', 'kaihong')


def _platform(name):
    """平台层脚本从 harmony/platform/kaihong/ 读取：改开鸿专属逻辑只动这些文件，不动本脚本。"""
    with open(os.path.join(PLATFORM_DIR, name), encoding='utf-8') as f:
        return f.read()


BRIDGE_BLOCK = _platform('bridge.js')
HAP_BLOCK = _platform('hap.js')



def feature_snapshot():
    """把「自动添加的新功能」内嵌进 HAP：开发者端 / 设备端离线也能看到，在线清单随后覆盖。"""
    try:
        feats = json.load(open(FEATURES_FILE, encoding='utf-8'))
        if not isinstance(feats, list):
            feats = []
    except Exception:
        feats = []
    # 客户端（正式 HAP）不下发开发端运维功能项：/admin 入口的功能整条剔除，包里不出现运维地址
    if os.environ.get('KH_DEVUI') != '1':
        feats = [f for f in feats if not str((f or {}).get('url') or '').startswith('/admin')]
    try:
        st = json.load(open(STAMP_FILE, encoding='utf-8'))
        ver = {'versionName': st.get('versionName'), 'versionCode': st.get('versionCode'),
               'count': len(feats), 'hash': st.get('hash'), 'inSync': True}
    except Exception:
        ver = {'versionName': None, 'versionCode': None, 'count': len(feats), 'hash': None, 'inSync': True}
    def safe(s):
        return json.dumps(s, ensure_ascii=False).replace('</', '<\\/')
    return safe(feats), safe(ver)


def inject(html, hub):
    # 开发端变体（KH_DEVUI=1）：放开纯净开关。HAP 是离线快照、无服务端注入，
    # 必须在打包期把写死的纯净默认值翻成开发端（与桌面 build-client-exe 物理替换
    # CLIENT_ONLY 同理）；客户默认（KH_DEVUI 未置 1）保持纯净，行为与现状一致。
    if os.environ.get('KH_DEVUI') == '1':
        html = html.replace('var KH_CLIENT_ONLY = true;', 'var KH_CLIENT_ONLY = false;', 1)
        html = html.replace(
            "var KH_UI_CLEAN = (typeof window.KH_UI_CLEAN === 'undefined') ? true : !!window.KH_UI_CLEAN;",
            "var KH_UI_CLEAN = false;", 1)
    # 0) 内嵌本次发版的功能清单（反馈建议自动提取的新功能随包到开发者端 / 开鸿端）
    feats_json, ver_json = feature_snapshot()
    html = html.replace('var KH_FEATURE_SNAPSHOT = [];',
                        'var KH_FEATURE_SNAPSHOT = ' + feats_json + ';', 1)
    html = html.replace('var KH_FEATURE_SNAPSHOT_VERSION = null;',
                        'var KH_FEATURE_SNAPSHOT_VERSION = ' + ver_json + ';', 1)
    # 1) 远程收集默认值：默认指向中枢 /api/report（解析时即带上默认地址）
    #    1.7.163：khHub 里如果存的是已失效的 trycloudflare 临时隧道，不要拿它当默认值
    #    （否则真机上一条反馈都发不出去，还会一直报 HTTP 405），直接回落到打包注入的中枢地址。
    rep1 = "var ISSUE_REMOTE_DEFAULT = '/api/report';"
    if rep1 in html:
        # 构建机的 loopback 地址对设备毫无意义（设备上的 127.0.0.1 是它自己），
        # 这种情况注入空串：运行时用设备保存的中枢地址（khHub）拼 /api/report。
        hub_inj = hub
        if re.search(r'^https?://(127\.0\.0\.1|localhost)(:|\/|$)', hub or '', re.I):
            hub_inj = ''
        html = html.replace(rep1,
            "var ISSUE_REMOTE_DEFAULT = (function(){ try { var h = localStorage.getItem('khHub') || '%s'; if(/trycloudflare\\.com/i.test(h)) h = '%s'; if(!h) h = '%s'; return h ? (h.replace(/\\/+$/,'') + '/api/report') : ''; } catch(e){ return ''; } })();" % (hub_inj, hub_inj, hub_inj),
            1)
    # 2) 中和桌面开关，改置 HAP 开关（桌面块因 KH_DESKTOP 未定义而自动 inert）
    rep2 = "window.KH_DESKTOP = true;"
    if rep2 in html:
        html = html.replace(rep2, "window.KH_HARMONY = true;", 1)
    # 3) 远程收集开关：深开鸿端只认用户自己设置过的中枢地址（khHub）。
    #    原写法 '(localStorage.getItem('khHub') || '%s' ? true : false)' 里 || 先算成字符串恒为真，
    #    等于上报开关永远打开，和"默认关闭"的注释相反。
    rep3 = "enabled: (window.KH_DESKTOP ? true : (c.enabled === true)),"
    if rep3 in html:
        html = html.replace(rep3,
            "enabled: (window.KH_HARMONY ? !!localStorage.getItem('khHub') : (c.enabled === true)),",
            1)
    # 4) 注入 HAP 块（含默认中枢地址 + 自动发现候选列表）
    anchor = "setDiag('state','ready');"
    if anchor not in html:
        # 前端已模块化（1.7.72）：boot 收尾在 app/kh-app.js 里，不在壳页。
        # 这里不再直接报错，交回调用方按文件列表继续找（inject_main 会遍历 kh-*.js）。
        return html, False
    block = (HAP_BLOCK
             .replace('__KH_HUB_DEFAULT__', hub)
             .replace('__KH_HUB_CANDIDATES__', hub_candidates()))
    # 1.7.170：本地自测包标识。出正式包时由发布脚本不带 KH_LOCAL_BUILD；
    # 其余情况（开发自测）注入构建时间戳，设置页会显示「本地自测包 · 勿外发」，
    # 避免自测 HAP 与正式包同版本号、肉眼分不出来被误发。
    if os.environ.get('KH_LOCAL_BUILD') == '1':
        import time as _bt
        block = ('window.KH_LOCAL_BUILD = "%s";\n' % _bt.strftime('%m%d-%H%M')) + block
    # 正式包：整块剔除调试面板代码（不留 if(false) 壳，包里搜不到「开发者诊断」）
    if os.environ.get('KH_DIAG') != '1':
        block = re.sub(r'/\* KH_DIAG_START \*/.*?/\* KH_DIAG_END \*/', '', block, flags=re.S)
        block = re.sub(r'[ \t]*window\.__KH_DIAG_ALLOW = __KH_DIAG_ALLOW__;[^\n]*\n', '', block)
    # 客户版：运维悬浮条（中枢地址 / 自动优化 / 优化 / 反馈 / 成品 / 重连 / 口令）与成品面板
    # 只属于开发端，整段不进客户包；dev 变体（KH_DEVUI=1）原样保留。
    if os.environ.get('KH_DEVUI') != '1':
        block = drop_dev_block(block)
        # 客户版禁局域网扫描：客户网络里没有开发机中枢，扫 192.168.x 只会白等，
        # 还可能误连到别人同端口服务、把固定公网地址顶掉（1.7.150 实测踩到）。
        block = 'window.KH_NO_LANSCAN = true;\n' + block
    html = html.replace(anchor, anchor + "\n" + block, 1)
    # 5) 窗口管理桥的网页侧（原生 EntryAbility 推安全区 / 返回键，网页回报"还能不能退一层"）
    #    诊断面板在 BRIDGE_BLOCK 里，正式包同样整块剔除
    bridge = BRIDGE_BLOCK.replace('__KH_DIAG_ALLOW__', 'true' if os.environ.get('KH_DIAG') == '1' else 'false')
    if os.environ.get('KH_DIAG') != '1':
        bridge = re.sub(r'/\* KH_DIAG_START \*/.*?/\* KH_DIAG_END \*/', '', bridge, flags=re.S)
    # 正式包（客户端）同样剥离开发端专属 UI：运维看板 /admin 入口、运维项提示等
    if os.environ.get('KH_DEVUI') != '1':
        html = re.sub(r'/\* KH_DEVUI_START \*/.*?/\* KH_DEVUI_END \*/', '', html, flags=re.S)
    html = html.replace(anchor, anchor + "\n" + bridge, 1)
    return html, True


def drop_dev_block(text):
    """客户端变体：把开发端的运维悬浮条连同成品面板整段去掉。

    1.7.99 起不用「标记对」剥离：同一个注入块里有多对标记时，非贪婪正则会把
    相邻两对互相吞并，结果是标记被删、标记之间的代码却留了下来（1.7.99 客户包
    里 khHubBar 又冒出来就是这么来的）。改成按行删函数体：函数头到下一个
    两空格缩进的收尾 `}` 为止，纯文本行级操作，不依赖正则配对，也不会误伤。"""
    for name in ('khHarmonyHubUI', 'khRenderFinal'):
        lines = text.split('\n')
        out, skipping = [], False
        for ln in lines:
            s = ln.strip()
            if not skipping and s.startswith('function ' + name + '() {'):
                skipping = True
                continue
            if skipping:
                if ln.rstrip() == '  }':
                    skipping = False
                continue
            out.append(ln)
        text = '\n'.join(out)
    text = re.sub(r'[ \t]*khHarmonyHubUI\(\);[^\n]*\n', '', text)
    text = text.replace('khRenderFinal();', '')
    return text


def inject_main(www_dir, hub):
    """对壳页与模块化脚本逐个注入，返回命中 boot 锚点的文件名。
    1.7.72 起 app/index.html 只剩壳，HAP 适配块 / 中枢地址 / 开关中和都在 app/kh-*.js 里，
    所以注入要按文件遍历，不能只改 index.html。"""
    names = ['index.html'] + sorted(
        n for n in os.listdir(www_dir) if n.startswith('kh-') and n.endswith('.js'))
    touched, hit = [], None
    for name in names:
        p = os.path.join(www_dir, name)
        if not os.path.isfile(p):
            continue
        text = open(p, encoding='utf-8').read()
        new, ok = inject(text, hub)
        new = inject_sites(new)
        if new != text:
            open(p, 'w', encoding='utf-8').write(new)
            touched.append(name)
        if ok and not hit:
            hit = name
    if not hit:
        raise RuntimeError('找不到 boot 收尾注入点（已遍历：%s）' % ', '.join(names))
    return hit, touched


def inject_sites(html):
    """HAP 端把内置平台清单直接内嵌：深开鸿设备不连中枢时也要能看到完整平台，
    否则只认随包那 29 条基线（v1.7.13 就出现过「网页端 204 个、HAP 只有 29 个」）。"""
    man_path = os.path.normpath(os.path.join(ROOT, '..', 'server', 'manifest.json'))
    if not os.path.exists(man_path):
        print('   [平台] 未找到 manifest.json，跳过内嵌')
        return html
    try:
        man = json.load(open(man_path, encoding='utf-8'))
        sites = (man.get('sources') or {}).get('sites') or []
    except Exception as e:
        print('   [平台] manifest 读取失败，跳过内嵌：', e)
        return html
    rows = []
    for s in sites:
        if not isinstance(s, dict) or not s.get('url') or not s.get('name'):
            continue
        url = str(s['url'])
        if not url.startswith('http'):
            continue
        row = {'name': str(s['name'])[:24], 'url': url[:512],
               'color': s.get('color') or '#3B456B',
               'tag': (s.get('prov') or s.get('tag') or str(s['name'])[:1])[:2],
               'cat': (s.get('cat') or '综合视频')[:20]}
        if s.get('mobile'):
            row['mobile'] = s['mobile']
        if s.get('mode'):
            row['mode'] = s['mode']
        rows.append(row)
    js = 'var BUILTIN_SITES = [\n' + ',\n'.join(
        '{' + ','.join('%s:%s' % (k, json.dumps(v, ensure_ascii=False)) for k, v in r.items()) + '}'
        for r in rows) + '\n];'
    import re
    m = re.search(r'var BUILTIN_SITES = \[[\s\S]*?\n\];', html)
    if not m:
        print('   [平台] 页面里没有 BUILTIN_SITES 锚点，跳过内嵌')
        return html
    html = html[:m.start()] + js + html[m.end():]
    print('   [平台] 已内嵌 %d 条内置平台到 HAP 前端' % len(rows))
    return html


def inject_edition(www_dir):
    """把私发档位写进 HAP 前端（1.7.118）。
    此前只有桌面链 scripts/build-client-exe.js 注入 window.KH_EDITION，
    HAP 前端零命中，设备上报的 edition / customer 恒为空串，中枢分不清是哪一档的机器。
    口径与桌面一致：KH_STORE=1 → store；开发端变体 KH_DEVUI=1 → dev；否则 KH_EDITION（默认 A）。"""
    if os.environ.get('KH_STORE') == '1':
        edition = 'store'
    elif os.environ.get('KH_DEVUI') == '1':
        edition = 'dev'
    else:
        edition = (os.environ.get('KH_EDITION') or 'A').strip().upper()
    if edition not in ('A', 'B', 'C', 'store', 'dev'):
        sys.exit('KH_EDITION 只认 A / B / C（store / dev 由构建开关决定），收到：' + edition)
    customer = (os.environ.get('KH_EDITION_CUSTOMER') or '').strip()
    if edition == 'B' and not customer:
        sys.exit('B 档（客户版）必须提供 KH_EDITION_CUSTOMER=<客户代号>')
    idx = os.path.join(www_dir, 'index.html')
    with open(idx, 'r', encoding='utf-8') as f:
        html = f.read()
    if 'window.KH_EDITION=' in html:
        print('   [档位] index.html 已有 edition 旗标，跳过重复注入')
        return edition, customer
    anchor = '<script src="kh-hap-bridge.js"></script>'
    if anchor in html:
        pos = html.index(anchor)
    else:
        # 1.7.165：前端脚本统一切成 defer 加载后，锚点带 defer；两种写法都要认，
        # 否则档位注入直接退出，整个 HAP 签名链跟着失败。
        m = re.search(r'<script\s+(?:defer\s+)?src="kh-hap-bridge\.js"></script>', html)
        if not m:
            sys.exit('档位注入失败：index.html 里找不到 kh-hap-bridge.js 锚点')
        pos = m.start()
    flag = ('<script>window.KH_EDITION=' + json.dumps(edition) +
            ';window.KH_EDITION_CUSTOMER=' + json.dumps(customer) + ';</script>\n')
    html = html[:pos] + flag + html[pos:]
    if 'window.KH_EDITION=' not in html:
        sys.exit('档位注入失败：写回后仍无旗标')
    with open(idx, 'w', encoding='utf-8') as f:
        f.write(html)
    print('   [档位] HAP 前端已写入 edition=%s%s'
          % (edition, (' / 客户 ' + customer) if customer else ''))
    return edition, customer


def hap_version():
    """HAP 出包版本：优先 release.hap，回退 release.latest（兼容旧清单）。"""
    man = os.path.normpath(os.path.join(ROOT, '..', 'server', 'manifest.json'))
    try:
        j = json.load(open(man, encoding='utf-8'))
    except Exception:
        return None, None
    rel = j.get('release') or {}
    sec = rel.get('hap') or rel.get('latest') or {}
    return sec.get('versionName'), sec.get('versionCode')


def pick_src():
    if os.path.isdir(SRC_APP) and os.path.exists(os.path.join(SRC_APP, 'index.html')):
        return SRC_APP
    if os.path.isdir(ALT_SRC):
        return ALT_SRC
    sys.exit('找不到前端源：' + SRC_APP)


def build_seed(target):
    """1.7.199 出厂片库：把 server/seed/vod.jsonl 生成为 www/seed/（build-hap-seed.js）。

    为什么放在这里：www/ 每次构建都 rmtree 重建，内置片库如果不在这步补，
    每次出包都会被抹掉 —— 实测 1.7.19x 的 HAP 里 www/seed 一直是空的，
    开鸿客户装完首屏「共 0 部」，只能等中枢或端上采集慢慢填。
    KH_STORE=1（商店纯净版）与 KH_NO_SEED=1 跳过：商店版不能带影视资源。
    """
    if os.environ.get('KH_NO_SEED') == '1' or os.environ.get('KH_STORE') == '1':
        return None
    script = os.path.normpath(os.path.join(ROOT, '..', 'scripts', 'build-hap-seed.js'))
    if not os.path.exists(script):
        print('   [seed] 缺少 scripts/build-hap-seed.js，跳过内置片库')
        return None
    node = shutil.which('node') or r'C:\Program Files\nodejs\node.exe'
    if not os.path.exists(node) and not shutil.which('node'):
        print('   [seed] 找不到 node，跳过内置片库（开鸿首屏会是空库）')
        return None
    env = dict(os.environ)
    env['KH_SEED_OUT'] = os.path.join(target, 'seed')
    r = subprocess.run([node, script], cwd=os.path.normpath(os.path.join(ROOT, '..')),
                       env=env, capture_output=True, text=True,
                       encoding='utf-8', errors='replace')
    if r.returncode != 0:
        print('   [seed] 生成失败（exit %d）：%s' % (r.returncode, (r.stderr or '').strip()[:300]))
        return None
    for ln in (r.stdout or '').splitlines():
        if ln.strip():
            print(ln)
    return True


def build_into(target):
    """把前端同步到 target 并注入开鸿适配。返回 (中枢地址, 注入命中, 改动文件)。"""
    src = pick_src()
    hub = default_hub()
    if os.path.exists(target):
        shutil.rmtree(target)
    shutil.copytree(src, target, ignore=shutil.ignore_patterns('*.bak', '*.bak-*', '*.orig', '*.tmp'))
    # 1.7.158：app/ 下的手工备份（如 kh-app.js.bak-20261216-1212，296 KB）以前被整包拷进 HAP，
    # 白白撑大安装包还泄露源码；打包一律剔除备份/临时文件，源目录本身不动。
    # 客户包剔除随包文档：lib/*.md 只是源清单编写说明，运行时代码零引用。
    # kh-admin.js 不能删：网站/资源管理的 20 个函数由 kh-app.js 与 kh-core.js 直接调用，删了客户版会 ReferenceError。
    if os.environ.get('KH_DEVUI') != '1':
        dropped = []
        libdir = os.path.join(target, 'lib')
        if os.path.isdir(libdir):
            for root, _dirs, files in os.walk(libdir):
                for f in files:
                    if f.endswith('.md'):
                        os.remove(os.path.join(root, f))
                        dropped.append(f)
        if dropped:
            print('   客户包已剔除随包文档：', ', '.join(dropped))
    hit, touched = inject_main(target, hub)
    inject_edition(target)
    # 版本码按 release.hap 写入前端：HAP 可与桌面端各自演进，不再共用一个数字
    vn, vc = hap_version()
    if vc:
        for f in os.listdir(target):
            if not f.endswith('.js'):
                continue
            p = os.path.join(target, f)
            t0 = open(p, encoding='utf-8').read()
            t1 = re.sub(r'(var KH_APP_CODE\s*=\s*)\d+;', r'\g<1>%d;' % int(vc), t0, count=1)
            if vn:
                t1 = re.sub(r"(var KH_APP_VERSION\s*=\s*')[^']*';", r"\g<1>" + vn + "';", t1, count=1)
            if t1 != t0:
                open(p, 'w', encoding='utf-8', newline='\n').write(t1)
                if f not in touched:
                    touched.append(f)
    # 1.7.199：出厂片库随包（www/seed/vod.jsonl + 分集表）
    build_seed(target)
    return hub, hit, touched


def _snapshot(root):
    out = {}
    for dirpath, _dirs, files in os.walk(root):
        for f in files:
            p = os.path.join(dirpath, f)
            rel = os.path.relpath(p, root).replace('\\', '/')
            out[rel] = hashlib.sha256(open(p, 'rb').read()).hexdigest()
    return out


def check_drift():
    """--check：把前端重新生成到临时目录，与现有 www/ 逐文件比对。

    www/ 是生成物。这里有差异说明它被手改过（或被更早的构建写入），
    下次构建会整目录覆盖 —— 该改的是 app/ 或 platform/kaihong/。"""
    tmp = tempfile.mkdtemp(prefix='khwww_check_')
    try:
        dst = os.path.join(tmp, 'www')
        hub, _hit, _touched = build_into(dst)
        now, fresh = _snapshot(WWW), _snapshot(dst)
        only_now = sorted(set(now) - set(fresh))
        only_new = sorted(set(fresh) - set(now))
        diff = sorted(k for k in (set(now) & set(fresh)) if now[k] != fresh[k])
        print('生成物一致性检查（www/ vs 重新生成）')
        print('  中枢地址：' + hub)
        print('  现有 %d 个文件 / 重新生成 %d 个' % (len(now), len(fresh)))
        if not (only_now or only_new or diff):
            print('  ✔ 一致：www/ 与生成结果完全相同')
            return 0
        for k in only_now[:10]:
            print('  仅现有：' + k)
        for k in only_new[:10]:
            print('  仅生成：' + k)
        for k in diff[:20]:
            print('  内容不同：' + k)
        print('  合计差异 %d 个文件（手改 www/ 会在下次构建被覆盖）'
              % (len(only_now) + len(only_new) + len(diff)))
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    if '--check' in sys.argv:
        sys.exit(check_drift())
    hub, hit, touched = build_into(WWW)
    mods = [t for t in touched if t != 'index.html']

    print('OK 深开鸿 HAP 前端构建完成')
    print('   源：', pick_src())
    print('   产物：', WWW, '（壳页 + %d 个模块改动）' % len(mods) if mods else '（壳页）')
    print('   注入命中：', hit, '· 改动文件：', ', '.join(touched))
    print('   默认中枢地址（已自动写入）：', hub)
    print('   已中和桌面开关并注入 HAP 适配（KH_HARMONY），/api 将自动走桌面中枢')
    print('   下一步：用 DevEco Studio 打开本 harmony/ 工程 → 自动签名 → 运行到 KaihongOS 设备')


if __name__ == '__main__':
    main()
