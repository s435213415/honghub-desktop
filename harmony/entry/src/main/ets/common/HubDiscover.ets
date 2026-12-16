/* 局域网自动发现 · 设备端（开鸿 HAP）
   对应桌面 scripts/discover-probe.js 与 server/discover.js：
   往 UDP 18787 广播 'HONGHUB?'，中枢收到立刻单播回一包 JSON
   { m:'HONGHUB/1', name, hubPort, urls:[], ver, code, buildId }。

   为什么放原生侧：ArkWeb 里拿不到 UDP，和 SSDP 投屏同理，只能在 ArkTS 做。
   与 DlnaNative 的差异（保守实现，未真机验证前不假装能成）：
     - 只做「问 + 收」，不长期监听广播心跳；发现超时就如实返回空列表，
       由前端提示「没找到中枢，检查是否同网段 / 中枢是否在跑」。
     - 广播地址只用 255.255.255.255（部分路由会丢），所以连发三次提高命中率。 */

import socket from '@ohos.net.socket';
import util from '@ohos.util';

interface HubHit {
  name: string;
  urls: string[];
  ver: string;
  code: number;
  buildId: string;
  from: string;
}

export class HubDiscover {
  private onEvt: (evtJson: string) => void;
  private decoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });

  constructor(onEvt: (evtJson: string) => void) {
    this.onEvt = onEvt;
  }

  private errText(e: Object | null): string {
    try {
      if (e instanceof Error) {
        return e.message;
      }
    } catch (x) {
    }
    return String(e);
  }

  private emit(json: string): void {
    try {
      this.onEvt(json);
    } catch (e) {
    }
  }

  /* 同步返回受理结果 {ok:true, started:true}；结果经 __KH_HUB_EVT 异步回推 {type:'scan', ok, hubs:[]} */
  scan(timeoutMs: string): string {
    const dur: number = Math.max(800, Math.min(5000, Number(timeoutMs) || 2000));
    let sock: socket.UDPSocket | null = null;
    const found: Map<string, HubHit> = new Map();
    let settled: boolean = false;

    try {
      sock = socket.constructUDPSocketInstance();
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'reason': 'UDP 套接字创建失败：' + this.errText(e) });
    }

    const finish = (errMsg: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        if (sock) {
          sock.close().then(() => {}).catch(() => {});
        }
      } catch (e) {
      }
      const hubs: HubHit[] = Array.from(found.values());
      const payload: Record<string, Object> = {
        'type': 'scan',
        'ok': errMsg === '',
        'hubs': hubs,
        'reason': errMsg
      };
      this.emit(JSON.stringify(payload));
    };

    sock.on('error', (e: Error) => {
      finish('UDP 收发失败：' + this.errText(e) + '（检查局域网与 18787/UDP）');
    });

    sock.on('message', (info: socket.SocketMessageInfo) => {
      try {
        const text: string = this.decoder.decodeToString(new Uint8Array(info.message));
        const raw: Record<string, Object> = JSON.parse(text) as Record<string, Object>;
        if (String(raw['m'] || '') !== 'HONGHUB/1') {
          return;
        }
        /* 同一台中枢会在多张网卡上各回一包（有线 / WLAN / 虚拟网卡），按 名字+端口 去重 */
        const key: string = String(raw['name'] || '?') + '|' + String(raw['hubPort'] || 0);
        if (found.has(key)) {
          return;
        }
        const urls: string[] = [];
        const list: Object[] = (raw['urls'] || []) as Object[];
        for (const u of list) {
          const s: string = String(u || '');
          if (s) {
            urls.push(s);
          }
        }
        const hit: HubHit = {
          name: String(raw['name'] || ''),
          urls: urls,
          ver: String(raw['ver'] || ''),
          code: Number(raw['code'] || 0),
          buildId: String(raw['buildId'] || ''),
          from: ''
        };
        found.set(key, hit);
      } catch (e) {
      }
    });

    const probe: string = 'HONGHUB?';
    const blast = (): void => {
      if (!sock || settled) {
        return;
      }
      try {
        sock.send({ data: probe, address: { address: '255.255.255.255', port: 18787, family: 1 } });
      } catch (e) {
      }
    };

    sock.bind({ address: '0.0.0.0', port: 0, family: 1 }).then(() => {
      try {
        sock!.setExtraOptions({ reuseAddress: true, receiveBufferSize: 8192, broadcast: true });
      } catch (e) {
      }
      blast();
      setTimeout(blast, 400);
      setTimeout(blast, 1200);
    }).catch((e: Error) => {
      finish('UDP 绑定失败：' + this.errText(e));
    });

    setTimeout(() => {
      if (found.size === 0) {
        finish('同网段没发现中枢：确认中枢那台机器在跑、两台在同一网段、防火墙放行 UDP 18787');
      } else {
        finish('');
      }
    }, dur);

    return JSON.stringify({ 'ok': true, 'started': true });
  }
}