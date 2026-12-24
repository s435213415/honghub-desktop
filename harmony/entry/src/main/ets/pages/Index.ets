import webview from '@ohos.web.webview';
import deviceInfo from '@ohos.deviceInfo';
import common from '@ohos.app.ability.common';
import router from '@ohos.router';
import Want from '@ohos.app.ability.Want';
import request from '@ohos.request';
import fs from '@ohos.file.fs';
import notificationManager from '@ohos.notificationManager';
import picker from '@ohos.file.picker';
import util from '@ohos.util';
import http from '@ohos.net.http';
import { KhBridgeStore } from '../common/KhBridgeStore';
import { DlnaNative } from '../common/DlnaNative';
import { HubDiscover } from '../common/HubDiscover';
import { UploadNative } from '../common/UploadNative';
import { KhDiag } from '../common/KhDiag';
import { KhHwDec } from '../common/KhHwDec';
import { HarmonyInstaller } from '../common/HarmonyInstaller';
import { ResStore } from '../common/ResStore';

/* 原生 → JS 的窗口能力桥：
   1) 全屏 + 安全区（刘海 / 状态栏 / 手势条）实时注入，网页据此避让
   2) 屏幕方向由网页调 KHNative.setOrientation 决定（观影锁横屏 / 列表竖屏）
   3) 返回键：网页用 KHNative.setBackHandle(true) 声明"还能退一层"，原生才拦下返回键
   4) JS → 原生代理 KHNative：getDeviceInfo / setOrientation / setBackHandle */

/* 1.7.164：内存 / 核数只在原生侧能拿到真值。
   网页的 navigator.deviceMemory 按规范封顶 8 —— 16GB 的机器也只会报 8，
   navigator.hardwareConcurrency 在 ArkWeb 里也会给偏小的数，于是面板
   把一台 16GB 机器记成 8GB，档位与降档策略跟着判错。改成读 /proc。 */
function khProcText(path: string, cap: number): string {
  try {
    const f = fs.openSync(path, fs.OpenMode.READ_ONLY);
    try {
      /* 注意：本机实测这两个伪文件单次 read 只回 ≤4KB，且文件偏移不会随读推进，
         循环读会把同一段内容重复累加（4 线程被数成 90 核）。所以只读一次。 */
      const buf = new ArrayBuffer(cap);
      const n = fs.readSync(f.fd, buf, { offset: 0, length: cap });
      if (n <= 0) {
        return '';
      }
      return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf.slice(0, n)));
    } finally {
      fs.closeSync(f);
    }
  } catch (e) {
    return '';
  }
}

function khMemGB(): number {
  const txt = khProcText('/proc/meminfo', 8192);
  const m = /MemTotal:\s*(\d+)\s*kB/i.exec(txt);
  if (!m) {
    return 0;
  }
  /* 留一位小数：16GB 条子在系统里通常报 15.x GB（内核/保留内存差） */
  return Math.round(Number(m[1]) / 1048576 * 10) / 10;
}

/* DMI 机型信息：x86 机器在 /sys/class/dmi/id 下有厂商/机型/主板型号/序列号，
   设备侧 deviceInfo 只给 x86_64_system 这种内部代号。ARM 板没有 DMI，读不到返回空串。 */
function khDmi(field: string, def: string): string {
  const v = khProcText('/sys/class/dmi/id/' + field, 256).trim();
  return v || def;
}

function khCores(): number {
  /* 逻辑核数优先取 present（"0-3" 这种，4 字节就能读完），cpuinfo 只作兜底：
     它单次读不满 4 线程的整段内容，会少数。 */
  const pres = khProcText('/sys/devices/system/cpu/present', 64).trim();
  const m = /^(\d+)\s*(?:-\s*(\d+))?/.exec(pres);
  if (m) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (b >= a && b < 4096) {
      return b - a + 1;
    }
  }
  const txt = khProcText('/proc/cpuinfo', 65536);
  if (!txt) {
    return 0;
  }
  const n = txt.split('\n').filter((l: string) => /^\s*processor\s*:/i.test(l)).length;
  return n > 0 ? n : 0;
}

class KHNativeBridge {
  private emitOrientation: (mode: string) => void;

  constructor(emitOrientation: (mode: string) => void) {
    this.emitOrientation = emitOrientation;
  }

  setBackHandle(can: boolean): void {
    KhBridgeStore.canBack = can === true;
  }

  getDeviceInfo(): string {
    let info: Record<string, string> = {
      'osFullName': String(deviceInfo.osFullName || ''),
      'distributionOSName': String(deviceInfo.distributionOSName || ''),
      'distributionOSVersion': String(deviceInfo.distributionOSVersion || ''),
      'sdkApiVersion': String(deviceInfo.sdkApiVersion || 0),
      'deviceType': String(deviceInfo.deviceType || ''),
      'abi': String(deviceInfo.abiList || ''),
      'displayVersion': String(deviceInfo.displayVersion || '')
    };
    return JSON.stringify(info);
  }

  /* mode: landscape / portrait / auto */
  setOrientation(mode: string): void {
    let m: string = String(mode || 'auto');
    /* 2in1 / PC 形态是窗口化桌面，强锁横屏只会得到黑边或缩放的怪画面；
       这类设备一律跟随窗口，观影交给窗口最大化，不抢屏幕方向。 */
    try {
      const dt: string = String(deviceInfo.deviceType || '');
      if (dt === '2in1' || dt === 'pc') {
        m = 'auto';
      }
    } catch (e) {
    }
    KhBridgeStore.orientation = m;
    try {
      this.emitOrientation(m);
    } catch (e) {
    }
  }
}

/* 升级 / 更新下载桥 + 平台浏览桥（JS → 原生代理 KaihongBridge）
   - openUpdatePage(url)：打开中枢下发的更新下载页
   - openSiteMode(url, mode)：平台官网在应用内「平台浏览」页打开（带返回工具栏）
   - openExternal(url)：海外 / 项目站交给系统浏览器，返回 true 表示已发起
   - retryUpgrade(payload)：包体安装器入口。网页传 JSON：{url, sha256, size, versionName, versionCode, token}；
     原生侧交给 HarmonyInstaller 做「下载 → 落盘 → 体积/SHA256 校验 → 拉起系统自更新接口」，
     阶段用 reportState 回推网页。系统未开放安装权限时如实回 failed（带已校验包路径），不谎报成功。 */
class KaihongBridge {
  private controller: webview.WebviewController;
  private uiCtx: common.UIAbilityContext | null = null;
  private installer: HarmonyInstaller | null = null;

  constructor(controller: webview.WebviewController, uiCtx: common.UIAbilityContext | null) {
    this.controller = controller;
    this.uiCtx = uiCtx;
  }

  /* 平台官网：新开应用内浏览页（BrowserPage），顶部自带「← 返回 / 前进 / 刷新 / 回平台列表」 */
  openSiteMode(url: string, mode: string): void {
    if (!url || !/^https?:\/\//i.test(url)) {
      return;
    }
    try {
      router.pushUrl({
        url: 'pages/BrowserPage',
        params: { url: url, mode: String(mode || 'pc') }
      });
    } catch (e) {
      try {
        this.controller.loadUrl(url);
      } catch (x) {
      }
    }
  }

