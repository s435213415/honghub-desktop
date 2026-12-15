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
    if (rkv === 'ok' || mpp === 'ok' || vpu === 'ok') {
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

    const nodes: Record<string, string> = {
      'rkvdec': rkv,
      'mpp': mpp,
      'vpu': vpu,
      'dri': dri,
      'card0': card0,
      'renderD128': render,
      'cpuinfo': cpuinfo
    };
    const out: Record<string, Object> = {
      'verdict': verdict,
      'reason': reason,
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
    return '硬解 ' + KhHwDec.verdict + ' · ' + KhHwDec.reason;
  }
}