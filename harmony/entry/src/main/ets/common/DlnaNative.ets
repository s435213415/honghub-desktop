/* F07 HAP 端 DLNA：SSDP 组播发现 → 读设备描述取 AVTransport 控制地址 → SOAP SetAVTransportURI + Play。
   对照桌面 electron-main.js 的 discoverDlna / fetchDeviceDesc / soapAvTransport / castDlna 移植到设备端。
   浏览器层（ArkWeb）没有 UDP 权限，发现与推送都必须放原生侧；前端 khCast 只做 Promise 桥接。

   与桌面版的差异（保守实现，未验证前不假装能成）：
   - 本轮先直推原始 http/https 直链；桌面版的「本机 TCP 只读转发代理」用于解决电视拉不动外网直链 / 跨域 302，
     设备端回源转发留作后续（需手写 HTTP 流式代理），不在本模块内引入未真机验证的 TCP 服务。
   - 设备拒绝、超时、无 AVTransport 控制地址都如实回推 reason，前端据此给文案，不报成功。 */

import socket from '@ohos.net.socket';
import http from '@ohos.net.http';
import util from '@ohos.util';

interface DlnaDevice {
  location: string;
  st: string;
  usn: string;
  server: string;
  name: string;
  model: string;
}

interface SoapResult {
  ok: boolean;
  status: number;
  body: string;
  reason: string;
}

interface DescInfo {
  friendlyName: string;
  modelName: string;
  udn: string;
  controlUrl: string;
}

