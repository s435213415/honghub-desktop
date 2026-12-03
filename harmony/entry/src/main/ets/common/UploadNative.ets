/* F12 局域网收文件：设备端起一个本机 HTTP 服务，同 Wi-Fi 的手机浏览器打开页面即可直传文件到应用沙箱。
   - GET /            返回上传表单页（选择文件 → 提交）
   - POST /upload     解析 multipart/form-data，落盘 filesDir/uploads，回执成功页
   - 收到文件经 __KH_UPLOAD_EVT 回推网页端（文件名 / 大小），便于前端在设备端展示「已收到 N 个文件」。
   权限：INTERNET 已在 module.json5 声明；服务只监听本机局域网，不做目录列表、不提供下载，只读上传。 */

import socket from '@ohos.net.socket';
import fs from '@ohos.file.fs';
import connection from '@ohos.net.connection';
import util from '@ohos.util';

interface ConnBuf {
  chunks: Uint8Array[];
  received: number;
  contentLength: number;
  parsed: boolean;
}

export class UploadNative {
  private onEvt: (evtJson: string) => void;
  private filesDir: string;
  private server: socket.TCPSocketServer | null = null;
  private port: number = 0;
  private conns: Map<number, ConnBuf> = new Map();
  private decoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
  private encoder: util.TextEncoder = new util.TextEncoder();

  constructor(filesDir: string, onEvt: (evtJson: string) => void) {
    this.filesDir = filesDir;
    this.onEvt = onEvt;
  }

  /* 启动上传服务。同步返回 {ok:true, started:true}；监听地址经 upload-ready 事件异步回推。 */
  start(): string {
    if (this.server) {
      return JSON.stringify({ 'ok': true, 'started': true, 'already': true });
    }
    const srv: socket.TCPSocketServer = socket.constructTCPSocketServerInstance();
    this.server = srv;

    srv.on('connect', (conn: socket.TCPSocketConnection) => {
      this.handleConnection(conn);
    });
    srv.on('error', (e: Error) => {
      this.emit(JSON.stringify({ 'type': 'upload-error', 'ok': false, 'reason': '上传服务异常：' + this.errText(e) }));
    });

    srv.listen({ address: '0.0.0.0', port: 0, family: 1 }).then(() => {
      srv.getLocalAddress().then((addr: connection.NetAddress) => {
        this.port = Number(addr.port) || 0;
        this.lanIp().then((ip: string) => {
          const url: string = 'http://' + ip + ':' + String(this.port);
          this.emit(JSON.stringify({ 'type': 'upload-ready', 'ok': true, 'ip': ip, 'port': this.port, 'url': url }));
        });
      }).catch(() => {
        this.emit(JSON.stringify({ 'type': 'upload-ready', 'ok': false, 'reason': '取本机地址失败' }));
      });
    }).catch((e: Error) => {
      this.server = null;
      this.emit(JSON.stringify({ 'type': 'upload-ready', 'ok': false, 'reason': '上传端口启动失败：' + this.errText(e) }));
    });

    return JSON.stringify({ 'ok': true, 'started': true });
  }

  stop(): string {
    try {
      if (this.server) {
        this.server.close().then(() => {}).catch(() => {});
      }
    } catch (e) {
    }
    this.server = null;
    this.conns.clear();
    this.emit(JSON.stringify({ 'type': 'upload-stopped', 'ok': true }));
    return JSON.stringify({ 'ok': true });
  }

  private handleConnection(conn: socket.TCPSocketConnection): void {
    const buf: ConnBuf = { chunks: [], received: 0, contentLength: 0, parsed: false };
    this.conns.set(conn.clientId, buf);

    conn.on('message', (info: socket.SocketMessageInfo) => {
      try {
        const chunk: Uint8Array = new Uint8Array(info.message);
        buf.chunks.push(chunk);
        buf.received += chunk.length;
        this.tryHandle(conn, buf);
      } catch (e) {
        this.safeClose(conn);
      }
    });
    conn.on('close', () => {
      this.conns.delete(conn.clientId);
    });
    conn.on('error', () => {
      this.conns.delete(conn.clientId);
      this.safeClose(conn);
    });
  }

  private tryHandle(conn: socket.TCPSocketConnection, buf: ConnBuf): void {
    if (buf.parsed) {
      return;
    }
    /* 先攒出请求头，解析 Content-Length，body 到齐再处理 */
    const headText: string = this.headText(buf);
    if (headText.length === 0) {
      return;
    }
    const cl: RegExpExecArray | null = /Content-Length:\s*(\d+)/i.exec(headText);
    buf.contentLength = cl ? Number(cl[1]) : 0;
    if (buf.contentLength > 0 && buf.received < buf.contentLength) {
      return;
    }
    buf.parsed = true;
    this.dispatch(conn, buf);
  }