  /* 海外 / 项目站：优先交给系统浏览器；失败返回 false，前端会回退到应用内浏览 */
  openExternal(url: string): boolean {
    if (!url || !/^https?:\/\//i.test(url)) {
      return false;
    }
    if (!this.uiCtx) {
      return false;
    }
    try {
      let want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url
      };
      this.uiCtx.startAbility(want);
      return true;
    } catch (e) {
      return false;
    }
  }

  /* 本机视频播放器（1.7.86）：ArkWeb 自身解码不了的片源（专用编码 / DRM / 部分 mkv）交给系统里的视频应用。
     want 带 video/* 类型，系统会弹「用哪个应用打开」；没有可用应用时 startAbility 抛错，返回 false 由前端如实提示。 */
  openVideo(url: string, mime: string): boolean {
    if (!url) {
      return false;
    }
    if (!this.uiCtx) {
      return false;
    }
    let t: string = 'video/*';
    if (mime && mime.length > 0) {
      t = mime;
    }
    try {
      let want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url,
        type: t
      };
      this.uiCtx.startAbility(want);
      return true;
    } catch (e) {
      return false;
    }
  }

  openUpdatePage(url: string): void {
    try {
      if (url && /^https?:\/\//i.test(url)) {
        // 在当前 WebView 内打开下载页；拉起系统浏览器需 want/URI 授权，留待真机联调
        this.controller.loadUrl(url);
        this.reportState('opened', '已打开更新下载页', 0);
      } else {
        this.reportState('failed', '更新地址无效', 0);
      }
    } catch (e) {
      this.reportState('failed', '打开更新页失败：' + this.errText(e), 0);
    }
  }

  retryUpgrade(payload?: string): void {
    if (!this.uiCtx) {
      this.reportState('failed', '安装失败：拿不到应用上下文', 0);
      return;
    }
    const raw: string = String(payload || '');
    if (raw.length < 2) {
      this.reportState('failed', '缺少更新包信息，请重新检查更新后再试', 0);
      return;
    }
    if (!this.installer) {
      this.installer = new HarmonyInstaller(this.uiCtx, (stage: string, message: string, percent: number) => {
        this.reportState(stage, message, percent);
      });
    }
    this.installer.run(raw);
  }

  /* 已下载的更新包清单（设置页展示 / 重装 / 清理） */
  listSaved(): string {
    if (!this.uiCtx) {
      return '[]';
    }
    if (!this.installer) {
      this.installer = new HarmonyInstaller(this.uiCtx, (stage: string, message: string, percent: number) => {
        this.reportState(stage, message, percent);
      });
    }
    return this.installer.listSaved();
  }

  /* 清更新缓存，返回释放字节数 */
  clearSaved(): string {
    if (!this.uiCtx) {
      return '0';
    }
    if (!this.installer) {
      this.installer = new HarmonyInstaller(this.uiCtx, (stage: string, message: string, percent: number) => {
        this.reportState(stage, message, percent);
      });
    }
    return this.installer.clearSaved();
  }

  /* 重装一个已下载并校验过的包（不需要网络，安装仍要走中枢推送） */
  reinstallSaved(path: string, hub: string, token: string): void {
    const p: string = String(path || '');
    if (!p) {
      this.reportState('failed', '没有选中要重装的安装包', 0);
      return;
    }
    if (!this.uiCtx) {
      this.reportState('failed', '安装失败：拿不到应用上下文', 0);
      return;
    }
    if (!this.installer) {
      this.installer = new HarmonyInstaller(this.uiCtx, (stage: string, message: string, percent: number) => {
        this.reportState(stage, message, percent);
      });
    }
    this.reportState('install', '正在用已下载的包重装…', 100);
    this.installer.reinstall(p, String(hub || ''), String(token || '')).then(() => {
    }).catch((e: Error) => {
      this.reportState('failed', '重装失败：' + String((e && e.message) || e), 0);
    });
  }

  /* F03 把原生侧攒下的页面 / 播放错误回推 Web 问题中心；Web 侧 __khPushNativeIssues 落本机诊断。
     队列已在原生侧去重截断，回推只带类别 / 错误码 / 文案 / 域名，不含片名与完整链接。 */
  pullIssues(): void {
    try {
      const arr: string[] = KhBridgeStore.drainIssues();
      if (!arr.length) {
        return;
      }
      const payload: string = JSON.stringify(arr);
      this.controller.runJavaScript(
        "try{if(window.__khPushNativeIssues)window.__khPushNativeIssues(" + JSON.stringify(payload) + ");}catch(e){}"
      );
    } catch (e) {
    }
  }

  private reportState(stage: string, message: string, percent: number): void {
    try {
      const payload: string = JSON.stringify({ stage: stage, message: message, percent: percent });
      this.controller.runJavaScript(
        "try{if(window.__khUpgradeState)window.__khUpgradeState(" + JSON.stringify(payload) + ");}catch(e){}\n" +
        "try{if(window.__khUpdBannerState)window.__khUpdBannerState(" + JSON.stringify(payload) + ");}catch(e){}"
      );
    } catch (e) {
    }
  }

  /* 问题上报原生通道（1.7.118）：网页侧 fetch 受 CORS / 混合内容限制，走原生 http。
     中枢开启局域网口令后必须带 X-KH-Access-Token，否则一律 401；token 由网页传入。
     结果回推 window.__khRemoteState，前端据此记发送成功 / 失败与退避。 */
  reportIssues(url: string, body: string, token: string): void {
    if (!url || !/^https?:\/\//i.test(url)) {
      this.remoteState(false, '上报地址无效');
      return;
    }
    try {
      let header: Record<string, string> = { 'Content-Type': 'application/json' };
      let tk: string = String(token || '');
      if (tk.length > 0) {
        header['X-KH-Access-Token'] = tk;
      }
      const req: http.HttpRequest = http.createHttp();
      req.request(url, {
        method: http.RequestMethod.POST,
        header: header,
        extraData: String(body || ''),
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 8000,
        readTimeout: 8000
      }).then((resp: http.HttpResponse) => {
        const code: number = Number(resp.responseCode) || 0;
        const ok: boolean = code >= 200 && code < 300;
        req.destroy();
        this.remoteState(ok, ok ? '' : ('HTTP ' + code));
      }).catch((e: Error) => {
        req.destroy();
        this.remoteState(false, this.errText(e));
      });
    } catch (e) {
      this.remoteState(false, this.errText(e));
    }
  }

  private remoteState(ok: boolean, msg: string): void {
    try {
      const payload: string = JSON.stringify({ ok: ok, at: Date.now(), n: 0, error: msg });
      this.controller.runJavaScript(
        "try{if(window.__khRemoteState)window.__khRemoteState(" + JSON.stringify(payload) + ");}catch(e){}"
      );
    } catch (e) {
    }
  }

  private errText(e: Error): string {
    try {
      return String((e && e.message) || e);
    } catch (x) {
      return '';
    }
  }
}

/* 设备端补齐的功能桥（JS → 原生，注册名 KHHap）
   桌面端有 11 类本机能力桥，设备端此前只有方向 / 返回 / 设备信息，
   下载队列、系统通知、环境信息在 HAP 上点了没反应。这里补上三项设备侧能真正落地的能力：
     - getEnv()：设备 / 系统 / 版本信息，供诊断报告与设置页使用
     - notify(title, body)：本地通知（下载完成、更新提醒）
     - 下载：dlAdd / dlList / dlPause / dlResume / dlRemove / dlClear / dlReveal
       文件落在应用沙箱 filesDir/downloads，进度通过 __KH_DL_EVT 推给网页
   受系统限制暂无法闭环的（DLNA 组播、开机自启、全局媒体键、本机文件直读、HAP 静默安装）
   不在本代理里假装实现，前端继续走「当前环境不支持」的既有降级文案。 */
