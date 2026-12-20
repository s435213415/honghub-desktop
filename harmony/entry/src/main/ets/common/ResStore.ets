/* 1.7.168 原生片库存储：把网页侧 kh_vod_res 从 WebView localStorage 搬到应用沙箱文件。
   背景：localStorage 单源约 5MB，片库涨到 4918 部就写不进去（1.7.167 真机 5465→4918 掉档）。
   做法：网页把 JSON 原文切成 ≤900KB 的片段，逐片写 reslib/s{i}.json，最后写 meta.json；
   读的时候按 meta.n 逐片读回拼接。只动片库一个键，其它设置仍走 localStorage。
   为什么同步接口：网页侧 getStore/khSaveResList 是同步语义，异步回推会让首屏拿不到片库。 */
import fs from '@ohos.file.fs';

export class ResStore {
  /* 目录不存在就建；失败返回空串由调用方兜底 */
  private static dir(base: string): string {
    if (!base) {
      return '';
    }
    const d: string = base + '/reslib';
    try {
      if (!fs.accessSync(d)) {
        fs.mkdirSync(d);
      }
      return d;
    } catch (e) {
      try {
        fs.mkdirSync(d);
        return d;
      } catch (e2) {
        return '';
      }
    }
  }

  private static writeText(p: string, text: string): boolean {
    let f: fs.File | null = null;
    try {
      f = fs.openSync(p, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.writeSync(f.fd, text);
      return true;
    } catch (e) {
      return false;
    } finally {
      if (f) {
        try {
          fs.closeSync(f);
        } catch (e3) {
        }
      }
    }
  }

  private static readText(p: string): string {
    try {
      if (!fs.accessSync(p)) {
        return '';
      }
      return fs.readTextSync(p);
    } catch (e) {
      return '';
    }
  }

  /* 写一片：i 从 0 开始；返回 'ok' 或错误串，网页侧不看返回值也能继续 */
  static saveChunk(base: string, i: number, text: string): string {
    const d: string = ResStore.dir(base);
    if (!d) {
      return 'err:no-dir';
    }
    if (!(i >= 0) || i > 9999) {
      return 'err:bad-index';
    }
    return ResStore.writeText(d + '/s' + String(i) + '.json', text) ? 'ok' : 'err:write';
  }

  /* 提交：先写 meta，再删掉上一次多出来的旧分片（本次片数变少时必须删，否则读回旧尾巴） */
  static commit(base: string, metaJson: string): string {
    const d: string = ResStore.dir(base);
    if (!d) {
      return 'err:no-dir';
    }
    let n: number = 0;
    try {
      const m: Record<string, number> = JSON.parse(metaJson || '{}') as Record<string, number>;
      n = Number(m.n) || 0;
    } catch (e) {
      n = 0;
    }
    if (!(n > 0)) {
      return 'err:bad-meta';
    }
    if (!ResStore.writeText(d + '/meta.json', metaJson)) {
      return 'err:write-meta';
    }
    /* 清旧片：s{n}..s{n+32} 逐个试删，删到第一个不存在的就停 */
    for (let k = n; k < n + 32; k++) {
      const p: string = d + '/s' + String(k) + '.json';
      let exist: boolean = false;
      try {
        exist = fs.accessSync(p);
      } catch (e) {
        exist = false;
      }
      if (!exist) {
        break;
      }
      try {
        fs.unlinkSync(p);
      } catch (e2) {
      }
    }
    return 'ok';
  }

  /* meta.json 原文；没有就返回空串（新装或首次升级走这条） */
  static meta(base: string): string {
    const d: string = ResStore.dir(base);
    if (!d) {
      return '';
    }
    return ResStore.readText(d + '/meta.json');
  }

  static chunk(base: string, i: number): string {
    const d: string = ResStore.dir(base);
    if (!d) {
      return '';
    }
    if (!(i >= 0) || i > 9999) {
      return '';
    }
    return ResStore.readText(d + '/s' + String(i) + '.json');
  }

  /* 清空（用户在设置里「清空片库」/ 数据损坏重建时用） */
  static clear(base: string): string {
    const d: string = ResStore.dir(base);
    if (!d) {
      return 'err:no-dir';
    }
    let metaRaw: string = ResStore.readText(d + '/meta.json');
    let n: number = 0;
    try {
      n = Number((JSON.parse(metaRaw || '{}') as Record<string, number>).n) || 0;
    } catch (e) {
      n = 0;
    }
    for (let k = 0; k <= n + 8; k++) {
      const p: string = d + '/s' + String(k) + '.json';
      try {
        if (fs.accessSync(p)) {
          fs.unlinkSync(p);
        }
      } catch (e2) {
      }
    }
    try {
      const mp: string = d + '/meta.json';
      if (fs.accessSync(mp)) {
        fs.unlinkSync(mp);
      }
    } catch (e3) {
    }
    return 'ok';
  }
}