export class DlnaNative {
  private onEvt: (evtJson: string) => void;
  private decoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });

  constructor(onEvt: (evtJson: string) => void) {
    this.onEvt = onEvt;
  }

  /* 能力探测：能创建 UDP 套接字即视为可做 SSDP（与桌面 kh:cast-detect 同口径） */
  detect(): string {
    try {
      const probe: socket.UDPSocket = socket.constructUDPSocketInstance();
      probe.close().then(() => {}).catch(() => {});
      return JSON.stringify({ 'supported': true, 'via': 'ssdp', 'reason': '设备端可做 SSDP 发现并推送 AVTransport' });
    } catch (e) {
      return JSON.stringify({ 'supported': false, 'reason': 'UDP 不可用：' + this.errText(e) });
    }
  }

  /* SSDP M-SEARCH：组播 239.255.255.250:1900，收 200 OK 按 LOCATION 去重。
     同步返回受理结果 {ok:true, started:true}；设备列表经 __KH_CAST_EVT 异步回推。 */
  discover(timeoutMs: string): string {
    const dur: number = Math.max(1000, Math.min(6000, Number(timeoutMs) || 3200));
    let sock: socket.UDPSocket | null = null;
    const found: Map<string, DlnaDevice> = new Map();
    let settled: boolean = false;

    try {
      sock = socket.constructUDPSocketInstance();
    } catch (e) {
      return JSON.stringify({ 'ok': false, 'reason': 'UDP 套接字创建失败：' + this.errText(e) });
    }

    const finish = (extra: Record<string, Object> | null): void => {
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
      const devices: DlnaDevice[] = Array.from(found.values());
      const emitList = (): void => {
        const payload: Record<string, Object> = {
          'type': 'discover', 'ok': true, 'devices': devices
        };
        if (extra) {
          for (const k of Object.keys(extra)) {
            payload[k] = extra[k];
          }
        }
        this.emit(JSON.stringify(payload));
      };
      /* 收口前补抓设备描述，最多再等 900ms：否则列表先推给前端、friendlyName 后到也无人接收，
         面板上就永远是「未命名设备」。 */
      const pending: Promise<void>[] = [];
      for (const d of devices) {
        if (!d.location || d.name) {
          continue;
        }
        pending.push(this.fetchDesc(d.location).then((info: DescInfo | null) => {
          if (info) {
            if (info.friendlyName) {
              d.name = info.friendlyName;
            }
            if (info.modelName) {
              d.model = info.modelName;
            }
          }
        }).catch(() => {}));
      }
      if (pending.length === 0) {
        emitList();
        return;
      }
      let done: boolean = false;
      const fire = (): void => {
        if (done) {
          return;
        }
        done = true;
        emitList();
      };
      Promise.all(pending).then(() => fire()).catch(() => fire());
      setTimeout(() => fire(), 900);
    };

    sock.on('error', (e: Error) => {
      finish({ 'ok': false, 'reason': 'SSDP 收发失败：' + this.errText(e) + '（检查局域网与 1900/UDP）' });
    });
    sock.on('message', (info: socket.SocketMessageInfo) => {
      try {
        const text: string = this.decoder.decodeToString(new Uint8Array(info.message));
        if (!/HTTP\/1\.1\s*200/i.test(text)) {
          return;
        }
        const loc: RegExpExecArray | null = /LOCATION:\s*(\S+)/i.exec(text);
        if (!loc || !loc[1]) {
          return;
        }
        const key: string = loc[1].trim();
        if (found.has(key)) {
          return;
        }
        const st: RegExpExecArray | null = /ST:\s*(\S+)/i.exec(text);
        const usn: RegExpExecArray | null = /USN:\s*(\S+)/i.exec(text);
        const srv: RegExpExecArray | null = /SERVER:\s*(.+)/i.exec(text);
        const dev: DlnaDevice = {
          location: key,
          st: st ? st[1].trim() : '',
          usn: usn ? usn[1].trim() : '',
          server: srv ? srv[1].trim() : '',
          name: '',
          model: ''
        };
        found.set(key, dev);
        /* 后台补抓友好名，不阻塞收口；拿到后再推一次更新列表 */
        this.fetchDesc(key).then((info) => {
          const d = found.get(key);
          if (d && info) {
            if (info.friendlyName) {
              d.name = info.friendlyName;
            }
            if (info.modelName) {
              d.model = info.modelName;
            }
          }
        }).catch(() => {});
      } catch (e) {
      }
    });

    const searchMsg: string =
      'M-SEARCH * HTTP/1.1\r\n' +
      'HOST: 239.255.255.250:1900\r\n' +
      'MAN: "ssdp:discover"\r\n' +
      'MX: 2\r\n' +
      'ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n';

    const blast = (): void => {
      if (!sock || settled) {
        return;
      }
      try {
        sock.send({ data: searchMsg, address: { address: '239.255.255.250', port: 1900, family: 1 } });
      } catch (e) {
      }
    };

    sock.bind({ address: '0.0.0.0', port: 0, family: 1 }).then(() => {
      try {
        sock!.setExtraOptions({ reuseAddress: true, receiveBufferSize: 8192 });
      } catch (e) {
      }
      blast();
      setTimeout(blast, 420);
      setTimeout(blast, 1250);
    }).catch((e: Error) => {
      finish({ 'ok': false, 'reason': 'UDP 绑定失败：' + this.errText(e) });
    });

    setTimeout(() => { finish(null); }, dur);
    return JSON.stringify({ 'ok': true, 'started': true });
  }

  /* 投屏：抓描述 → controlUrl → SetAVTransportURI → Play。
     同步返回 {ok:true, started:true}；结果经 __KH_CAST_EVT 回推 {ok, device, url, reason}。 */
  cast(argJson: string): string {
    let location: string = '';
    let url: string = '';
    try {
      const arg: Record<string, Object> = JSON.parse(argJson || '{}') as Record<string, Object>;
      location = String(arg['location'] || '').trim();
      url = String(arg['url'] || '').trim();
    } catch (e) {
      location = '';
      url = '';
    }
    if (!location) {
      return JSON.stringify({ 'ok': false, 'reason': '没有选择投屏设备' });
    }
    if (!/^https?:\/\//i.test(url)) {
      return JSON.stringify({ 'ok': false, 'reason': '当前没有可投的片源：请先在播放器里播一个 http/https 流再投屏' });
    }

    const pushResult = (ok: boolean, device: string, direct: string, reason: string): void => {
      this.emit(JSON.stringify({
        'type': 'cast', 'ok': ok, 'device': device, 'url': direct, 'reason': reason
      }));
    };

    this.fetchDesc(location).then((info) => {
      if (!info || !info.controlUrl) {
        pushResult(false, info ? info.friendlyName : '', '', '该设备未暴露 AVTransport 控制地址，可能不支持远程投播');
        return;
      }
      const controlUrl: string = info.controlUrl;
      const title: string = info.friendlyName || '鸿汇影';
      const didl: string =
        '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
        '<item id="0" parentID="-1" restricted="1"><dc:title>' + this.escapeXml(title) + '</dc:title>' +
        '<upnp:class>object.item.videoItem</upnp:class>' +
        '<res protocolInfo="http-get:*:video/mp4:*">' + this.escapeXml(url) + '</res></item></DIDL-Lite>';
      const innerSet: string = '<InstanceID>0</InstanceID><CurrentURI>' + this.escapeXml(url) + '</CurrentURI>' +
        '<CurrentURIMetaData>' + this.escapeXml(didl) + '</CurrentURIMetaData>';
      this.soap(controlUrl, 'SetAVTransportURI', innerSet).then((r1) => {
        if (!r1.ok) {
          const brief: string = String(r1.body || r1.reason || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').slice(0, 120);
          pushResult(false, title, url, '设备拒绝接收片源（' + (r1.status ? 'HTTP ' + String(r1.status) : r1.reason) + '）' + (brief ? '：' + brief : ''));
          return;
        }
        this.soap(controlUrl, 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>').then((r2) => {
          if (!r2.ok) {
            pushResult(false, title, url, '片源已送达，但播放指令被拒（' + (r2.status ? 'HTTP ' + String(r2.status) : r2.reason) + '）');
            return;
          }
          pushResult(true, title, url, '');
        });
      });
    }).catch(() => {
      pushResult(false, '', '', '读取设备描述失败');
    });

    return JSON.stringify({ 'ok': true, 'started': true });
  }

  /* 抓设备描述：friendlyName / modelName / UDN / AVTransport controlURL（相对地址解析成绝对） */
  private fetchDesc(location: string): Promise<DescInfo | null> {
    return new Promise((resolve) => {
      this.httpGetText(location).then((body) => {
        if (!body) {
          resolve(null);
          return;
        }
        const name: RegExpExecArray | null = /<friendlyName[^>]*>([^<]*)<\/friendlyName>/i.exec(body);
        const model: RegExpExecArray | null = /<modelName[^>]*>([^<]*)<\/modelName>/i.exec(body);
        const udn: RegExpExecArray | null = /<UDN[^>]*>([^<]*)<\/UDN>/i.exec(body);
        resolve({
          friendlyName: name ? name[1].trim() : '',
          modelName: model ? model[1].trim() : '',
          udn: udn ? udn[1].trim() : '',
          controlUrl: this.avTransportControlUrl(body, location)
        });
      }).catch(() => resolve(null));
    });
  }

  private avTransportControlUrl(descXml: string, baseUrl: string): string {
    try {
      const services: RegExpMatchArray | null = descXml.match(/<service>[\s\S]*?<\/service>/gi);
      if (!services) {
        return '';
      }
      for (const s of services) {
        if (!/urn:schemas-upnp-org:service:AVTransport:1/i.test(s)) {
          continue;
        }
        const c: RegExpExecArray | null = /<controlURL[^>]*>([^<]+)<\/controlURL>/i.exec(s);
        if (!c || !c[1].trim()) {
          continue;
        }
        return this.resolveUrl(c[1].trim(), baseUrl);
      }
    } catch (e) {
    }
    return '';
  }

  /* 相对控制地址拼绝对地址（与桌面 new URL(rel, base) 同口径；ArkTS 无全局 URL，手写拆分） */
  private resolveUrl(rel: string, base: string): string {
    try {
      if (/^https?:\/\//i.test(rel)) {
        return rel;
      }
      /* 协议必须取自 base 自身（曾写成 https? 反判且按固定 8 位截断，http 地址被拼成 https 并吞掉主机名首字符） */
      const mb: RegExpExecArray | null = /^(https?):\/\/([^\/?#]+)([^?#]*)/i.exec(base);
      if (!mb) {
        return '';
      }
      const proto: string = mb[1].toLowerCase() + '://';
      const host: string = mb[2];
      const basePath: string = mb[3] && mb[3].length > 0 ? mb[3] : '/';
      if (rel.startsWith('/')) {
        return proto + host + rel;
      }
      const lastSlash: number = basePath.lastIndexOf('/');
      const dir: string = lastSlash >= 0 ? basePath.substring(0, lastSlash + 1) : '/';
      return proto + host + dir + rel;
    } catch (e) {
      return '';
    }
  }

  private soap(controlUrl: string, action: string, innerXml: string): Promise<SoapResult> {
    return new Promise((resolve) => {
      if (!/^https?:\/\//i.test(controlUrl)) {
        resolve({ 'ok': false, 'status': 0, 'body': '', 'reason': '设备控制地址不可用' });
        return;
      }
      const body: string = '<?xml version="1.0" encoding="utf-8"?>' +
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
        '<s:Body><u:' + action + ' xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">' + innerXml +
        '</u:' + action + '></s:Body></s:Envelope>';
      const req: http.HttpRequest = http.createHttp();
      req.request(controlUrl, {
        method: http.RequestMethod.POST,
        header: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'SOAPACTION': '"urn:schemas-upnp-org:service:AVTransport:1#' + action + '"'
        },
        extraData: body,
        connectTimeout: 6000,
        readTimeout: 6000
      }).then((resp: http.HttpResponse) => {
        let text: string = '';
        try {
          if (typeof resp.result === 'string') {
            text = resp.result;
          }
        } catch (e) {
        }
        resolve({ 'ok': resp.responseCode === 200, 'status': Number(resp.responseCode) || 0, 'body': text.slice(0, 2000), 'reason': '' });
        req.destroy();
      }).catch((e: Error) => {
        resolve({ 'ok': false, 'status': 0, 'body': '', 'reason': '设备连接失败：' + this.errText(e) });
        req.destroy();
      });
    });
  }

  private httpGetText(url: string): Promise<string | null> {
    return new Promise((resolve) => {
      const req: http.HttpRequest = http.createHttp();
      req.request(url, {
        method: http.RequestMethod.GET,
        header: { 'User-Agent': 'HongHub-Cast/1.0' },
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 1500,
        readTimeout: 1500
      }).then((resp: http.HttpResponse) => {
        let text: string = '';
        try {
          if (typeof resp.result === 'string') {
            text = resp.result;
          }
        } catch (e) {
        }
        resolve(text ? text.slice(0, 65536) : null);
        req.destroy();
      }).catch(() => {
        resolve(null);
        req.destroy();
      });
    });
  }

  private escapeXml(s: string): string {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  private emit(evtJson: string): void {
    try {
      this.onEvt(evtJson);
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