class HapDlItem {
  id: number = 0;
  name: string = '';
  url: string = '';
  path: string = '';
  state: string = 'queued';
  size: number = 0;
  received: number = 0;
  speed: number = 0;
  tries: number = 0;
  header: Record<string, string> | null = null;
  lastRecv: number = 0;
  lastMs: number = 0;
}

class HapBridge {
  private controller: webview.WebviewController;
  private ctx: common.UIAbilityContext | null = null;
  private items: Array<HapDlItem> = [];
  private seq: number = 0;
  private fileSeq: number = 0;
  private dirCache: string = '';
  private dlna: DlnaNative;
  private hubDisc: HubDiscover;
  private upload: UploadNative;

  constructor(controller: webview.WebviewController, ctx: common.UIAbilityContext | null) {
    this.controller = controller;
    this.ctx = ctx;
    /* 诊断日志目录就绪（幂等）：EntryAbility 已 init 过，这里兜住"页面先起来"的顺序 */
    try {
      if (ctx) {
        KhDiag.init(ctx.filesDir);
      }
    } catch (e) {
    }
    this.dlna = new DlnaNative((evtJson: string) => { this.pushCast(evtJson); });
    this.hubDisc = new HubDiscover((evtJson: string) => { this.pushHub(evtJson); });
    this.upload = new UploadNative(ctx ? ctx.filesDir : '', (evtJson: string) => { this.pushUpload(evtJson); });
  }

  /* ===== 1.7.169 后台音频开关 =====
     网页在「真的开始出声」时调 keepAlive('1')，暂停/停止/离开播放器调 keepAlive('0')。
     转到 EntryAbility 去申请 AUDIO_PLAYBACK 长时任务；这里不判断结果，失败由原生打日志。 */
  keepAlive(on: string): string {
    try {
      if (this.ctx) {
        this.ctx.eventHub.emit('khKeepAlive', String(on) === '1' ? '1' : '0');
        return '1';
      }
    } catch (e) {
    }
    return '0';
  }

  /* 冷启动时页面加载晚于 onCreate，深链可能存在 pendingUri 里还没推出去。
     页面就绪后主动问一次，原生把存下的 uri 推回来（空串=没有深链）。 */
  requestDeepLink(): string {
    try {
      if (this.ctx) {
        this.ctx.eventHub.emit('khRequestDeepLink', '');
        return '1';
      }
    } catch (e) {
    }
    return '0';
  }

  /* ===== 包内 rawfile 直读桥（1.7.212 · 脱中枢片库 0 部根因） =====
     现象：1.7.211 在联想开鸿上内置片库「共 0 部」，诊断里 E-SEED ×4 全是
     「内置片库读取失败：Failed to fetch」，而 HAP 里 www/seed 是齐的、门禁也过。
     原因：页面由 Web({src: $rawfile('www/index.html')}) 加载，相对路径被解析成
     resource://rawfile/…，这套设备/ArkWeb 版本上对 resource:// 的 fetch 直接抛
     Failed to fetch（连 400KB 分块都拿不到）。打包没问题，是读取这条路断了。
     这里用资源管理器按 rawfile 根相对路径同步读，绕开 WebView 的 scheme 限制：
     网页传 'www/seed/vod/b000.jsonl' 这样的路径，回文本；读不到回空串，
     网页据此如实记一条失败（不再整库报废）。 */
  readRaw(path: string): string {
    const p: string = String(path || '').replace(/^\/+/, '');
    if (!p || !this.ctx) {
      return '';
    }
    try {
      const buf: Uint8Array = this.ctx.resourceManager.getRawFileContentSync(p);
      if (!buf || buf.length === 0) {
        return '';
      }
      return util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(buf);
    } catch (e) {
      return '';
    }
  }

