/* 鸿汇影 · 分片编码体检：判断设备端「起播 2 秒就停 / 有声无画」是不是编码不支持（H.265）
   用法（工程根目录）： node scripts/probe-codec.js "<m3u8 地址>"
   做法：用桌面 Chrome 的完整 UA + Referer 拉清单与首分片（部分 CDN 会按 UA 返回假图），
        再解析 MPEG-TS 的 PAT/PMT，读出 stream_type：
          0x1B = H.264 / AVC      0x24 = H.265 / HEVC      0x0F = AAC(音频)
   为什么要这么判：设备端 ArkWeb 报 MEDIA_ERR_SRC_NOT_SUPPORTED + PIPELINE_ERROR_EXTERNAL_RENDERER_FAILED，
   典型就是硬解不支持 H.265；只看「清单能下、首包是 #EXTM3U」会把它当成好源。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

function uaOf(u) {
  try { const x = new URL(u); return 'https://' + x.host + '/'; } catch (e) { return ''; }
}

async function grab(url, timeout) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: uaOf(url), Accept: '*/*' },
    signal: AbortSignal.timeout(timeout || 20000),
    redirect: 'follow'
  });
  return r;
}

function parseTs(buf) {
  const ST = { 0x1b: 'H.264/AVC', 0x24: 'H.265/HEVC', 0x0f: 'AAC', 0x11: 'AAC-LATM', 0x03: 'MP3', 0x81: 'AC-3', 0x15: 'ID3' };
  const P = 188;
  const n = Math.floor(buf.length / P);
  const pmtPids = new Set();
  const types = new Set();
  for (let i = 0; i < n; i++) {
    const o = i * P;
    if (buf[o] !== 0x47) continue;
    const pid = ((buf[o + 1] & 0x1f) << 8) | buf[o + 2];
    const pusi = (buf[o + 1] & 0x40) !== 0;
    const afc = (buf[o + 3] >> 4) & 0x3;
    let p = o + 4;
    if (afc === 2 || afc === 3) p += 1 + buf[p];
    if (!pusi || p >= o + P) continue;
    const sec = p + 1 + buf[p]; // 跳过 pointer_field
    if (pid === 0) {
      const end = Math.min(o + P, sec + 3 + (((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2]) - 4);
      for (let q = sec + 8; q < end - 3; q += 4) {
        const prog = (buf[q] << 8) | buf[q + 1];
        const ppid = ((buf[q + 2] & 0x1f) << 8) | buf[q + 3];
        if (prog !== 0) pmtPids.add(ppid);
      }
    } else if (pmtPids.has(pid)) {
      const slen = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
      const end = sec + 3 + slen - 4;
      let q = sec + 12; // 跳过 program_info
      while (q < end - 4) {
        const st = buf[q];
        const eslen = ((buf[q + 3] & 0x0f) << 8) | buf[q + 4];
        types.add(ST[st] || ('0x' + st.toString(16)));
        q += 5 + eslen;
      }
    }
  }
  return { pmtPids: [...pmtPids], types: [...types] };
}

(async () => {
  const url = process.argv[2];
  if (!url) { console.error('用法：node scripts/probe-codec.js "<m3u8>"'); process.exit(1); }
  try {
    const r = await grab(url);
    if (!r.ok) { console.log('清单 HTTP ' + r.status); return; }
    const txt = await r.text();
    console.log('清单 ' + txt.length + ' 字节 · 加密=' + (/#EXT-X-KEY[^\r\n]*METHOD=(AES-128|SAMPLE-AES)/i.test(txt) ? '是' : '否'));
    const seg = (txt.split(/\r?\n/).map((s) => s.trim()).find((l) => l && l.charAt(0) !== '#' && /^https?:|\.(ts|jpeg|jpg|m4s)/i.test(l)) || '');
    if (!seg) { console.log('清单里没有分片行'); return; }
    const su = new URL(seg, url).href;
    const sr = await fetch(su, { headers: { 'User-Agent': UA, Referer: uaOf(url), Range: 'bytes=0-524287' }, signal: AbortSignal.timeout(25000), redirect: 'follow' });
    const ab = await sr.arrayBuffer();
    const buf = Buffer.from(ab);
    console.log('首分片 HTTP ' + sr.status + ' · 取到 ' + buf.length + ' 字节 · 首字节 ' + buf.slice(0, 4).toString('hex'));
    if (buf[0] === 0xff && buf[1] === 0xd8) { console.log('结论：返回的是 JPEG 图片（CDN 按 UA 给假片），换真机 UA 才能取到真流'); return; }
    if (buf[0] !== 0x47) { console.log('结论：首字节不是 TS sync(0x47)，可能是 mp4 或加密数据'); return; }
    const res = parseTs(buf);
    console.log('PMT PID ' + JSON.stringify(res.pmtPids) + ' · 流类型 ' + JSON.stringify(res.types));
    const hasHevc = res.types.some((t) => t.indexOf('HEVC') >= 0);
    const hasAvc = res.types.some((t) => t.indexOf('264') >= 0);
    console.log('结论：' + (hasHevc ? 'H.265/HEVC —— 开鸿 ArkWeb 硬解不支持，就是这个导致「起播 2 秒停、有声无画」' : hasAvc ? 'H.264/AVC —— 编码没问题，卡顿要往码率/切片/网络查' : '未识别'));
  } catch (e) {
    console.log('异常：' + String((e && e.message) || e));
  }
})();
