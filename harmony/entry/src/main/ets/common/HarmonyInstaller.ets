/* 开鸿端「包体安装器」（1.7.162）：下载 HAP → 断点续传落盘 → 体积/SHA256 校验 → 安装。
 *
 * 权限现实（公开 SDK 26.0.1 + KaihongOS 6.1 真机核对）：
 *   - 公开 API 没有三方应用可用的 HAP 安装接口；@ohos.installer 不存在；
 *   - 设备上只有 com.kaihong.apkinstaller（APK 安装器），没有 HAP 安装器；
 *   - INSTALL_SELF_BUNDLE / INSTALL_BUNDLE 都是系统级权限。
 * 所以安装分两级：
 *   1) 系统若提供 @ohos.installer → updateBundleForSelf（动态 import，缺模块只让本次失败）；
 *   2) 否则请求中枢用 hdc 把包推回本机（POST /api/upgrade/install-self，仅局域网），
 *      轮询 /api/upgrade/install-status 把阶段回推网页。
 * 两级都不成时如实失败，并给出已校验包的落盘路径，不谎报安装成功。
 */

import common from '@ohos.app.ability.common';
import http from '@ohos.net.http';
import fs from '@ohos.file.fs';
import cryptoFramework from '@ohos.security.cryptoFramework';
import bundleManager from '@ohos.bundle.bundleManager';
import Want from '@ohos.app.ability.Want';
import wantConstant from '@ohos.app.ability.wantConstant';

export interface UpgradeInfo {
  url: string;
  fallbackUrl: string;
  sha256: string;
  size: number;
  versionName: string;
  versionCode: number;
  token: string;
  hub: string;
}

export type UpgradeReporter = (stage: string, message: string, percent: number) => void;

export class HarmonyInstaller {
  private ctx: common.UIAbilityContext;
  private report: UpgradeReporter;
  private running: boolean = false;

  constructor(ctx: common.UIAbilityContext, report: UpgradeReporter) {
    this.ctx = ctx;
    this.report = report;
  }

  isRunning(): boolean {
    return this.running;
  }

  /* payload 由网页层传入（JSON 字符串）：
     {url, fallbackUrl, sha256, size, versionName, versionCode, token, hub} */
  run(rawJson: string): void {
    if (this.running) {
      this.report('failed', '安装任务正在进行中，请稍候', 0);
      return;
    }
    this.running = true;
    this.doRun(rawJson).then(() => {
      this.running = false;
    }).catch((e: Error) => {
      this.running = false;
      this.report('failed', '安装失败：' + this.errText(e), 0);
    });
  }

  /* 用已下载并校验过的包重装：不重新下载，直接走安装（系统接口 → 中枢推送） */
  reinstall(path: string, hub: string, token: string): Promise<void> {
    const info: UpgradeInfo = {
      url: '', fallbackUrl: '', sha256: '', size: 0, versionName: '', versionCode: 0,
      token: String(token || ''), hub: String(hub || '').replace(/\/+$/, '')
    };
    if (this.running) {
      this.report('failed', '安装任务正在进行中，请稍候', 0);
      return Promise.resolve();
    }
    this.running = true;
    return this.installHap(path, info).then(() => {
      this.running = false;
    }).catch((e: Error) => {
      this.running = false;
      this.report('failed', '重装失败：' + this.errText(e), 0);
    });
  }

  /* 已下载的更新包清单（设置页展示 / 重装 / 清理） */
  listSaved(): string {
    const out: SavedHap[] = [];
    const dir: string = this.updDir();
    try {
      const names: string[] = fs.listFileSync(dir);
      for (let i: number = 0; i < names.length; i++) {
        const n: string = names[i];
        if (!/\.hap$/i.test(n) || /\.part$/i.test(n)) {
          continue;
        }
        const full: string = dir + '/' + n;
        let size: number = 0;
        let mtime: number = 0;
        try {
          const st: fs.Stat = fs.statSync(full);
          size = Number(st.size) || 0;
          mtime = Number(st.mtime) * 1000;
        } catch (e) {
        }
        out.push({ name: n, path: full, size: size, mtime: mtime });
      }
    } catch (e) {
    }
    return JSON.stringify(out);
  }