  /* ===== 采集网络桥（1.7.167 · 开鸿脱中枢采集） =====
     网页侧直接 fetch 采集站会被 CORS / Referer 校验挡掉，ArkWeb 里连响应都拿不到。
     这里用原生 http 直连，只做 GET 取文本，不落盘、不缓存；结果经 __KH_NET_EVT 异步回推。 */
  private netSeq: number = 0;
  netGet(reqJson: string): string {
    const id0 = 'n' + (++this.netSeq);
    let id: string = id0;
    try {
      let req: Record<string, string> = {};
      try { req = JSON.parse(reqJson || '{}') as Record<string, string>; } catch (e) {}
      /* 必须沿用网页侧传入的 id：JS 的 pending 表按它挂回调，换 id 就永远对不上（1.7.167 首版超时根因） */
      if (req && typeof req.id === 'string' && req.id) id = String(req.id);
      const url = String(req.url || '');
      if (!/^https?:\/\//i.test(url)) {
        this.pushNet(id, 0, '', 'bad-url');
        return id;
      }
      const header: Record<string, string> = { 'Accept': '*/*' };
      const hh = req.headers;
      if (hh && typeof hh === 'object') {
        const obj = hh as Record<string, string>;
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
          header[keys[i]] = String(obj[keys[i]]);
        }
      }
      const to = Number(req.timeout) > 0 ? Number(req.timeout) : 12000;
      const client = http.createHttp();
      client.request(url, {
        method: http.RequestMethod.GET,
        header: header,
        connectTimeout: to > 10000 ? 10000 : to,
        readTimeout: to,
        usingCache: false,
        expectDataType: http.HttpDataType.STRING
      }).then((data: http.HttpResponse) => {
        const code = Number(data.responseCode) || 0;
        const ok = code >= 200 && code < 400;
        const body = typeof data.result === 'string' ? data.result : String(data.result);
        /* 1.7.210：文本通道上限 1MB → 4MB。清单本身很小，但部分采集站会把几百个分片
           连同广告段写进一个 m3u8，超 1MB 就被截断，hls.js 解析到末段直接报错。 */
        this.pushNet(id, code, ok ? body.slice(0, 4 * 1024 * 1024) : '', ok ? '' : ('HTTP ' + code));
        try { client.destroy(); } catch (e) {}
      }).catch((e: Error) => {
        this.pushNet(id, 0, '', String(e && e.message ? e.message : e));
        try { client.destroy(); } catch (e2) {}
      });
    } catch (e) {
      this.pushNet(id, 0, '', String(e));
    }
    return id;
  }
  private pushNet(id: string, code: number, body: string, error: string): void {
    const payload = JSON.stringify({ id: id, code: code, body: body, error: error })
      .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    try {
      this.controller.runJavaScript('try{if(window.__KH_NET_EVT)window.__KH_NET_EVT(' + payload + ');}catch(e){}');
    } catch (e) {}
  }

  /* ===== 1.7.171（维护项 #66）：直播 CORS 原生转发 =====
     ArkWeb 直接拉跨域 m3u8 / 分片会被 CORS 拦掉，客户机没中枢时代理也不通。
     这里用原生 http 取二进制（ARRAY_BUFFER）→ base64 → 分块回推给网页，
     网页侧用 hls.js 自定义 loader 消费，等价于"端内转发"，不再依赖中枢。 */
  private binSeq: number = 0;
  netGetB64(reqJson: string): string {
    const id0 = 'b' + (++this.binSeq);
    let id: string = id0;
    try {
      let req: Record<string, string> = {};
      try { req = JSON.parse(reqJson || '{}') as Record<string, string>; } catch (e) {}
      if (req && typeof req.id === 'string' && req.id) id = String(req.id);
      const url = String(req.url || '');
      if (!/^https?:\/\//i.test(url)) {
        this.pushNetBin(id, 0, '', 'bad-url');
        return id;
      }
      const header: Record<string, string> = { 'Accept': '*/*' };
      const hh = req.headers;
      if (hh && typeof hh === 'object') {
        const obj = hh as Record<string, string>;
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
          header[keys[i]] = String(obj[keys[i]]);
        }
      }
      if (req.range) {
        header['Range'] = String(req.range);
      }
      const to = Number(req.timeout) > 0 ? Number(req.timeout) : 15000;
      const client = http.createHttp();
      client.request(url, {
        method: http.RequestMethod.GET,
        header: header,
        connectTimeout: 10000,
        readTimeout: to,
        usingCache: false,
        /* 2300023「Failed to write the received data to the disk or application」：
           API<23 默认 5MB 上限，直播 .ts 分片偶尔超 5MB 就会整片失败。抬到 16MB 兜住。 */
        maxLimit: 16 * 1024 * 1024,
        expectDataType: http.HttpDataType.ARRAY_BUFFER
      }).then((data: http.HttpResponse) => {
        const code = Number(data.responseCode) || 0;
        const ok = code >= 200 && code < 400;
        let b64: string = '';
        if (ok) {
          try {
            const buf: ArrayBuffer = data.result as ArrayBuffer;
            const u8 = new Uint8Array(buf);
            /* 1.7.210：不再截断。原来封 4MB，而播放层注释写明实测 12Mbps 直播一片可达 6MB，
               截断后仍然当「成功」返回，hls.js 拿到半截 TS 只会花屏/反复重试，现场极难定位。
               maxLimit 已抬到 16MB；真超了就让它失败，前端会重试或换源，好过喂坏数据。 */
            const helper = new util.Base64Helper();
            b64 = u8.length > 0 ? helper.encodeToStringSync(u8) : '';
          } catch (e) {
            b64 = '';
          }
        }
        this.pushNetBin(id, code, b64, ok ? '' : ('HTTP ' + code));
        try { client.destroy(); } catch (e) {}
      }).catch((e: Error) => {
        this.pushNetBin(id, 0, '', String(e && e.message ? e.message : e));
        try { client.destroy(); } catch (e2) {}
      });
    } catch (e) {
      this.pushNetBin(id, 0, '', String(e));
    }
    return id;
  }

  private pushNetBin(id: string, code: number, b64: string, error: string): void {
    const meta = JSON.stringify({ id: id, code: code, error: error })
      .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    try {
      this.controller.runJavaScript('try{if(window.__KH_NET_BIN_EVT)window.__KH_NET_BIN_EVT(' + meta + ');}catch(e){}');
    } catch (e) {}
    if (!b64) {
      return;
    }
    /* base64 可能上 MB，按 180KB 分段注入：单次 runJavaScript 过长会卡住 UI 线程 */
    const step = 180 * 1024;
    for (let i = 0; i < b64.length; i += step) {
      const seg = b64.slice(i, i + step);
      try {
        this.controller.runJavaScript('try{if(window.__KH_NET_BIN_CHUNK)window.__KH_NET_BIN_CHUNK(' +
          JSON.stringify(id) + ',' + JSON.stringify(seg) + ');}catch(e){}');
      } catch (e) {
        break;
      }
    }
    try {
      this.controller.runJavaScript('try{if(window.__KH_NET_BIN_END)window.__KH_NET_BIN_END(' + JSON.stringify(id) + ');}catch(e){}');
    } catch (e) {}
  }

  /* ===== 片库原生存储桥（1.7.168）：localStorage 约 5MB 装不下几千部，
     网页把 JSON 切片段后逐片写沙箱文件（filesDir/reslib），条数只受磁盘限制。
     读也是同步的：网页首屏要拿片库，异步回推会先渲染空列表。 ===== */
  private resBase(): string {
    return this.ctx ? this.ctx.filesDir : '';
  }

  resSaveChunk(i: string, text: string): string {
    return ResStore.saveChunk(this.resBase(), Number(i) || 0, String(text || ''));
  }

  resCommit(metaJson: string): string {
    return ResStore.commit(this.resBase(), String(metaJson || ''));
  }

  resMeta(): string {
    return ResStore.meta(this.resBase());
  }

  resChunk(i: string): string {
    return ResStore.chunk(this.resBase(), Number(i) || 0);
  }

  resClear(): string {
    return ResStore.clear(this.resBase());
  }

  /* ===== F07 DLNA 投屏桥：detect / discover / cast，结果经 __KH_CAST_EVT 异步回推 ===== */
  castDetect(): string {
    return this.dlna.detect();
  }

  castDiscover(timeoutMs: string): string {
    return this.dlna.discover(timeoutMs);
  }

  /* ===== 局域网自动发现桥：hubScan 同步受理，结果经 __KH_HUB_EVT 回推 ===== */
  hubScan(timeoutMs: string): string {
    return this.hubDisc.scan(timeoutMs);
  }

  castCast(argJson: string): string {
    return this.dlna.cast(argJson);
  }

  /* ===== F12 局域网收文件桥：起 / 停本机上传服务，收到文件经 __KH_UPLOAD_EVT 回推 ===== */
  uploadStart(): string {
    return this.upload.start();
  }

  uploadStop(): string {
    return this.upload.stop();
  }

  private pushCast(evtJson: string): void {
    try {
      this.controller.runJavaScript(
        'try{if(window.__KH_CAST_EVT)window.__KH_CAST_EVT(' + evtJson + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  private pushHub(evtJson: string): void {
    try {
      this.controller.runJavaScript(
        'try{if(window.__KH_HUB_EVT)window.__KH_HUB_EVT(' + evtJson + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  private pushUpload(evtJson: string): void {
    try {
      this.controller.runJavaScript(
        'try{if(window.__KH_UPLOAD_EVT)window.__KH_UPLOAD_EVT(' + evtJson + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  /* 环境信息：桌面端 khEnvInfo 的同名能力 */
  getEnv(): string {
    let osName: string = String(deviceInfo.distributionOSName || deviceInfo.osFullName || '');
    let osVer: string = String(deviceInfo.distributionOSVersion || '');
    let out: Record<string, Object | null> = {
      'platform': 'harmony',
      /* 与桌面 kh:env-info 同名键对齐，诊断报告两端能用同一套读取逻辑 */
      'sysVersion': (osName + ' ' + osVer).trim(),
      'deviceType': String(deviceInfo.deviceType || ''),
      'writeOk': true,
      'writeDir': this.dlDir(),
      'writeMsg': '',
      'portsExhausted': false,
      'dev': false,
      'diskFreeBytes': null,
      'diskOk': null,
      'osFullName': String(deviceInfo.osFullName || ''),
      'distributionOSName': osName,
      'distributionOSVersion': osVer,
      'sdkApiVersion': String(deviceInfo.sdkApiVersion || 0)
    };
    return JSON.stringify(out);
  }

  /* 硬解能力探测：播放失败时用来区分「源坏了」和「这台设备解不了」。
     同步返回结论 + 节点明细，异步那一步（真创建一次 H.264 解码器）结果会缓存，
     下一次调用就能看到 codec 字段从 pending 变成 ok / fail。 */
  hwDec(): string {
    try {
      return KhHwDec.probe();
    } catch (e) {
      return '{' + JSON.stringify('verdict') + ':' + JSON.stringify('unknown')
        + ',' + JSON.stringify('reason') + ':' + JSON.stringify('探测异常：' + String((e && e.message) || e))
        + '}';
    }
  }

  /* 本地通知：桌面端 khNotify.send 的同名能力 */
  notify(title: string, body: string): string {
    let ok: boolean = false;
    let reason: string = '';
    try {
      let t: string = title ? String(title) : '鸿汇影';
      let b: string = body ? String(body) : '';
      let req: notificationManager.NotificationRequest = {
        id: 1001,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: { title: t, text: b }
        }
      };
      notificationManager.publish(req);
      ok = true;
    } catch (e) {
      reason = String((e && (e as Error).message) || e);
    }
    let out: Record<string, Object> = { 'ok': ok, 'reason': reason };
    return JSON.stringify(out);
  }

  /* ===== 设备端诊断日志（第十二轮）=====
     桌面端有 diag-log.js：日志落盘、崩溃留档、一键打包。设备端此前只有"复制到剪贴板"，
     客户出问题时拿不到任何可发出的文件。这里补三个同步方法（实现在 common/KhDiag.ets）：
       - diagAppend(level, tag, msg)：网页日志写沙箱 diag/app.log（512KB 轮转）
       - diagRead(maxChars)：读末尾一段，供导出诊断包
       - diagInfo()：路径 / 字节数 / 上次是否异常退出
     导出落「下载」目录由网页复用 saveText（系统文件选择器），原生不越权硬写公共目录。 */
  diagAppend(level: string, tag: string, msg: string): string {
    try {
      KhDiag.append(String(level || 'INFO'), String(tag || 'web'), String(msg || ''));
      return JSON.stringify({ 'ok': true, 'ready': KhDiag.isReady() });
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'reason': String((e as Error).message || e) });
    }
  }

  diagRead(maxChars: string): string {
    try {
      let n: number = parseInt(String(maxChars || '20000'), 10);
      if (!(n > 0)) {
        n = 20000;
      }
      let txt: string = KhDiag.read(n);
      return JSON.stringify({ 'ok': true, 'text': txt, 'len': txt.length });
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'text': '', 'len': 0, 'reason': String((e as Error).message || e) });
    }
  }

  diagInfo(): string {
    try {
      return KhDiag.info();
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'dir': '', 'logPath': '', 'logSize': 0, 'crashLast': '' });
    }
  }

  /* 文件导出 / 导入（第十一轮）：
     设备端此前导出备份、诊断报告只能「复制到剪贴板」，导入只能用粘贴文本框（#130 降级版）。
     这里接系统文件选择器，让设备端也能真正落盘 / 读盘：
       - saveText(name, text)：选保存位置，写 UTF-8 文本 → 回推 { ok, path }
       - openText(accept)：选文件，读回文本 → 回推 { ok, text, name }
     同步只返回受理结果 { ok, id }，异步结果经 __KH_FILE_EVT 回推，前端 Promise 收口。 */
  saveText(name: string, text: string): string {
    let id: number = this.fileSeq + 1;
    this.fileSeq = id;
    try {
      if (!this.ctx) {
        return JSON.stringify({ 'ok': false, 'reason': '缺少应用上下文' });
      }
      let fileName: string = String(name || 'honghub.txt').slice(0, 120);
      let opt: picker.DocumentSaveOptions = new picker.DocumentSaveOptions();
      opt.newFileNames = [fileName];
      let dp: picker.DocumentViewPicker = new picker.DocumentViewPicker(this.ctx);
      dp.save(opt).then((uris: Array<string>) => {
        if (!uris || uris.length === 0) {
          this.fileEvent(id, false, '已取消', '', '', '');
          return;
        }
        let uri: string = uris[0];
        try {
          let f = fs.openSync(uri, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
          fs.writeSync(f.fd, String(text || ''));
          fs.closeSync(f);
          this.fileEvent(id, true, '', uri, '', '');
        } catch (e) {
          this.fileEvent(id, false, String((e as Error).message || e), '', '', '');
        }
      }).catch((e: Error) => {
        this.fileEvent(id, false, String((e && e.message) || e), '', '', '');
      });
      return JSON.stringify({ 'ok': true, 'id': id });
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'reason': String((e as Error).message || e) });
    }
  }

  openText(accept: string): string {
    let id: number = this.fileSeq + 1;
    this.fileSeq = id;
    try {
      if (!this.ctx) {
        return JSON.stringify({ 'ok': false, 'reason': '缺少应用上下文' });
      }
      let opt: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
      opt.maxSelectNumber = 1;
      let suffix: string = String(accept || '').replace(/[^0-9a-zA-Z,.]/g, '');
      if (suffix) {
        opt.fileSuffixFilters = suffix.split(',');
      }
      let dp: picker.DocumentViewPicker = new picker.DocumentViewPicker(this.ctx);
      dp.select(opt).then((uris: Array<string>) => {
        if (!uris || uris.length === 0) {
          this.fileEvent(id, false, '已取消', '', '', '');
          return;
        }
        let uri: string = uris[0];
        try {
          let st = fs.statSync(uri);
          let size: number = Number(st.size) || 0;
          if (size <= 0) {
            this.fileEvent(id, false, '文件为空', uri, '', '');
            return;
          }
          if (size > 64 * 1024 * 1024) {
            this.fileEvent(id, false, '文件超过 64 MB，已拒绝读取', uri, '', '');
            return;
          }
          let buf: ArrayBuffer = new ArrayBuffer(size);
          let f = fs.openSync(uri, fs.OpenMode.READ_ONLY);
          fs.readSync(f.fd, buf);
          fs.closeSync(f);
          let dec: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
          let text: string = dec.decodeToString(new Uint8Array(buf));
          let name: string = uri.slice(uri.lastIndexOf('/') + 1);
          this.fileEvent(id, true, '', uri, text, name);
        } catch (e) {
          this.fileEvent(id, false, String((e as Error).message || e), uri, '', '');
        }
      }).catch((e: Error) => {
        this.fileEvent(id, false, String((e && e.message) || e), '', '', '');
      });
      return JSON.stringify({ 'ok': true, 'id': id });
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'reason': String((e as Error).message || e) });
    }
  }

  /* 商店版设备端：本机视频直选 / 批量入片库。
     前端 khOpenLocalVideo 与 khScanLibrary 依赖 window.khLocalFile.pick / scanDir，
     设备端此前没实现这两个方法，商店首页两个主按钮只能提示「仅桌面版可用」。
     这里用系统文件选择器补上：
       - pickVideo()：选 1 个视频 → { ok, path, url, name }
       - pickVideos()：多选视频（≤200）→ { ok, items:[{name,path,url,group}] }
     ArkWeb 已开 fileAccess，前端拿到 uri 可直接交给 <video> 播放。 */
  pickVideo(): string {
    return this.pickVideoFiles(1, 'file');
  }

  pickVideos(): string {
    return this.pickVideoFiles(200, 'list');
  }

  private pickVideoFiles(max: number, kind: string): string {
    let id: number = this.fileSeq + 1;
    this.fileSeq = id;
    try {
      if (!this.ctx) {
        return JSON.stringify({ 'ok': false, 'reason': '缺少应用上下文' });
      }
      let opt: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
      opt.maxSelectNumber = max;
      opt.fileSuffixFilters = ['视频|.mp4,.mkv,.m3u8,.ts,.mov,.avi,.flv,.webm,.m4v,.rmvb'];
      let dp: picker.DocumentViewPicker = new picker.DocumentViewPicker(this.ctx);
      dp.select(opt).then((uris: Array<string>) => {
        if (!uris || uris.length === 0) {
          this.localEvent(id, kind, false, '已取消', '', '', '', '');
          return;
        }
        if (kind === 'file') {
          let uri: string = uris[0];
          let nm: string = uri.slice(uri.lastIndexOf('/') + 1);
          this.localEvent(id, kind, true, '', uri, uri, nm, '');
          return;
        }
        let items: string = '[';
        for (let i = 0; i < uris.length; i++) {
          let uri: string = uris[i];
          let nm: string = uri.slice(uri.lastIndexOf('/') + 1);
          let grp: string = '本机';
          let cut: number = uri.lastIndexOf('/');
          if (cut > 0) {
            let parent: string = uri.substring(0, cut);
            let p2: number = parent.lastIndexOf('/');
            grp = p2 > 0 ? parent.substring(p2 + 1) : parent;
          }
          if (i > 0) {
            items += ',';
          }
          items += '{"name":' + JSON.stringify(nm) + ',"path":' + JSON.stringify(uri) +
            ',"url":' + JSON.stringify(uri) + ',"group":' + JSON.stringify(grp) + '}';
        }
        items += ']';
        this.localEvent(id, kind, true, '', '', '', '', items);
      }).catch((e: Error) => {
        this.localEvent(id, kind, false, String((e && e.message) || e), '', '', '', '');
      });
      return JSON.stringify({ 'ok': true, 'id': id, 'kind': kind });
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'reason': String((e as Error).message || e) });
    }
  }

  /* 结果经 __KH_LOCAL_EVT 回推；payload 手拼 JSON，避免 Record<string, Object> 塞数组的类型约束 */
  private localEvent(id: number, kind: string, ok: boolean, reason: string, path: string, url: string,
                     name: string, itemsJson: string): void {
    let payload: string = '{"id":' + String(id) + ',"kind":' + JSON.stringify(kind) +
      ',"ok":' + (ok ? 'true' : 'false') + ',"reason":' + JSON.stringify(reason) +
      ',"path":' + JSON.stringify(path) + ',"url":' + JSON.stringify(url) +
      ',"name":' + JSON.stringify(name);
    if (itemsJson && itemsJson.length > 0) {
      payload += ',"items":' + itemsJson;
    }
    payload += '}';
    try {
      this.controller.runJavaScript(
        'try{if(window.__KH_LOCAL_EVT)window.__KH_LOCAL_EVT(' + payload + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  private fileEvent(id: number, ok: boolean, reason: string, path: string, text: string, name: string): void {
    let payload: Record<string, Object> = {
      'id': id, 'ok': ok, 'reason': reason, 'path': path, 'text': text, 'name': name
    };
    try {
      this.controller.runJavaScript(
        'try{if(window.__KH_FILE_EVT)window.__KH_FILE_EVT(' + JSON.stringify(payload) + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  private dlDir(): string {
    if (this.dirCache) {
      return this.dirCache;
    }
    let base: string = '';
    try {
      base = this.ctx ? this.ctx.filesDir : '';
    } catch (e) {
      base = '';
    }
    this.dirCache = base + '/downloads';
    try {
      if (base && !fs.accessSync(this.dirCache)) {
        fs.mkdirSync(this.dirCache);
      }
    } catch (e) {
    }
    return this.dirCache;
  }

  private push(evtJson: string): void {
    try {
      this.controller.runJavaScript(
        'try{if(window.__KH_DL_EVT)window.__KH_DL_EVT(' + evtJson + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  private view(): string {
    let list: Array<Record<string, Object>> = [];
    for (let i = 0; i < this.items.length; i++) {
      let it: HapDlItem = this.items[i];
      list.push({
        'id': it.id, 'name': it.name, 'url': it.url, 'state': it.state,
        'size': it.size, 'received': it.received, 'speed': it.speed,
        'tries': it.tries, 'path': it.path
      });
    }
    let out: Record<string, Object> = { 'items': list };
    return JSON.stringify(out);
  }

  dlList(): string {
    return this.view();
  }

  /* 只接受 http(s) 直链；m3u8 是切片清单，设备端不做合并，先明确拒绝而不是假装能下 */
  dlAdd(argJson: string): string {
    let url: string = '';
    let name: string = '';
    let header: Record<string, string> | null = null;
    try {
      let arg: Record<string, Object> = JSON.parse(argJson || '{}') as Record<string, Object>;
      url = String(arg['url'] || '').trim();
      name = String(arg['name'] || '').trim();
      /* 防盗链 / Referer：前端 khDl.add 会带 headers，设备端同样透传给下载任务 */
      let hs: Object | undefined = arg['headers'];
      if (hs) {
        header = hs as Record<string, string>;
      }
    } catch (e) {
      url = '';
    }
    if (!/^https?:\/\//i.test(url)) {
      return JSON.stringify({ 'ok': false, 'reason': '只接受 http / https 直链' });
    }
    if (/\.m3u8(\?|$)/i.test(url)) {
      return JSON.stringify({ 'ok': false, 'reason': '设备端暂不支持合并 m3u8 切片，请用桌面端下载' });
    }
    let it: HapDlItem = new HapDlItem();
    this.seq += 1;
    it.id = this.seq;
    it.url = url.slice(0, 2048);
    let base: string = '';
    try {
      base = url.split('?')[0].split('#')[0];
      base = base.substring(base.lastIndexOf('/') + 1);
      base = decodeURIComponent(base);
    } catch (e) {
      base = '';
    }
    it.name = (name || base || ('download-' + String(it.id))).slice(0, 100);
    it.path = this.dlDir() + '/' + String(it.id) + '-' + it.name;
    it.state = 'queued';
    it.header = header;
    this.items.push(it);
    this.start(it);
    let addEvt: Record<string, Object> = { 'type': 'add', 'id': it.id, 'name': it.name };
    this.push(JSON.stringify(addEvt));
    return JSON.stringify({ 'ok': true, 'id': it.id });
  }

  private start(it: HapDlItem): void {
    if (!this.ctx) {
      it.state = 'failed';
      return;
    }
    let cfg: request.DownloadConfig = {
      url: it.url,
      filePath: it.path,
      enableRoaming: true,
      background: true
    };
    if (it.header) {
      cfg.header = it.header;
    }
    it.lastMs = Date.now();
    it.lastRecv = 0;
    request.downloadFile(this.ctx, cfg).then((task: request.DownloadTask) => {
      it.state = 'downloading';
      task.on('progress', (received: number, total: number) => {
        let now: number = Date.now();
        let recv: number = Number(received) || 0;
        let dt: number = now - it.lastMs;
        /* 速度自己算：DownloadTask 的 progress 只给累计字节，没有瞬时速率 */
        if (dt >= 500) {
          it.speed = Math.max(0, Math.round((recv - it.lastRecv) * 1000 / dt));
          it.lastRecv = recv;
          it.lastMs = now;
        }
        it.received = recv;
        it.size = Number(total) || 0;
        this.push(JSON.stringify({
          'type': 'progress', 'id': it.id, 'received': it.received, 'total': it.size,
          'speed': it.speed
        }));
      });
      task.on('complete', () => {
        it.state = 'done';
        this.push(JSON.stringify({ 'type': 'done', 'id': it.id, 'path': it.path }));
        this.notify('下载完成', it.name);
      });
      task.on('fail', () => {
        it.state = 'failed';
        it.tries += 1;
        this.push(JSON.stringify({ 'type': 'failed', 'id': it.id }));
      });
    }).catch((e: Error) => {
      it.state = 'failed';
      it.tries += 1;
      this.push(JSON.stringify({ 'type': 'failed', 'id': it.id, 'reason': String((e && e.message) || e) }));
    });
  }

  dlRemove(idStr: string): string {
    let id: number = Number(idStr) || 0;
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].id === id) {
        let it: HapDlItem = this.items[i];
        this.items.splice(i, 1);
        try {
          if (it.path && fs.accessSync(it.path)) {
            fs.unlinkSync(it.path);
          }
        } catch (e) {
        }
        return JSON.stringify({ 'ok': true });
      }
    }
    return JSON.stringify({ 'ok': false, 'reason': '队列里没有这条' });
  }

  dlClear(which: string): string {
    let keep: Array<HapDlItem> = [];
    let removed: number = 0;
    for (let i = 0; i < this.items.length; i++) {
      let it: HapDlItem = this.items[i];
      let drop: boolean = false;
      if (which === 'all') {
        drop = true;
      } else if (which === 'failed') {
        drop = it.state === 'failed';
      } else {
        drop = it.state === 'done';
      }
      if (drop) {
        removed += 1;
        try {
          if (it.path && fs.accessSync(it.path)) {
            fs.unlinkSync(it.path);
          }
        } catch (e) {
        }
      } else {
        keep.push(it);
      }
    }
    this.items = keep;
    return JSON.stringify({ 'ok': true, 'removed': removed });
  }

  /* 打开下载目录在设备端不可行（沙箱目录对外不可见），
     改为把落盘位置与文件名交回前端，用户能在文件管理器里按名字找 */
  dlReveal(): string {
    return JSON.stringify({ 'ok': false, 'reason': '设备端下载在应用沙箱内：' + this.dlDir() });
  }
}


@Entry
@Component
struct Index {
  controller: webview.WebviewController = new webview.WebviewController();
  private bridge: KHNativeBridge | null = null;
  private kaihongBridge: KaihongBridge | null = null;
  private hapBridge: HapBridge | null = null;
  private uiCtx: common.UIAbilityContext | null = null;
  private proxiesReady: boolean = false;

  aboutToAppear(): void {
    try {
      this.uiCtx = getContext(this) as common.UIAbilityContext;
      if (this.uiCtx) {
        /* 1.7.162：先要通知授权。不授权时更新完成/下载结束的提醒发不出去，
           客户会以为「点了没反应」。失败不阻断启动。 */
        try {
          notificationManager.requestEnableNotification(this.uiCtx).catch(() => {
          });
        } catch (e) {
        }
        this.bridge = new KHNativeBridge((mode: string) => {
          if (this.uiCtx) {
            this.uiCtx.eventHub.emit('khSetOrientation', mode);
          }
        });
        this.kaihongBridge = new KaihongBridge(this.controller, this.uiCtx);
        this.hapBridge = new HapBridge(this.controller, this.uiCtx);
        this.uiCtx.eventHub.on('khAvoidArea', (data: string) => {
          this.injectAvoidArea(String(data));
        });
        this.uiCtx.eventHub.on('khCaps', (data: string) => {
          this.injectCaps(String(data));
        });
        this.uiCtx.eventHub.on('khBack', () => {
          try {
            this.controller.runJavaScript('try{if(window.__KH_BACK)window.__KH_BACK();}catch(e){}');
          } catch (e) {
          }
        });
        /* 1.7.158（#62）：前后台切换推给页面，页面据此暂停/恢复播放 */
        this.uiCtx.eventHub.on('khPageState', (data: string) => {
          this.injectPageState(String(data));
        });
        /* 1.7.169：深链 honghub:// 传到网页。冷启动时页面可能还没加载完，
           这里用 runJavaScript 直接注入一个函数调用；页面侧会自己排队等 DOM 就绪。 */
        this.uiCtx.eventHub.on('khDeepLink', (data: string) => {
          let u: string = String(data || '');
          if (!u) {
            return;
          }
          let js: string = 'try{if(window.__khDeepLink)window.__khDeepLink(' +
            JSON.stringify(u) + ');}catch(e){}';
          try {
            this.controller.runJavaScript(js);
          } catch (e) {
          }
        });
      }
    } catch (e) {
    }
  }

  aboutToDisappear(): void {
    try {
      if (this.uiCtx) {
        this.uiCtx.eventHub.off('khAvoidArea');
        this.uiCtx.eventHub.off('khBack');
        this.uiCtx.eventHub.off('khPageState');
      }
    } catch (e) {
    }
  }

  /* F03 回到主页（含从「平台浏览」页返回）即把原生侧攒下的错误回推问题中心；队列空则直接返回 */
  onPageShow(): void {
    try {
      if (this.kaihongBridge) {
        this.kaihongBridge.pullIssues();
      }
    } catch (e) {
    }
  }

  /* 把系统版本交给前端，前端据此自动切换适配策略（深开鸿 6.x / 旧系统同一套包） */
  injectOsInfo() {
    let info: Record<string, string> = {
      'osFullName': String(deviceInfo.osFullName || ''),
      'distributionOSName': String(deviceInfo.distributionOSName || ''),
      'distributionOSVersion': String(deviceInfo.distributionOSVersion || ''),
      'sdkApiVersion': String(deviceInfo.sdkApiVersion || 0),
      'deviceType': String(deviceInfo.deviceType || ''),
      /* 1.7.158（#60）：架构 / 完整版本号由原生给出，网页不再按 UA 猜 */
      'abi': String(deviceInfo.abiList || ''),
      'displayVersion': String(deviceInfo.displayVersion || ''),
      'osBuild': String(deviceInfo.osFullName || ''),
      /* 1.7.164：硬件画像也用原生真值，网页侧 deviceMemory 封顶 8 会误判 */
      'cores': String(khCores()),
      'memGB': String(khMemGB()),
      'brand': String(khDmi('sys_vendor', '') || deviceInfo.brand || ''),
      /* 机型取 DMI：设备侧 deviceInfo 只给 x86_64_system 这种内部代号，
         客户报「我这台卡」时认不出来是哪个型号。x86 机器 DMI 里是
         "Dell Inc. / Inspiron 5557" 这种人能认的值；ARM 机器 DMI 不存在，
         自然回落到 productModel。 */
      'model': String(khDmi('product_name', '') || deviceInfo.marketName || deviceInfo.productModel || ''),
      'board': String(khDmi('board_name', '')),
      'serial': String(khDmi('product_serial', '')),
      'productModel': String(deviceInfo.productModel || ''),
      'hardwareModel': String(deviceInfo.hardwareModel || '')
    };
    try {
      this.controller.runJavaScript(
        'window.__KH_OS=' + JSON.stringify(info) + ';' +
        /* 1.7.190：本 HAP 的 Web 组件已 .mediaPlayGestureAccess(false)，
           有声起播不再要求用户手势，网页侧据此不再做「静音起播」。 */
        'window.KH_NATIVE_AUTOPLAY_OK=1;' +
        'try{if(window.applyOsAdapt)applyOsAdapt();}catch(e){}'
      );
    } catch (e) {
    }
  }

  /* 安全区：top/bottom/left/right（vp），网页写进 CSS 变量避让 */
  injectAvoidArea(areaJson: string) {
    try {
      this.controller.runJavaScript(
        'window.__KH_AVOID=' + areaJson + ';' +
        'try{if(window.applySafeArea)applySafeArea(window.__KH_AVOID);}catch(e){}'
      );
    } catch (e) {
    }
  }

  /* 前后台状态：'background' / 'foreground'（#62 页面据此暂停播放） */
  injectPageState(state: string) {
    try {
      this.controller.runJavaScript(
        'window.__KH_PAGE_STATE=' + JSON.stringify(state) + ';' +
        'try{if(window.__KH_ON_PAGE_STATE)window.__KH_ON_PAGE_STATE(' + JSON.stringify(state) + ');}catch(e){}'
      );
    } catch (e) {
    }
  }

  /* 能力表：这台机器实际支持哪些窗口能力（旧系统少哪个，网页就降级哪个） */
  injectCaps(capsJson: string) {
    try {
      this.controller.runJavaScript(
        'window.__KH_CAPS=' + capsJson + ';' +
        'try{if(window.applyOsAdapt)applyOsAdapt(window.__KH_CAPS);}catch(e){}'
      );
    } catch (e) {
    }
  }

  /* 原生 → JS 代理只注册一次。旧实现在 onPageEnd 里注册后立刻 refresh()，
     新内核（深开鸿 5.0.2 / API14 ArkWeb）会每次加载完成都再刷一遍页面，
     形成「加载 → refresh → 再加载」的闪烁循环，代理也会重复注册。
     改为页控制器挂载时注册（onControllerAttached），onPageEnd 只做信息注入。 */
  private registerProxies() {
    if (this.proxiesReady) {
      return;
    }
    try {
      if (this.bridge) {
        this.controller.registerJavaScriptProxy(this.bridge, 'KHNative',
          ['setBackHandle', 'getDeviceInfo', 'setOrientation']);
      }
      if (this.kaihongBridge) {
        this.controller.registerJavaScriptProxy(this.kaihongBridge, 'KaihongBridge',
          ['openUpdatePage', 'retryUpgrade', 'openSiteMode', 'openExternal', 'openVideo', 'pullIssues', 'reportIssues',
            'listSaved', 'clearSaved', 'reinstallSaved']);
      }
      if (this.hapBridge) {
        this.controller.registerJavaScriptProxy(this.hapBridge, 'KHHap',
          ['getEnv', 'notify', 'dlAdd', 'dlList', 'dlRemove', 'dlClear', 'dlReveal', 'saveText', 'openText', 'pickVideo', 'pickVideos',
            'castDetect', 'castDiscover', 'castCast', 'hubScan', 'uploadStart', 'uploadStop',
            'diagAppend', 'diagRead', 'diagInfo', 'hwDec', 'netGet', 'netGetB64',
            'resSaveChunk', 'resCommit', 'resMeta', 'resChunk', 'resClear',
            'keepAlive', 'requestDeepLink', 'readRaw']);
      }
      this.proxiesReady = true;
    } catch (e) {
    }
  }

  build() {
    Column() {
      Web({ src: $rawfile('www/index.html'), controller: this.controller })
        // 允许混合内容，便于 HAP 内前端跨域访问桌面中枢（http）的 /api
        .mixedMode(MixedMode.All)
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .cacheMode(CacheMode.Default)
        /* 1.7.190：放开媒体手势限制。默认 ArkWeb 要求「有声媒体必须由用户手势触发」，
           冷启动/深链进播放页没有手势时 play() 会被拒或秒暂停，前端只能靠「静音起播 + 稍后恢复音量」
           兜，兜不好就变成「画面在走、没声音」。这里关掉后可以直接有声起播。
           前端用 window.KH_NATIVE_AUTOPLAY_OK 感知本开关（见 injectOsInfo）。 */
        .mediaPlayGestureAccess(false)
        // 深开鸿 5.x / 6.x 系统默认可能开启网页智能反色：本应用自带深色主题，
        // 强制关掉反色，避免颜色被反转成浅底、图标发灰
        .darkMode(WebDarkMode.Off)
        .forceDarkAccess(false)
        .onControllerAttached(() => {
          this.registerProxies();
        })
        .onPageEnd(() => {
          this.registerProxies();
          this.injectOsInfo();
          try {
            if (this.uiCtx) {
              this.uiCtx.eventHub.emit('khRequestAvoidArea', '');
              this.uiCtx.eventHub.emit('khRequestCaps', '');
            }
          } catch (e) {
          }
        })
        /* F03 原生页面加载 / HTTP 错误先攒进共享队列，回主页后由 pullIssues 推给 Web 问题中心落诊断 */
        .onErrorReceive((event) => {
          if (event && event.error) {
            let main: boolean = true;
            try {
              main = event.request.isMainFrame();
            } catch (e) {
            }
            if (!main) {
              return;
            }
            let info: string = '';
            let code: number = 0;
            try {
              info = String(event.error.getErrorInfo() || '');
              code = Number(event.error.getErrorCode()) || 0;
            } catch (e) {
            }
            KhBridgeStore.pushIssue('原生页面', String(code), info || ('错误码 ' + String(code)), '');
          }
        })
        .onHttpErrorReceive((event) => {
          if (event && event.response) {
            const code: number = Number(event.response.getResponseCode()) || 0;
            /* 1.7.126：鉴权类与重定向不算缺陷 —— 中枢未带口令的 401、防盗链 403、304 缓存命中
               都在预期内；记进问题库只会淹没真问题（实测一轮 166 条 401）。 */
            if (code === 401 || code === 403 || code === 304 || (code >= 300 && code < 400)) {
              return;
            }
            let url: string = '';
            try {
              url = String(event.request.getRequestUrl() || '');
            } catch (e) {
            }
            KhBridgeStore.pushIssue('原生HTTP', String(code), '站点返回 HTTP ' + String(code), url);
          }
        })
        // 接管前端 JS 的弹窗，让「一键自愈 / 自治 / 播报」等需 confirm/prompt 的功能在深开鸿端可用
        .onAlert((event) => {
          this.getUIContext().showAlertDialog({
            message: event.message,
            confirm: { value: '确定', action: () => {} }
          });
          return true;
        })
        .onConfirm((event) => {
          this.getUIContext().showAlertDialog({
            message: event.message,
            primaryButton: {
              value: '取消',
              action: () => { event.result.handleCancel(); }
            },
            secondaryButton: {
              value: '确定',
              action: () => { event.result.handleConfirm(); }
            }
          });
          return true;
        })
        .onPrompt((event) => {
          this.getUIContext().showAlertDialog({
            message: event.message,
            primaryButton: {
              value: '取消',
              action: () => { event.result.handleCancel(); }
            },
            secondaryButton: {
              value: '确定',
              action: () => { event.result.handlePromptConfirm(event.value); }
            }
          });
          return true;
        })
        /* 网页里 <input type="file"> 在 ArkWeb 不会自己弹系统选择器（需把选中的 file:// uri
           交回内核），设备端「从文件导入备份」以前点了完全没反应。这里接上系统文件选择器。 */
        .onShowFileSelector((event) => {
          try {
            let ctx2: common.UIAbilityContext | null = this.uiCtx;
            if (!ctx2) {
              return false;
            }
            let opt: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
            opt.maxSelectNumber = 1;
            let dp: picker.DocumentViewPicker = new picker.DocumentViewPicker(ctx2);
            dp.select(opt).then((uris: Array<string>) => {
              try {
                event.result.handleFileList(uris && uris.length > 0 ? uris : []);
              } catch (e2) {
              }
            }).catch(() => {
              try {
                event.result.handleFileList([]);
              } catch (e3) {
              }
            });
            return true;
          } catch (e) {
            return false;
          }
        })
        /* 网页内的下载链接（第三方页的「下载」按钮、资源直链）ArkWeb 不会自己落盘，
           以前点了完全没反应。这里接管成应用内下载队列，进度/完成走 khDl 那套。 */
        .onDownloadStart((event) => {
          try {
            let url: string = String(event.url || '');
            if (!url || !this.hapBridge) {
              return;
            }
            let cd: string = String(event.contentDisposition || '');
            let idx: number = cd.indexOf('filename=');
            let nm: string = idx >= 0 ? cd.slice(idx + 9).replace(/["']/g, '').trim() : '';
            if (!nm) {
              nm = url.slice(url.lastIndexOf('/') + 1);
            }
            let req: Record<string, Object> = {
              'url': url,
              'name': nm,
              'mimetype': String(event.mimetype || '')
            };
            this.hapBridge.dlAdd(JSON.stringify(req));
          } catch (e) {
          }
        })
        .width('100%')
        .height('100%')
    }
    .width('100%')
    .height('100%')
  }
}

