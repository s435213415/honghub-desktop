import fs from '@ohos.file.fs';
import hilog from '@ohos.hilog';

/* 设备端诊断日志（HAP / ArkTS）
   桌面端有 diag-log.js：日志落 userData、崩溃留档、可一键打包。
   设备端此前什么也没有——出问题只能靠用户口述，取证全靠截图。

   这里补三件事，并且不假装做到了没做到的事：
     1) 日志落盘：写应用沙箱 filesDir/diag/app.log，无需申请受限权限，一定能写成功。
        超过 512KB 轮转一份 app.log.1（只留一代，避免无限涨）。
     2) 导出：沙箱文件用户看不到，所以导出由网页走 khFile.saveText
        （系统文件选择器，用户可直接存到「下载」目录）。原生只负责给内容。
     3) 异常退出自检：启动写 run.flag，正常退出删除；下次启动若发现 flag 还在且上次是前台，
        说明没走正常退出（崩溃 / 强杀 / 断电），记一条 ERROR 并回给网页提示。
        后台被系统回收属正常调度，只记 INFO 不提示。

   写日志本身失败绝不冒泡到业务：所有入口 catch 后静默，最多丢日志，不影响播放。
   注意 ArkTS 限制：静态方法里不能用 this（用类名），也不能写嵌套函数。 */
export class KhDiag {
  private static dir: string = '';
  private static logPath: string = '';
  private static ready: boolean = false;
  private static crashLast: string = '';
  private static lastLine: string = '';
  private static lastMs: number = 0;
  private static readonly MAX_BYTES: number = 512 * 1024;

  /* ArkTS 的 accessSync 在"路径不存在"时可能直接抛 13900002 而不是返回 false，
     所以统一用 exists() 包一层，避免把"不存在"和"调用失败"混成同一个 catch。 */
  private static exists(p: string): boolean {
    try {
      return fs.accessSync(p) === true;
    } catch (e) {
      return false;
    }
  }

  /* 应用启动时调一次；filesDir 为空说明上下文没拿到，后续全部降级为无日志 */
  static init(filesDir: string): void {
    try {
      let base: string = String(filesDir || '');
      if (!base) {
        KhDiag.ready = false;
        return;
      }
      KhDiag.dir = base + '/diag';
      KhDiag.logPath = KhDiag.dir + '/app.log';
      KhDiag.ensureDir();
      KhDiag.ready = true;
      hilog.info(0x0000, 'HongHub', 'diag ready: %{public}s', KhDiag.logPath);
    } catch (e) {
      KhDiag.ready = false;
      hilog.warn(0x0000, 'HongHub', 'diag init failed: %{public}s', JSON.stringify(e));
    }
  }

  /* 目录建不出来就继续用（append 会自己再试一次），不要把 ready 打成 false */
  private static ensureDir(): void {
    if (!KhDiag.dir) {
      return;
    }
    if (KhDiag.exists(KhDiag.dir)) {
      return;
    }
    try {
      fs.mkdirSync(KhDiag.dir, true);
    } catch (e) {
      // 并发或已存在都会抛，交给 exists 复核
    }
  }

  static isReady(): boolean {
    return KhDiag.ready;
  }

  private static pad2(n: number): string {
    return n < 10 ? ('0' + n) : String(n);
  }

  private static stamp(): string {
    let d: Date = new Date();
    return d.getFullYear() + '-' + KhDiag.pad2(d.getMonth() + 1) + '-' + KhDiag.pad2(d.getDate()) + ' ' +
      KhDiag.pad2(d.getHours()) + ':' + KhDiag.pad2(d.getMinutes()) + ':' + KhDiag.pad2(d.getSeconds());
  }

  private static writeAll(path: string, text: string, append: boolean): void {
    let flag: number = fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE;
    if (append) {
      flag = flag | fs.OpenMode.APPEND;
    } else {
      flag = flag | fs.OpenMode.TRUNC;
    }
    let f = fs.openSync(path, flag);
    try {
      fs.writeSync(f.fd, text);
    } finally {
      fs.closeSync(f);
    }
  }

  /* 写一行。level 用 INFO / WARN / ERROR，tag 用模块名（player / net / lifecycle）。
     3 秒内完全相同的行只写一次：页面可能被 Web 组件重复加载并各写一遍启动基线，
     这类重复对排查没有价值，只会把日志冲淡。 */
  static append(level: string, tag: string, msg: string): void {
    if (!KhDiag.ready) {
      return;
    }
    try {
      KhDiag.ensureDir();
      KhDiag.rotate();
      let lv: string = String(level || 'INFO').toUpperCase().slice(0, 5);
      let tg: string = String(tag || 'app').slice(0, 16);
      let body: string = '[' + lv + '] [' + tg + '] ' + String(msg || '').replace(/\s+/g, ' ');
      let now: number = Date.now();
      if (body === KhDiag.lastLine && (now - KhDiag.lastMs) < 3000) {
        return;
      }
      KhDiag.lastLine = body;
      KhDiag.lastMs = now;
      KhDiag.writeAll(KhDiag.logPath, KhDiag.stamp() + ' ' + body + '\n', true);
    } catch (e) {
    }
  }