  /* 清缓存：删掉已下载的更新包与半截包，返回释放的字节数 */
  clearSaved(): string {
    let freed: number = 0;
    const dir: string = this.updDir();
    try {
      const names: string[] = fs.listFileSync(dir);
      for (let i: number = 0; i < names.length; i++) {
        const full: string = dir + '/' + names[i];
        try {
          freed += Number(fs.statSync(full).size) || 0;
        } catch (e) {
        }
        try {
          fs.unlinkSync(full);
        } catch (e) {
        }
      }
    } catch (e) {
    }
    return String(freed);
  }

  /* 强制清理运行缓存（播放缓存等）留给系统回收，这里只清 update 目录 */
  private updDir(): string {
    return this.ctx.filesDir + '/update';
  }

  private async doRun(rawJson: string): Promise<void> {
    const info: UpgradeInfo = this.parseInfo(rawJson);
    if (!/^https?:\/\//i.test(info.url)) {
      this.report('failed', '更新地址无效，请重新检查更新', 0);
      return;
    }
    this.report('download', '正在下载更新包…' + this.tokTag(info), 0);
    let saved: string = '';
    try {
      saved = await this.fetchToFile(info.url, info, true);
    } catch (e) {
      const firstErr: string = this.errText(e);
      if (info.fallbackUrl.length > 0 && info.fallbackUrl !== info.url) {
        this.report('download', '主地址下载失败（' + firstErr + '），改用备用地址重试…', 0);
        try {
          saved = await this.fetchToFile(info.fallbackUrl, info, false);
        } catch (e2) {
          this.report('failed', '下载更新包失败：' + firstErr + '；备用地址：' + this.errText(e2) + this.tokTag(info), 0);
          return;
        }
      } else {
        this.report('failed', '下载更新包失败：' + firstErr + this.tokTag(info), 0);
        return;
      }
    }
    let size: number = 0;
    try {
      size = Number(fs.statSync(saved).size) || 0;
    } catch (e) {
    }
    if (info.size > 0 && size !== info.size) {
      this.report('failed', '校验失败：安装包体积不符（期望 ' + String(info.size) + ' 字节，实际 ' + String(size) + ' 字节）', 0);
      return;
    }
    this.report('verify', '下载完成（' + String(Math.round(size / 1024)) + ' KB），正在校验 SHA256…', 100);
    const actual: string = this.sha256OfFile(saved);
    const expect: string = String(info.sha256 || '').trim().toLowerCase();
    if (expect.length !== 64) {
      this.report('failed', '校验失败：缺少有效的 SHA256 校验和，已拒绝安装', 0);
      return;
    }
    if (actual !== expect) {
      try {
        fs.unlinkSync(saved);
      } catch (e) {
      }
      this.report('failed', '校验失败：SHA256 不一致（期望 ' + expect.slice(0, 12) + '…，实际 ' + actual.slice(0, 12) + '…），已删除坏包', 0);
      return;
    }
    const finalPath: string = saved;
    this.report('install', '包体校验通过（SHA256 一致），开始安装…', 100);
    await this.installHap(finalPath, info);
  }

  private parseInfo(rawJson: string): UpgradeInfo {
    const out: UpgradeInfo = {
      url: '', fallbackUrl: '', sha256: '', size: 0, versionName: '', versionCode: 0, token: '', hub: ''
    };
    try {
      const o: Record<string, Object> = JSON.parse(rawJson || '{}') as Record<string, Object>;
      out.url = String(o['url'] || '').trim();
      out.fallbackUrl = String(o['fallbackUrl'] || '').trim();
      out.sha256 = String(o['sha256'] || '').trim();
      out.size = Number(o['size'] || 0) || 0;
      out.versionName = String(o['versionName'] || '').trim();
      out.versionCode = Number(o['versionCode'] || 0) || 0;
      out.token = String(o['token'] || '').trim();
      out.hub = String(o['hub'] || '').trim().replace(/\/+$/, '');
    } catch (e) {
    }
    return out;
  }