  private dispatch(conn: socket.TCPSocketConnection, buf: ConnBuf): void {
    const headEnd: number = this.headEnd(buf);
    const headerText: string = this.headText(buf);
    const blank: number = headerText.indexOf('\r\n\r\n');
    const firstLine: string = headerText.split('\r\n')[0] || '';
    const method: string = firstLine.split(' ')[0] || '';
    const path: string = firstLine.split(' ')[1] || '/';

    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      this.sendHtml(conn, 200, this.pageHtml());
      return;
    }
    if (method === 'POST' && path === '/upload') {
      const ctype: RegExpExecArray | null = /Content-Type:\s*([^\r\n]+)/i.exec(headerText);
      const boundary: string = this.boundaryOf(ctype ? ctype[1] : '');
      const body: Uint8Array = this.bodyBytes(buf, headEnd);
      this.saveMultipart(body, boundary, conn);
      return;
    }
    this.sendHtml(conn, 404, '<h3>404</h3>');
  }

  /* multipart 解析：按 boundary 切段，取第一个带 filename 的段写盘；其余段忽略。 */
  private saveMultipart(body: Uint8Array, boundary: string, conn: socket.TCPSocketConnection): void {
    if (!boundary) {
      this.sendHtml(conn, 400, '<h3>无法识别上传格式</h3>');
      return;
    }
    const enc: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
    const parts: string[] = this.splitBoundary(body, boundary);
    for (const part of parts) {
      if (part.indexOf('filename=') < 0) {
        continue;
      }
      const nameMatch: RegExpExecArray | null = /filename="?([^"\r\n;]*)"?/i.exec(part);
      const fileName: string = this.safeName(nameMatch ? nameMatch[1] : '');
      const bodySep: number = part.indexOf('\r\n\r\n');
      if (!fileName || bodySep < 0) {
        continue;
      }
      const content: string = part.substring(bodySep + 4);
      const bytes: ArrayBuffer = this.encBuf(content);
      const stat: fs.Stat | null = this.writeFile(fileName, bytes);
      if (stat) {
        this.emit(JSON.stringify({
          'type': 'upload-file', 'ok': true, 'name': fileName, 'size': Number(stat.size) || 0
        }));
        this.sendHtml(conn, 200, '<h3>✅ 已收到：' + this.esc(fileName) + '</h3><p>可继续选择下一个文件，或返回设备端查看片库。</p><a href="/">再传一个</a>');
      } else {
        this.sendHtml(conn, 500, '<h3>保存失败，文件未写入</h3>');
      }
      return;
    }
    this.sendHtml(conn, 400, '<h3>没有解析到文件段</h3>');
  }

  private writeFile(fileName: string, bytes: ArrayBuffer): fs.Stat | null {
    try {
      const dir: string = this.filesDir + '/uploads';
      if (!fs.accessSync(dir)) {
        fs.mkdirSync(dir);
      }
      const path: string = dir + '/' + fileName;
      const f = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, bytes);
      fs.closeSync(f);
      return fs.statSync(path);
    } catch (e) {
      return null;
    }
  }

  private pageHtml(): string {
    return '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>传到鸿汇影</title>' +
      '<style>body{font:16px/1.6 system-ui,sans-serif;background:#0f1420;color:#e7ecf5;max-width:560px;margin:40px auto;padding:0 16px}' +
      'h2{margin:0 0 8px}p{color:#93a1bf}.card{background:#1b2233;border:1px solid #334155;border-radius:14px;padding:20px}' +
      'button{border:0;border-radius:10px;padding:12px 18px;background:#2563eb;color:#fff;font-size:16px;cursor:pointer}' +
      'input{display:block;margin:14px 0;color:#cfe0ff}</style></head><body>' +
      '<div class="card"><h2>📤 把文件传到设备</h2>' +
      '<p>手机与设备连同一个 Wi-Fi；选择视频 / 图片后点上传，文件会落到设备端片库目录。</p>' +
      '<form method="post" action="/upload" enctype="multipart/form-data">' +
      '<input type="file" name="file" required multiple>' +
      '<button type="submit">开始上传</button></form></div></body></html>';
  }

  private sendHtml(conn: socket.TCPSocketConnection, code: number, html: string): void {
    const body: ArrayBuffer = this.encBuf(html);
    const head: string = 'HTTP/1.1 ' + String(code) + ' OK\r\n' +
      'Content-Type: text/html; charset=utf-8\r\n' +
      'Content-Length: ' + String(body.byteLength) + '\r\n' +
      'Connection: close\r\n\r\n';
    try {
      conn.send({ data: head }).then(() => {
        conn.send({ data: body }).then(() => {
          this.safeClose(conn);
        }).catch(() => this.safeClose(conn));
      }).catch(() => this.safeClose(conn));
    } catch (e) {
      this.safeClose(conn);
    }
  }

  private headText(buf: ConnBuf): string {
    const end: number = this.headEnd(buf);
    if (end < 0) {
      return '';
    }
    return this.decoder.decodeToString(this.slice(buf, 0, end));
  }

  private headEnd(buf: ConnBuf): number {
    let total: number = 0;
    for (const c of buf.chunks) {
      total += c.length;
    }
    const all: Uint8Array = new Uint8Array(total);
    let off: number = 0;
    for (const c of buf.chunks) {
      all.set(c, off);
      off += c.length;
    }
    const hay: string = this.decoder.decodeToString(all.subarray(0, Math.min(total, 8192)));
    const idx: number = hay.indexOf('\r\n\r\n');
    return idx >= 0 ? idx + 4 : -1;
  }

  private bodyBytes(buf: ConnBuf, headEnd: number): Uint8Array {
    let total: number = 0;
    for (const c of buf.chunks) {
      total += c.length;
    }
    const all: Uint8Array = new Uint8Array(total);
    let off: number = 0;
    for (const c of buf.chunks) {
      all.set(c, off);
      off += c.length;
    }
    return all.subarray(headEnd);
  }

  private slice(buf: ConnBuf, start: number, end: number): Uint8Array {
    const total: number = Math.min(end, this.totalLen(buf));
    const all: Uint8Array = new Uint8Array(total - start);
    let off: number = start;
    for (const c of buf.chunks) {
      if (off >= end) {
        break;
      }
      const cs: number = off - start;
      const take: number = Math.min(c.length, end - off);
      all.set(c.subarray(0, take), cs);
      off += take;
    }
    return all;
  }

  private totalLen(buf: ConnBuf): number {
    let n: number = 0;
    for (const c of buf.chunks) {
      n += c.length;
    }
    return n;
  }

  private boundaryOf(ctype: string): string {
    const m: RegExpExecArray | null = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype || '');
    if (!m) {
      return '';
    }
    return (m[1] || m[2] || '').trim();
  }

  private splitBoundary(body: Uint8Array, boundary: string): string[] {
    const text: string = this.decoder.decodeToString(body);
    const delim: string = '--' + boundary;
    const out: string[] = [];
    let idx: number = text.indexOf(delim);
    while (idx >= 0) {
      const next: number = text.indexOf(delim, idx + delim.length);
      if (next < 0) {
        break;
      }
      out.push(text.substring(idx + delim.length, next));
      idx = next;
    }
    return out;
  }

  private safeName(name: string): string {
    let n: string = String(name || 'upload.bin').replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120);
    if (!n) {
      n = 'upload.bin';
    }
    return n;
  }

  private async lanIp(): Promise<string> {
    try {
      const net: connection.NetHandle = await connection.getDefaultNet();
      const props: connection.ConnectionProperties = await connection.getConnectionProperties(net);
      const addrs: Array<connection.LinkAddress> = props.linkAddresses || [];
      for (const a of addrs) {
        if (a && a.address && a.address.address && !a.address.address.startsWith('127.')) {
          return a.address.address;
        }
      }
    } catch (e) {
    }
    return '127.0.0.1';
  }

  /* Uint8Array → 独立 ArrayBuffer 拷贝（ArkTS 严格类型下 .buffer 不能直接当 ArrayBuffer 用） */
  private encBuf(s: string): ArrayBuffer {
    const u: Uint8Array = this.encoder.encode(s);
    const ab: ArrayBuffer = new ArrayBuffer(u.length);
    new Uint8Array(ab).set(u);
    return ab;
  }

  private esc(s: string): string {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private emit(evtJson: string): void {
    try {
      this.onEvt(evtJson);
    } catch (e) {
    }
  }

  private safeClose(conn: socket.TCPSocketConnection): void {
    try {
      conn.close().then(() => {}).catch(() => {});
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
