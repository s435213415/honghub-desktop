/*
 * 硬解能力探测（开鸿端）
 *
 * 为什么要有它：客户报 play-fail 时，我们只能看到"播放失败"，分不清是
 * ①片源坏了 ②这台设备解不了（没硬解底座 / 驱动没匹配 / 节点权限不足）。
 * 以前的做法是一路换源换到全失败再报障，白转半天。
 *
 * 探测思路（借自同类产品 hongying 的诊断面板，只保留零副作用的部分）：
 *  1) 厂商硬解节点：RK 平台 /dev/rkvdec、MPP /dev/mpp_service、/dev/vpu_service；
 *     通用图形设备 /dev/dri、/dev/dri/card0、/dev/dri/renderD128（VAAPI/GL 通路）。
 *     节点在 = 系统具备硬解底座；节点全无但能读到 /proc/cpuinfo = 权限较松、可以再深挖。
 *  2) 手机/平板形态通常不暴露这些节点，硬解由厂商 codec 在系统媒体栈内部完成，
 *     这时结论只能是 "system"（交给系统决定）——不谎报"可用"，也不误报"不可用"。
 *  3) 不做"真创建一次 H.264 解码器"的实测：SDK 26 的 @ohos.multimedia.media 里没有
 *     createAVCodecByMimeType（编译期已证实不存在），为了探测去占一个解码器实例也不划算。
 *     因此结论只到三档，宁可不精确，也不给假数据。
 *
 * 注意：ArkTS 静态方法里不能用 this 引用类成员（arkts-no-standalone-this），统一写类名。
 */

import fs from '@ohos.file.fs';
import deviceInfo from '@ohos.deviceInfo';

/* 1.7.192：HEVC（H.265）能力单独探测。
   之前诊断包里只有「硬解 hardware/system/unknown」，客户报「某些片黑屏」时无法区分
   是片源编码不支持还是硬解没起来 —— 随便哪种都只能换源。这里补一条独立结论：
     ① 系统 codec 配置里登记了 hevc/h265 → hardware（真凭据，读取只是个文本 grep）
     ② 读到 SoC 型号是出厂带 HEVC 硬解的（RK3568/3588 这类）→ likely（可能，不是保证）
     ③ 都拿不到 → unknown，如实写，不编。
   仍然不创建解码器实例（SDK 26 没有 createAVCodecByMimeType，且占实例探测不划算）。 */
export class KhHevc {
  private static last: string = '';
  private static from: string = '';

  private static grep(p: string): boolean {
    try {
      const t: string = fs.readTextSync(p).slice(0, 400000).toLowerCase();
      return t.indexOf('hevc') >= 0 || t.indexOf('h265') >= 0 || t.indexOf('h.265') >= 0 || t.indexOf('x-h265') >= 0;
    } catch (e) {
      return false;
    }
  }

  static probe(): string {
    const paths: string[] = [
      '/vendor/etc/media_codecs.xml',
      '/vendor/etc/media_codecs_kh.xml',
      '/vendor/etc/media_codecs_rk.xml',
      '/vendor/etc/media_codecs_performance.xml',
      '/vendor/etc/codec_config.xml',
      '/system/etc/media_codecs.xml',
      '/etc/media_codecs.xml'
    ];
    for (let i = 0; i < paths.length; i++) {
      if (KhHevc.grep(paths[i])) {
        KhHevc.last = 'hardware';
        KhHevc.from = paths[i];
        return 'hardware';
      }
    }
    try {
      const c: string = fs.readTextSync('/proc/cpuinfo').toLowerCase();
      const socs: string[] = ['rk3568', 'rk3566', 'rk3588', 'rk3399', 'hi3751', 'hi3798'];
      for (let i = 0; i < socs.length; i++) {
        if (c.indexOf(socs[i]) >= 0) {
          KhHevc.last = 'likely';
          KhHevc.from = 'SoC ' + socs[i];
          return 'likely';
        }
      }
      /* 开鸿 PC（真机实测就是戴尔笔记本 Intel i5-6200U）：Skylake 起的 Intel 核显都带 HEVC 8bit 解码，
         这里给 likely 而不是 hardware —— 我们没拿到 codec 配置，只能按平台给个「大概率能」，不冒充实测。 */
      if (c.indexOf('intel') >= 0) {
        KhHevc.last = 'likely';
        KhHevc.from = 'Intel 平台（cpuinfo 无 codec 配置，按平台能力估）';
        return 'likely';
      }
    } catch (e) {}
    KhHevc.last = 'unknown';
    KhHevc.from = '';
    return 'unknown';
  }

  static summary(): string {
    if (KhHevc.last === '') {
      KhHevc.probe();
    }
    if (KhHevc.last === 'hardware') return 'codec 配置登记了 HEVC（' + KhHevc.from + '）';
    if (KhHevc.last === 'likely') return '按 ' + KhHevc.from + ' 估';
    return 'codec 配置与 SoC 信息都读不到（沙箱权限），需真播一部 HEVC 片才能确认';
  }
}