  /* 下载并按需断点续传：半截包留在 .part，下次带 Range 从断点续。
     服务端 /download/ 已支持 Range（Accept-Ranges: bytes + 206）。 */
  private async fetchToFile(url: string, info: UpgradeInfo, allowResume: boolean): Promise<string> {
    const dir: string = this.updDir();
    try {
      if (!fs.accessSync(dir)) {
        fs.mkdirSync(dir);
      }
    } catch (e) {
    }
    let ver: string = String(info.versionName || 'new').replace(/[^0-9A-Za-z._-]/g, '');
    if (!ver) {
      ver = 'new';
    }
    const part: string = dir + '/HongHubMovie-' + ver + '.hap.part';
    const finalPath: string = dir + '/HongHubMovie-' + ver + '.hap';
    let have: number = 0;
    if (allowResume) {
      try {
        if (fs.accessSync(part)) {
          have = Number(fs.statSync(part).size) || 0;
        }
      } catch (e) {
        have = 0;
      }
    } else {
      try {
        if (fs.accessSync(part)) {
          fs.unlinkSync(part);
        }
      } catch (e) {
      }
    }
    const header: Record<string, string> = {};
    if (info.token.length > 0) {
      header['X-KH-Access-Token'] = info.token;
      header['X-KH-Token'] = info.token;
    }
    if (have > 0) {
      header['Range'] = 'bytes=' + String(have) + '-';
    }
    const req: http.HttpRequest = http.createHttp();
    let total: number = info.size > 0 ? info.size : -1;
    let got: number = 0;
    const chunks: ArrayBuffer[] = [];
    req.on('headersReceive', (h: Object) => {
      try {
        const head: Record<string, Object> = h as Record<string, Object>;
        const cr: string = String(head['content-range'] || '');
        const m: RegExpMatchArray | null = cr.match(/\/(\d+)\s*$/);
        if (m && m.length > 1) {
          total = Number(m[1]) || total;
        } else {
          const cl: number = Number(head['content-length'] || 0) || 0;
          if (cl > 0) {
            total = cl + got;
          }
        }
      } catch (e) {
      }
    });
    req.on('dataReceive', (data: ArrayBuffer) => {
      chunks.push(data);
      got += data.byteLength;
      const base: number = allowResume ? have : 0;
      const seen: number = base + got;
      let pct: number = 0;
      if (total > 0) {
        pct = Math.floor(seen * 100 / total);
        if (pct > 99) {
          pct = 99;
        }
      }
      this.report('download', '正在下载更新包… ' + String(Math.round(seen / 1024)) + ' KB' +
        (total > 0 ? (' / ' + String(Math.round(total / 1024)) + ' KB') : '') +
        (base > 0 ? ('（断点续传自 ' + String(Math.round(base / 1024)) + ' KB）') : ''), pct);
    });
    let respCode: number = 0;
    /* 1.7.162：局域网下载（2.7MB 秒回）时，ArkTS 可能把整个响应体一次性塞进
       resp.result，dataReceive 一次都不触发，于是「拿到了包却当成空响应」。
       这里把 body 兜住：回调没收到数据就用 resp.result。 */
    let body: ArrayBuffer | null = null;
    try {
      const resp: http.HttpResponse = await req.request(url, {
        method: http.RequestMethod.GET,
        header: header,
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 10000,
        readTimeout: 180000,
        usingCache: false
      });
      respCode = Number(resp.responseCode) || 0;
      try {
        const r: Object = resp.result;
        if (r instanceof ArrayBuffer) {
          body = r as ArrayBuffer;
        }
      } catch (e) {
      }
    } finally {
      req.destroy();
    }
    /* 200 = 服务端不支持续传，从头来；206 = 接着上次的位置写 */
    let append: boolean = false;
    if (respCode === 206) {
      append = have > 0;
    } else if (respCode === 200) {
      append = false;
      have = 0;
    } else {
      throw new Error('HTTP ' + String(respCode));
    }
    if (got <= 0 && body !== null) {
      const b: ArrayBuffer = body as ArrayBuffer;
      if (b.byteLength > 0) {
        chunks.push(b);
        got = b.byteLength;
        const seen: number = (append ? have : 0) + got;
        this.report('download', '正在下载更新包… ' + String(Math.round(seen / 1024)) + ' KB' +
          (total > 0 ? (' / ' + String(Math.round(total / 1024)) + ' KB') : ''), total > 0 ? 99 : 50);
      }
    }
    if (got <= 0) {
      throw new Error('返回内容为空');
    }
    const buf: ArrayBuffer = this.concat(chunks, got);
    let file: fs.File;
    if (append) {
      file = fs.openSync(part, fs.OpenMode.READ_WRITE | fs.OpenMode.APPEND);
    } else {
      file = fs.openSync(part, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
    }
    try {
      fs.writeSync(file.fd, buf);
    } finally {
      fs.closeSync(file);
    }
    try {
      if (fs.accessSync(finalPath)) {
        fs.unlinkSync(finalPath);
      }
    } catch (e) {
    }
    fs.renameSync(part, finalPath);
    return finalPath;
  }

  private concat(chunks: ArrayBuffer[], total: number): ArrayBuffer {
    const out: Uint8Array = new Uint8Array(total);
    let off: number = 0;
    for (let i: number = 0; i < chunks.length; i++) {
      const u: Uint8Array = new Uint8Array(chunks[i]);
      out.set(u, off);
      off += u.length;
    }
    return out.buffer as ArrayBuffer;
  }

  /* 大包不走「整包读进内存」，按 1MB 分块喂给摘要，避免 100MB+ 包直接 OOM */
  private sha256OfFile(path: string): string {
    const md: cryptoFramework.Md = cryptoFramework.createMd('SHA256');
    const file: fs.File = fs.openSync(path, fs.OpenMode.READ_ONLY);
    try {
      const st: fs.Stat = fs.statSync(path);
      const size: number = Number(st.size) || 0;
      const step: number = 1024 * 1024;
      const buf: ArrayBuffer = new ArrayBuffer(step);
      let off: number = 0;
      while (off < size) {
        const want: number = Math.min(step, size - off);
        const n: number = fs.readSync(file.fd, buf, { offset: off, length: want });
        if (n <= 0) {
          break;
        }
        const view: Uint8Array = new Uint8Array(buf, 0, n);
        const copy: Uint8Array = new Uint8Array(n);
        copy.set(view);
        md.updateSync({ data: copy });
        off += n;
      }
    } finally {
      fs.closeSync(file);
    }
    const out: cryptoFramework.DataBlob = md.digestSync();
    const bytes: Uint8Array = out.data;
    let hex: string = '';
    for (let i: number = 0; i < bytes.length; i++) {
      const h: string = bytes[i].toString(16);
      hex += h.length < 2 ? ('0' + h) : h;
    }
    return hex.toLowerCase();
  }

  private selfBundle(): string {
    try {
      const bi = bundleManager.getBundleInfoForSelfSync(0);
      return String((bi && bi.name) || '');
    } catch (e) {
      return '';
    }
  }

  private async installHap(path: string, info: UpgradeInfo): Promise<void> {
    /* 1) 系统自更新接口（公开 SDK 无此模块，设备上这里通常直接失败） */
    let moduleErr: string = '';
    try {
      const modName: string = '@ohos.' + 'installer';
      const mod: Record<string, Object> = await import(modName) as Record<string, Object>;
      const inst: Object = mod['default'];
      if (inst) {
        const callable: SystemInstaller = inst as SystemInstaller;
        await callable.updateBundleForSelf([path]);
        this.report('done', '新版本已安装，重新打开应用后生效', 100);
        return;
      }
      moduleErr = '系统安装模块为空';
    } catch (e) {
      moduleErr = this.errText(e);
    }
    /* 2) 求中枢用 hdc 推回来（局域网内可行，设备自己装不了） */
    if (info.hub.length > 0) {
      const pushed: boolean = await this.askHubPush(info);
      if (pushed) {
        return;
      }
    }
    /* 3) 拉起系统「打开方式」界面（客户侧唯一能自助走的路）：
       客户设备没有电脑中枢，也没有安装权限，但把已校验的 hap 以 viewData 交给系统，
       由系统包安装器/文件管理弹出安装确认，用户点一下就装。 */
    if (await this.openSystemInstaller(path)) {
      this.report('install', '已调起系统安装界面，请在设备上点「安装」完成升级（包体已校验通过）', 100);
      return;
    }
    let why: string = '当前系统未向三方应用开放 HAP 安装权限，且中枢未完成推送';
    if (moduleErr.length > 0) {
      why += '；系统安装接口：' + moduleErr.slice(0, 80);
    }
    this.report('failed', '自动安装未完成：' + why + '。已校验的更新包保存在：' + path + '，可用电脑端「开鸿一键推送」覆盖安装', 0);
  }

  /* 把 hap 交给系统安装界面。成功（系统受理了 Want）返回 true，用户仍需在弹窗里点「安装」。 */
  private async openSystemInstaller(path: string): Promise<boolean> {
    try {
      if (!fs.accessSync(path)) {
        return false;
      }
    } catch (e) {
      return false;
    }
    const uri: string = path.indexOf('file://') === 0 ? path : ('file://' + path);
    const wants: Want[] = [
      {
        action: 'ohos.want.action.viewData',
        uri: uri,
        type: 'application/vnd.hap',
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION
      },
      /* 有些机型只认「安装」动作 */
      {
        action: 'ohos.want.action.install',
        uri: uri,
        type: 'application/vnd.hap'
      },
      /* 兜底：交给文件管理打开所在目录，用户自己点包 */
      {
        action: 'ohos.want.action.viewData',
        uri: uri,
        type: 'application/octet-stream'
      }
    ];
    for (let i = 0; i < wants.length; i++) {
      try {
        await this.ctx.startAbility(wants[i]);
        return true;
      } catch (e) {
        /* 换下一种意图 */
      }
    }
    return false;
  }

  /* 请求中枢推送 + 轮询进度。返回 true 表示已经推成功（设备会重启应用）。 */
  private async askHubPush(info: UpgradeInfo): Promise<boolean> {
    const bundle: string = this.selfBundle();
    const body: string = JSON.stringify({ bundle: bundle, versionName: info.versionName });
    let jobId: string = '';
    let startErr: string = '';
    try {
      const r: string = await this.httpJson(info.hub + '/api/upgrade/install-self', 'POST', body, info.token);
      const o: Record<string, Object> = JSON.parse(r) as Record<string, Object>;
      if (o['ok'] === true) {
        jobId = String(o['jobId'] || '');
        this.report('install', '本机没有安装权限，已交给电脑中枢推送（' + (jobId || '任务已启动') + '）…', 100);
      } else {
        startErr = String(o['error'] || '中枢拒绝了安装请求');
      }
    } catch (e) {
      startErr = this.errText(e);
    }
    if (!jobId) {
      if (startErr.length > 0) {
        this.report('install', '中枢推送未启动：' + startErr + '（继续尝试本机安装）', 100);
      }
      return false;
    }
    /* 轮询：中枢那边 hdc install 一般 10~30 秒，给 90 秒窗口 */
    const deadline: number = Date.now() + 90000;
    while (Date.now() < deadline) {
      await this.sleep(2500);
      try {
        const r: string = await this.httpJson(info.hub + '/api/upgrade/install-status?id=' + encodeURIComponent(jobId), 'GET', '', info.token);
        const o: Record<string, Object> = JSON.parse(r) as Record<string, Object>;
        const state: string = String(o['state'] || '');
        const step: string = String(o['step'] || '');
        if (state === 'done') {
          this.report('done', '电脑中枢已推送安装完成，重新打开应用即生效', 100);
          return true;
        }
        if (state === 'error') {
          this.report('install', '中枢推送失败：' + step, 100);
          return false;
        }
        this.report('install', '中枢推送中：' + (step || '处理中…'), 100);
      } catch (e) {
      }
    }
    this.report('install', '中枢推送超时，仍在后台继续（可稍后重启应用查看版本）', 100);
    return false;
  }

  private httpJson(url: string, method: string, body: string, token: string): Promise<string> {
    return new Promise<string>((resolve: (v: string) => void, reject: (e: Error) => void) => {
      const header: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token.length > 0) {
        header['X-KH-Access-Token'] = token;
      }
      const req: http.HttpRequest = http.createHttp();
      const opt: http.HttpRequestOptions = {
        method: method === 'POST' ? http.RequestMethod.POST : http.RequestMethod.GET,
        header: header,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 6000,
        readTimeout: 15000,
        usingCache: false
      };
      if (method === 'POST') {
        opt.extraData = body;
      }
      req.request(url, opt).then((resp: http.HttpResponse) => {
        const code: number = Number(resp.responseCode) || 0;
        const text: string = String(resp.result || '');
        req.destroy();
        if (code >= 200 && code < 300) {
          resolve(text);
        } else {
          reject(new Error('HTTP ' + String(code) + (text ? (' ' + text.slice(0, 120)) : '')));
        }
      }).catch((e: Error) => {
        req.destroy();
        reject(new Error(this.errText(e)));
      });
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve: () => void) => {
      setTimeout(() => {
        resolve();
      }, ms);
    });
  }

  private tokTag(info: UpgradeInfo): string {
    return info.token.length > 0 ? ('（口令 ' + String(info.token.length) + ' 位）') : '（未带口令）';
  }

  private errText(e: Error): string {
    try {
      return String((e && e.message) || e);
    } catch (x) {
      return '';
    }
  }
}

interface SavedHap {
  name: string;
  path: string;
  size: number;
  mtime: number;
}

/* 与系统 @ohos.installer 的 updateBundleForSelf 对齐的最小接口（本地声明，避免依赖系统 SDK 类型） */
interface SystemInstaller {
  updateBundleForSelf(hapFilePaths: Array<string>): Promise<void>;
}