  /* 超限就把现役日志挪成 .1，再开新文件。只留一代，避免占满设备存储 */
  private static rotate(): void {
    try {
      if (!KhDiag.exists(KhDiag.logPath)) {
        return;
      }
      let size: number = Number(fs.statSync(KhDiag.logPath).size) || 0;
      if (size <= KhDiag.MAX_BYTES) {
        return;
      }
      let bak: string = KhDiag.logPath + '.1';
      if (KhDiag.exists(bak)) {
        try {
          fs.unlinkSync(bak);
        } catch (e) {
        }
      }
      try {
        fs.renameSync(KhDiag.logPath, bak);
      } catch (e) {
        // 挪不动就清空当前文件，保证后面的日志还能写进来
        KhDiag.writeAll(KhDiag.logPath, '', false);
      }
    } catch (e) {
    }
  }

  /* 读末尾 maxChars 个字符；不返回整个文件，网页只取最近一段发给开发者 */
  static read(maxChars: number): string {
    if (!KhDiag.ready) {
      return '';
    }
    try {
      if (!KhDiag.exists(KhDiag.logPath)) {
        return '';
      }
      let all: string = fs.readTextSync(KhDiag.logPath);
      let max: number = maxChars > 0 ? maxChars : 20000;
      if (all.length > max) {
        return all.slice(all.length - max);
      }
      return all;
    } catch (e) {
      return '';
    }
  }

  /* 启动：先判上次是否异常退出（flag 还在），再写本轮 flag 与启动日志 */
  static begin(ver: string): void {
    if (!KhDiag.ready) {
      return;
    }
    try {
      KhDiag.ensureDir();
      let flag: string = KhDiag.dir + '/run.flag';
      let crashed: boolean = KhDiag.exists(flag);
      if (crashed) {
        let prev: string = '';
        try {
          prev = fs.readTextSync(flag);
        } catch (e) {
          prev = '';
        }
        let phase: string = '';
        let prevVer: string = '';
        try {
          let o: Record<string, Object> = JSON.parse(prev) as Record<string, Object>;
          phase = String(o['phase'] || '');
          prevVer = String(o['ver'] || '');
        } catch (e) {
          phase = '';
        }
        if (phase === 'background') {
          KhDiag.append('INFO', 'lifecycle', '上次在后台被系统回收（正常调度，不计异常）');
        } else if (!phase) {
          /* flag 在、阶段却读不出来：多半是写 flag 途中被断电或强杀，
             没有证据说明前台崩过，不做异常判定，避免每次开机都误报一条。 */
          KhDiag.append('INFO', 'lifecycle', '上次未留下阶段记录（可能被强杀或断电），本轮正常续写');
        } else {
          /* aa force-stop、断电、系统回收都会留下前台 flag，与真崩溃无法区分，
             所以记 WARN 而不是 ERROR，措辞只说「未正常关闭」，不宣称崩溃。 */
          KhDiag.crashLast = '上次未正常关闭（v' + (prevVer || '?') + '，阶段：' + phase + '）';
          KhDiag.append('WARN', 'lifecycle', KhDiag.crashLast);
        }
      }
      KhDiag.writeFlag(String(ver || ''), 'foreground');
      KhDiag.append('INFO', 'lifecycle', '启动 v' + String(ver || '?') +
        (crashed && KhDiag.crashLast ? '（承接上次未正常关闭）' : ''));
    } catch (e) {
    }
  }

  /* 前台 / 后台阶段写进 flag：下次启动据此区分"崩溃"与"后台被回收" */
  static setPhase(p: string): void {
    if (!KhDiag.ready) {
      return;
    }
    try {
      let phase: string = p === 'background' ? 'background' : 'foreground';
      let ver: string = '';
      let flag: string = KhDiag.dir + '/run.flag';
      try {
        if (KhDiag.exists(flag)) {
          let o: Record<string, Object> = JSON.parse(fs.readTextSync(flag)) as Record<string, Object>;
          ver = String(o['ver'] || '');
        }
      } catch (e) {
        ver = '';
      }
      KhDiag.writeFlag(ver, phase);
      KhDiag.append('INFO', 'lifecycle', phase === 'background' ? '进入后台' : '回到前台');
    } catch (e) {
    }
  }

  private static writeFlag(ver: string, phase: string): void {
    let flag: string = KhDiag.dir + '/run.flag';
    let body: string = JSON.stringify({
      'ver': String(ver || ''),
      'phase': phase,
      'ts': new Date().toISOString()
    });
    KhDiag.writeAll(flag, body, false);
  }

  /* 正常退出：留一行日志再删 flag */
  static end(): void {
    if (!KhDiag.ready) {
      return;
    }
    try {
      KhDiag.append('INFO', 'lifecycle', '正常退出');
      let flag: string = KhDiag.dir + '/run.flag';
      if (KhDiag.exists(flag)) {
        fs.unlinkSync(flag);
      }
    } catch (e) {
    }
  }

  /* 给网页的概览：路径 / 字节数 / 上次异常退出摘要 */
  static info(): string {
    let size: number = 0;
    try {
      if (KhDiag.ready && KhDiag.exists(KhDiag.logPath)) {
        size = Number(fs.statSync(KhDiag.logPath).size) || 0;
      }
    } catch (e) {
      size = 0;
    }
    let out: Record<string, Object> = {
      'ok': KhDiag.ready,
      'dir': KhDiag.dir,
      'logPath': KhDiag.logPath,
      'logSize': size,
      'maxBytes': KhDiag.MAX_BYTES,
      'crashLast': KhDiag.crashLast
    };
    return JSON.stringify(out);
  }
}