export class KhHwDec {
  /* 结论口径：hardware（硬解底座在）/ system（由系统决定）/ unknown（未知） */
  private static verdict: string = '';
  private static reason: string = '';

  private static node(p: string): string {
    try {
      fs.accessSync(p);
      return 'ok';
    } catch (e) {
      return 'no';
    }
  }

  /* 同步取结论：调用极快（只是几次 access），可直接在 JS 桥上同步返回 */
  static probe(): string {
    const rkv: string = KhHwDec.node('/dev/rkvdec');
    const mpp: string = KhHwDec.node('/dev/mpp_service');
    const vpu: string = KhHwDec.node('/dev/vpu_service');
    const dri: string = KhHwDec.node('/dev/dri');
    const card0: string = KhHwDec.node('/dev/dri/card0');
    const render: string = KhHwDec.node('/dev/dri/renderD128');
    const cpuinfo: string = KhHwDec.node('/proc/cpuinfo');
    const dt: string = String(deviceInfo.deviceType || '');
    const osName: string = String(deviceInfo.distributionOSName || deviceInfo.osFullName || '');

    let verdict: string = 'unknown';
    let reason: string = '';
    /* 1.7.192b：先验一次「肯定不存在的路径」。
       真机（开鸿 PC / Intel i5-6200U）上 rkvdec、mpp_service、vpu_service 三个节点全报 ok —— RK 板子才有这些节点，
       明显不对。若连不存在的路径也报 ok，说明该 SDK 的 fs.accessSync 在沙箱里恒成功，
       那么所有「节点在不在」的结论都不成立，只能如实降级，不能再给客户一个假的 hardware。 */
    const fake: string = KhHwDec.node('/dev/__kh_nonexistent__');
    const trust: boolean = (fake !== 'ok');
    let cpu: string = '';
    try { cpu = fs.readTextSync('/proc/cpuinfo').toLowerCase(); } catch (e) { cpu = ''; }
    const isX86: boolean = (cpu.indexOf('intel') >= 0 || cpu.indexOf('amd') >= 0);

    if (!trust) {
      verdict = 'unknown';
      reason = '沙箱里路径探测恒成功（连不存在的节点也报 ok），节点结论不可信';
      if (isX86) { verdict = 'system'; reason = 'x86 平台（Intel/AMD），硬解由系统媒体栈与核显决定，节点探测不适用'; }
    } else if (isX86) {
      verdict = 'system';
      reason = 'x86 平台（Intel/AMD），硬解由系统媒体栈与核显决定，不走 RK/VAAPI 节点';
    } else if (rkv === 'ok' || mpp === 'ok' || vpu === 'ok') {
      verdict = 'hardware';
      reason = 'RK VPU 节点存在，走 MPP 硬解通路';
    } else if (card0 === 'ok' || render === 'ok') {
      verdict = 'hardware';
      reason = '存在 /dev/dri 图形设备节点（VAAPI/GL 通路可用）';
    } else if (dri === 'ok') {
      verdict = 'hardware';
      reason = '存在 /dev/dri 目录，但没看到 card0/renderD128';
    } else if (dt !== '') {
      /* 手机/平板形态：厂商 codec 在系统媒体栈内部完成，外部看不到节点，
         既不能报"可用"也不能报"不可用"——如实写"由系统决定"，这就是这条结论的价值 */
      verdict = 'system';
      reason = '未暴露硬解节点（' + dt + ' 形态常见），由系统在播放时自行决定，通常软解';
    } else {
      verdict = 'unknown';
      reason = '未取到设备形态信息';
    }
    /* 读不读得到 /proc/cpuinfo 决定我们还能不能往下挖（权限松不松），只作附注 */
    if (cpuinfo !== 'ok' && verdict !== 'hardware') {
      reason += '；/proc/cpuinfo 不可读，沙箱权限较紧';
    }

    KhHwDec.verdict = verdict;
    KhHwDec.reason = reason;

    const hevc: string = KhHevc.probe();
    const hevcNote: string = KhHevc.summary();

    const nodes: Record<string, string> = {
      'rkvdec': rkv,
      'mpp': mpp,
      'vpu': vpu,
      'dri': dri,
      'card0': card0,
      'renderD128': render,
      'cpuinfo': cpuinfo,
      'fakeProbe': fake
    };
    const out: Record<string, Object> = {
      'verdict': verdict,
      'reason': reason,
      'hevc': hevc,
      'hevcNote': hevcNote,
      'deviceType': dt,
      'os': osName,
      'sdkApiVersion': String(deviceInfo.sdkApiVersion || 0),
      'nodes': nodes,
      'at': new Date().toISOString()
    };
    return JSON.stringify(out);
  }

  /* 一句话结论，给诊断包正文用：不追求精确定位，只让读日志的人立刻知道往哪查 */
  static summary(): string {
    if (KhHwDec.verdict === '') {
      KhHwDec.probe();
    }
    return '硬解 ' + KhHwDec.verdict + ' · ' + KhHwDec.reason + ' | ' + KhHevc.summary();
  }
}