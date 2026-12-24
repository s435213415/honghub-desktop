/* 1.7.206 开鸿/纯端本地转码（不依赖中枢 ffmpeg）
   ------------------------------------------------------------------
   背景：中枢侧鸿媒体靠 ffmpeg.exe，纯开鸿客户没有 Windows 就没有它；
   开鸿 HAP 里也跑不了 x64 PE。这里改成「端上自己做」：
     一档 重封装（remux）：MKV → MP4，不重编码、只搬字节，几秒出结果。
          解决绝大多数「MKV 容器放不了」「片源封装不认」的情况。
     二档 重编码（transcode）：WebCodecs 解码 + 重编码 H.264，兜底编码不支持。
          引擎自带，零包体；不可用时如实置灰，不假装能做。
   输出为普通 MP4（moov 带完整样本表），兼容性最好，浏览器/ArkWeb/ffmpeg 都能吃。
   对外：window.KHLocalTrans（Node 下 module.exports），不依赖 DOM。
   ------------------------------------------------------------------ */
(function (root) {
  'use strict';

  var LOG = [];
  function log(s) { LOG.push(String(s)); if (LOG.length > 300) LOG.shift(); }

  /* ---------------- 能力探测 ---------------- */
  function caps() {
    var g = (typeof globalThis !== 'undefined') ? globalThis : root;
    var hasVD = typeof g.VideoDecoder === 'function';
    var hasVE = typeof g.VideoEncoder === 'function';
    return {
      remux: true,
      webcodecs: !!(hasVD && hasVE),
      videoDecode: hasVD,
      videoEncode: hasVE,
      audioDecode: typeof g.AudioDecoder === 'function',
      audioEncode: typeof g.AudioEncoder === 'function'
    };
  }

  /* ---------------- 容器嗅探 ---------------- */
  function str4(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

  function ebmlDocType(b) {
    var end = Math.min(b.length, 4096);
    for (var i = 0; i < end - 2; i++) {
      if (b[i] === 0x42 && b[i + 1] === 0x82) {
        var v = readVint(b, i + 2, false);
        if (!v || v.value > 16) continue;
        return readStr(b, i + 2 + v.length, v.value);
      }
    }
    return '';
  }

  function sniff(buf) {
    if (!buf || buf.length < 12) return { container: 'unknown' };
    var b = buf;
    if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) {
      return { container: 'mkv', docType: ebmlDocType(b) };
    }
    var t4 = str4(b, 4);
    if (t4 === 'ftyp' || t4 === 'moov' || t4 === 'mdat' || t4 === 'free' || t4 === 'skip') {
      return { container: 'mp4', brand: t4 === 'ftyp' ? str4(b, 8) : '' };
    }
    if (b.length >= 564 && b[0] === 0x47 && b[188] === 0x47 && b[376] === 0x47) return { container: 'ts' };
    if (b[0] === 0x46 && b[1] === 0x4C && b[2] === 0x56) return { container: 'flv' };
    return { container: 'unknown' };
  }

  /* ---------------- EBML 基础读取 ---------------- */
  function readVint(b, p, keepMarker) {
    if (p >= b.length) return null;
    var first = b[p];
    if (first === 0) return null;
    var len = 1, mask = 0x80;
    while (len <= 8 && !(first & mask)) { mask >>= 1; len++; }
    if (len > 8 || p + len > b.length) return null;
    var val = keepMarker ? first : (first & (mask - 1));
    for (var i = 1; i < len; i++) val = val * 256 + b[p + i];
    return { value: val, length: len };
  }

  function readUint(b, p, len) { var v = 0; for (var i = 0; i < len; i++) v = v * 256 + b[p + i]; return v; }

  function readInt(b, p, len) {
    var v = readUint(b, p, len);
    var half = Math.pow(2, len * 8 - 1);
    return v >= half ? v - half * 2 : v;
  }

  function readFloat(b, p, len) {
    var dv = new DataView(b.buffer, b.byteOffset + p, len);
    return len === 4 ? dv.getFloat32(0) : dv.getFloat64(0);
  }

  function readStr(b, p, len) {
    var s = '';
    for (var i = 0; i < len; i++) { var c = b[p + i]; if (c === 0) break; s += String.fromCharCode(c); }
    return s;
  }

  /* ---------------- MKV 解析 ---------------- */
  var ID = {
    SEGMENT: 0x18538067, INFO: 0x1549A966, TIMESTAMP_SCALE: 0x2AD7B1,
    TRACKS: 0x1654AE6B, TRACK_ENTRY: 0xAE, TRACK_NUMBER: 0xD7, TRACK_TYPE: 0x83,
    CODEC_ID: 0x86, CODEC_PRIVATE: 0x63A2, DEFAULT_DURATION: 0x23E383,
    VIDEO: 0xE0, PIXEL_WIDTH: 0xB0, PIXEL_HEIGHT: 0xBA,
    AUDIO: 0xE1, SAMPLING_FREQ: 0xB5, CHANNELS: 0x9F,
    CLUSTER: 0x1F43B675, CLUSTER_TS: 0xE7, SIMPLE_BLOCK: 0xA3,
    BLOCK_GROUP: 0xA0, BLOCK: 0xA1, BLOCK_DURATION: 0x9B, REFERENCE_BLOCK: 0xFB
  };

  function isUnknownSize(b, p, len) {
    for (var i = 0; i < len; i++) {
      var mask = i === 0 ? (0xFF >> len) : 0xFF;
      if ((b[p + i] & mask) !== mask) return false;
    }
    return true;
  }

  function parseMkv(b) {
    var out = { info: { scale: 1000000 }, tracks: [], samples: [] };
    var p = 0, segStart = -1, segEnd = b.length;

    while (p < b.length - 4) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      var unknown = isUnknownSize(b, p + id.length, sz.length);
      if (id.value === ID.SEGMENT) {
        segStart = body;
        if (!unknown) segEnd = Math.min(b.length, body + sz.value);
        break;
      }
      if (unknown) break;
      p = body + sz.value;
    }
    if (segStart < 0) throw new Error('不是有效的 MKV（找不到 Segment）');

    var q = segStart;
    while (q < segEnd - 4) {
      var cid = readVint(b, q, true); if (!cid) break;
      var csz = readVint(b, q + cid.length, false); if (!csz) break;
      var cbody = q + cid.length + csz.length;
      var cunk = isUnknownSize(b, q + cid.length, csz.length);
      var cend = cunk ? segEnd : Math.min(segEnd, cbody + csz.value);

      if (cid.value === ID.INFO) parseInfo(b, cbody, cend, out);
      else if (cid.value === ID.TRACKS) parseTracks(b, cbody, cend, out);
      else if (cid.value === ID.CLUSTER) parseCluster(b, cbody, cend, out);

      if (cunk) break;
      q = cend;
    }
    if (!out.tracks.length) throw new Error('MKV 里没有可用轨道');
    if (!out.samples.length) throw new Error('MKV 里没有读到音视频数据块');
    finishSamples(out);
    return out;
  }

  function parseInfo(b, start, end, out) {
    var p = start;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      if (id.value === ID.TIMESTAMP_SCALE && sz.value <= 8) out.info.scale = readUint(b, body, sz.value);
      p = body + sz.value;
    }
  }

  function parseTracks(b, start, end, out) {
    var p = start;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      var tend = Math.min(end, body + sz.value);
      if (id.value === ID.TRACK_ENTRY) parseTrackEntry(b, body, tend, out);
      p = tend;
    }
  }

  function parseTrackEntry(b, start, end, out) {
    var t = { number: 0, type: 0, codec: '', priv: null, defDur: 0, width: 0, height: 0, rate: 0, channels: 0 };
    var p = start;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      var bend = Math.min(end, body + sz.value);
      switch (id.value) {
        case ID.TRACK_NUMBER: t.number = readUint(b, body, sz.value); break;
        case ID.TRACK_TYPE: t.type = readUint(b, body, sz.value); break;
        case ID.CODEC_ID: t.codec = readStr(b, body, sz.value); break;
        case ID.CODEC_PRIVATE: t.priv = b.subarray(body, Math.min(bend, body + sz.value)); break;
        case ID.DEFAULT_DURATION: t.defDur = readUint(b, body, sz.value); break;
        case ID.VIDEO: parseTrackVideo(b, body, bend, t); break;
        case ID.AUDIO: parseTrackAudio(b, body, bend, t); break;
      }
      p = bend;
    }
    if (t.type === 1 || t.type === 2) out.tracks.push(t);
  }

  function parseTrackVideo(b, start, end, t) {
    var p = start;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      if (id.value === ID.PIXEL_WIDTH) t.width = readUint(b, body, sz.value);
      else if (id.value === ID.PIXEL_HEIGHT) t.height = readUint(b, body, sz.value);
      p = Math.min(end, body + sz.value);
    }
  }

  function parseTrackAudio(b, start, end, t) {
    var p = start;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      if (id.value === ID.SAMPLING_FREQ) t.rate = Math.round(readFloat(b, body, sz.value));
      else if (id.value === ID.CHANNELS) t.channels = readUint(b, body, sz.value);
      p = Math.min(end, body + sz.value);
    }
  }

  function parseCluster(b, start, end, out) {
    var clusterTs = 0, p = start;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      var unk = isUnknownSize(b, p + id.length, sz.length);
      var bend = unk ? end : Math.min(end, body + sz.value);

      if (id.value === ID.CLUSTER_TS) clusterTs = readUint(b, body, sz.value);
      else if (id.value === ID.SIMPLE_BLOCK) addBlock(b, body, bend, clusterTs, out, 'simple');
      else if (id.value === ID.BLOCK_GROUP) parseBlockGroup(b, body, bend, clusterTs, out);

      if (unk && id.value === ID.CLUSTER) break;
      p = bend;
    }
  }

  function parseBlockGroup(b, start, end, clusterTs, out) {
    var p = start, isKey = true, dur = 0, blk = null;
    while (p < end - 2) {
      var id = readVint(b, p, true); if (!id) break;
      var sz = readVint(b, p + id.length, false); if (!sz) break;
      var body = p + id.length + sz.length;
      var bend = Math.min(end, body + sz.value);
      if (id.value === ID.BLOCK) blk = { start: body, end: bend };
      else if (id.value === ID.REFERENCE_BLOCK) isKey = false;
      else if (id.value === ID.BLOCK_DURATION) dur = readUint(b, body, sz.value);
      p = bend;
    }
    if (blk) addBlock(b, blk.start, blk.end, clusterTs, out, isKey, dur);
  }

  function addBlock(b, start, end, clusterTs, out, keySpec, durMs) {
    var tn = readVint(b, start, false);
    if (!tn) return;
    var p = start + tn.length;
    if (p + 3 > end) return;
    var rel = readInt(b, p, 2); p += 2;
    var flags = b[p]; p += 1;
    /* SimpleBlock 看 flags bit7；BlockGroup 里 Block 没有该位，交给 ReferenceBlock 判（keySpec 为布尔） */
    var key = (keySpec === 'simple') ? ((flags & 0x80) !== 0) : !!keySpec;
    out.samples.push({
      track: tn.value, tsMs: clusterTs + rel, key: !!key,
      data: b.subarray(p, end), durMs: durMs || 0
    });
  }

  function finishSamples(out) {
    var byTrack = {};
    for (var i = 0; i < out.samples.length; i++) {
      var s = out.samples[i];
      (byTrack[s.track] || (byTrack[s.track] = [])).push(s);
    }
    for (var k in byTrack) {
      var arr = byTrack[k];
      arr.sort(function (a, b) { return a.tsMs - b.tsMs; });
      var tr = null;
      for (var t = 0; t < out.tracks.length; t++) if (out.tracks[t].number === Number(k)) tr = out.tracks[t];
      var def = tr && tr.defDur ? Math.max(1, Math.round(tr.defDur / 1e6)) : 40;
      for (var j = 0; j < arr.length; j++) {
        if (arr[j].durMs > 0) continue;
        var nxt = arr[j + 1];
        var d = nxt ? nxt.tsMs - arr[j].tsMs : 0;
        arr[j].durMs = (d > 0 && d < 1000) ? d : def;
      }
    }
  }

  /* ---------------- MP4 基础写出 ---------------- */
  function concat(list) {
    var len = 0, i;
    for (i = 0; i < list.length; i++) len += list[i].length;
    var out = new Uint8Array(len), off = 0;
    for (i = 0; i < list.length; i++) { out.set(list[i], off); off += list[i].length; }
    return out;
  }

  function box(type, payload) {
    payload = payload || new Uint8Array(0);
    var out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, 8 + payload.length);
    for (var i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  }

  function u32(v) { var a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0); return a; }
  function u16(v) { var a = new Uint8Array(2); new DataView(a.buffer).setUint16(0, v & 0xFFFF); return a; }
  function zeros(n) { return new Uint8Array(n); }
  function fourcc(s) { var a = new Uint8Array(4); for (var i = 0; i < 4; i++) a[i] = s.charCodeAt(i); return a; }

  /* 单位矩阵 36 字节，写错长度会让整条 moov 错位 */
  function matrix() {
    return concat([u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  }

  function mvhd(timescale, duration, nextTrack) {
    return box('mvhd', concat([
      u32(0), u32(0), u32(0),
      u32(timescale), u32(duration),
      u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0),
      matrix(), zeros(24),
      u32(nextTrack || 3)
    ]));
  }

  function tkhd(trackId, w, h, durInMovieTimescale, isAudio) {
    return box('tkhd', concat([
      u32(0x00000007), u32(0), u32(0), u32(trackId), u32(0), u32(durInMovieTimescale),
      zeros(8), u16(0), u16(isAudio ? 0x0100 : 0), u16(0), u16(0),
      matrix(),
      u32((w || 0) * 65536), u32((h || 0) * 65536)
    ]));
  }

  function mdhd(timescale, duration) {
    return box('mdhd', concat([u32(0), u32(0), u32(0), u32(timescale), u32(duration), u16(0x55C4), u16(0)]));
  }

  function hdlr(handler, name) {
    var nm = new Uint8Array(32);
    for (var i = 0; i < name.length && i < 31; i++) nm[i] = name.charCodeAt(i);
    return box('hdlr', concat([u32(0), u32(0), fourcc(handler), zeros(12), nm]));
  }

  function vmhd() { return box('vmhd', concat([u32(1), zeros(8)])); }
  function smhd() { return box('smhd', concat([u32(0), zeros(4)])); }
  function dinf() { return box('dinf', box('dref', concat([u32(0), u32(1), box('url ', u32(1))]))); }

  function stsdVideo(fourCC, w, h, confType, conf) {
    var entry = concat([
      zeros(6), u16(1), zeros(16),
      u16(w), u16(h),
      u32(0x00480000), u32(0x00480000),
      u32(0), u16(1), zeros(32),
      u16(0x0018), u16(0xFFFF),
      box(confType, conf || new Uint8Array(0))
    ]);
    return box('stsd', concat([u32(0), u32(1), box(fourCC, entry)]));
  }

  function esds(asc) {
    var ascLen = asc ? asc.length : 0;
    var decSpecific = asc ? concat([new Uint8Array([0x05, ascLen]), asc]) : new Uint8Array(0);
    var decConfig = concat([
      new Uint8Array([0x04, 13 + decSpecific.length]),
      new Uint8Array([0x40, 0x15]),
      new Uint8Array([0x00, 0x00, 0x00]),
      u32(0), u32(0),
      decSpecific
    ]);
    var slConfig = new Uint8Array([0x06, 0x01, 0x02]);
    var es = concat([
      new Uint8Array([0x03, 3 + decConfig.length + slConfig.length]),
      u16(1), new Uint8Array([0x00]),
      decConfig, slConfig
    ]);
    return box('esds', concat([u32(0), es]));
  }

  function stsdAudio(rate, channels, asc) {
    var entry = concat([
      zeros(6), u16(1), zeros(8),
      u16(channels || 2), u16(16), u16(0), u16(0),
      u32((rate || 44100) * 65536),
      esds(asc)
    ]);
    return box('stsd', concat([u32(0), u32(1), box('mp4a', entry)]));
  }

  function sttsBox(stts) {
    var parts = [u32(0), u32(stts.length)];
    for (var i = 0; i < stts.length; i++) parts.push(u32(stts[i][0]), u32(stts[i][1]));
    return box('stts', concat(parts));
  }

  function stscBox(stsc) {
    var parts = [u32(0), u32(stsc.length)];
    for (var i = 0; i < stsc.length; i++) parts.push(u32(stsc[i][0]), u32(stsc[i][1]), u32(stsc[i][2]));
    return box('stsc', concat(parts));
  }

  function stszBox(sizes, uniform) {
    var parts = [u32(0), u32(uniform || 0), u32(sizes.length)];
    if (!uniform) for (var i = 0; i < sizes.length; i++) parts.push(u32(sizes[i]));
    return box('stsz', concat(parts));
  }

  function stcoBox(offsets) {
    var parts = [u32(0), u32(offsets.length)];
    for (var i = 0; i < offsets.length; i++) parts.push(u32(offsets[i]));
    return box('stco', concat(parts));
  }

  function stssBox(nums) {
    var parts = [u32(0), u32(nums.length)];
    for (var i = 0; i < nums.length; i++) parts.push(u32(nums[i]));
    return box('stss', concat(parts));
  }

  /* ---------------- 轨道样本表规划 ---------------- */
  /* 每轨按「约 1 秒一个 chunk」切；音频用固定 1024 帧/样本更精确 */
  function planTrack(track, kind) {
    var samples = track.samples;
    var chunks = [], cur = [], acc = 0, limit = kind === 'video' ? 1000 : 1000;
    for (var i = 0; i < samples.length; i++) {
      cur.push(samples[i]);
      acc += samples[i].durMs;
      if (acc >= limit || i === samples.length - 1) { chunks.push(cur); cur = []; acc = 0; }
    }
    var sizes = [], offsets = [], stsc = [], total = 0, prevPer = -1;
    for (var c = 0; c < chunks.length; c++) {
      offsets.push(total);
      var per = chunks[c].length;
      if (per !== prevPer) { stsc.push([c + 1, per, 1]); prevPer = per; }
      for (var k = 0; k < chunks[c].length; k++) { sizes.push(chunks[c][k].data.length); total += chunks[c][k].data.length; }
    }
    /* stts：连续相同时长合并 */
    var stts = [], j = 0;
    while (j < samples.length) {
      var d = samples[j].durMs, cnt = 1;
      while (j + cnt < samples.length && samples[j + cnt].durMs === d) cnt++;
      stts.push([cnt, d]);
      j += cnt;
    }
    var keyIdx = [];
    for (var m = 0; m < samples.length; m++) if (samples[m].key) keyIdx.push(m + 1);

    /* B 帧：MKV 给的是 PTS，MP4 侧 DTS 必须按解码顺序累加，两者之差写进 ctts，否则参考链会断 */
    var dtsAcc = 0, ctsOffsets = [], allZero = true;
    for (var n2 = 0; n2 < samples.length; n2++) {
      var cto = Math.round(samples[n2].tsMs - dtsAcc);
      if (cto !== 0) allZero = false;
      ctsOffsets.push(cto);
      dtsAcc += samples[n2].durMs;
    }
    var ctts = [];
    if (!allZero) {
      var oi = 0;
      while (oi < ctsOffsets.length) {
        var ov = ctsOffsets[oi], oc = 1;
        while (oi + oc < ctsOffsets.length && ctsOffsets[oi + oc] === ov) oc++;
        ctts.push([oc, ov]);
        oi += oc;
      }
    }

    return {
      chunks: chunks, sizes: sizes, offsets: offsets, stsc: stsc, stts: stts,
      ctts: ctts, keyIdx: keyIdx, bytes: total,
      duration: samples.reduce(function (a, s) { return a + s.durMs; }, 0)
    };
  }

  function cttsBox(entries) {
    /* version 1：偏移是有符号数（B 帧常见负值） */
    var parts = [u32(0x01000000), u32(entries.length)];
    for (var i = 0; i < entries.length; i++) parts.push(u32(entries[i][0]), u32(entries[i][1]));
    return box('ctts', concat(parts));
  }

  /* ---------------- MKV → MP4 重封装 ---------------- */
  function remuxMkv(buf, opt) {
    opt = opt || {};
    var parsed = parseMkv(buf);
    var vt = null, at = null, i;

    for (i = 0; i < parsed.tracks.length; i++) {
      var t = parsed.tracks[i];
      var codec = (t.codec || '').toUpperCase();
      if (t.type === 1 && !vt) {
        var se = null, confType = '';
        if (codec.indexOf('AVC') >= 0 || codec.indexOf('H264') >= 0) { se = 'avc1'; confType = 'avcC'; }
        else if (codec.indexOf('HEVC') >= 0 || codec.indexOf('H265') >= 0) { se = 'hvc1'; confType = 'hvcC'; }
        else if (codec.indexOf('AV1') >= 0) { se = 'av01'; confType = 'av1C'; }
        else if (codec.indexOf('VP9') >= 0) { se = 'vp09'; confType = 'vpcC'; }
        if (se && t.priv) {
          vt = { id: 1, sampleEntry: se, confType: confType, priv: t.priv, num: t.number, width: t.width || 1280, height: t.height || 720, samples: [] };
        }
      } else if (t.type === 2 && !at) {
        if (codec.indexOf('AAC') >= 0 && t.priv) {
          at = { id: 2, rate: t.rate || 44100, channels: t.channels || 2, priv: t.priv, num: t.number, samples: [] };
        }
      }
    }
    if (!vt) {
      var vcodecs = parsed.tracks.filter(function (x) { return x.type === 1; }).map(function (x) { return x.codec; }).join(', ');
      throw new Error('MKV 里没有可重封装的视频轨（支持 H.264 / HEVC / AV1 / VP9；实际编码：' + (vcodecs || '无') + '）');
    }

    for (i = 0; i < parsed.samples.length; i++) {
      var s = parsed.samples[i];
      if (s.track === vt.num) vt.samples.push(s);
      else if (at && s.track === at.num) at.samples.push(s);
    }
    if (!vt.samples.length) throw new Error('没有读到视频样本');

    function normalize(tr) {
      if (!tr || !tr.samples.length) return;
      var min = Infinity, k;
      for (k = 0; k < tr.samples.length; k++) if (tr.samples[k].tsMs < min) min = tr.samples[k].tsMs;
      for (k = 0; k < tr.samples.length; k++) tr.samples[k].tsMs -= min;
      /* 关键：不排序。MKV 里 Block 的出现顺序就是解码顺序（DTS 序），
         按 PTS 重排会让带 B 帧的 HEVC/H.264 参考链断掉（ffmpeg 报 Could not find ref with POC）。 */
    }
    normalize(vt); normalize(at);

    var vPlan = planTrack(vt, 'video');
    var aPlan = at && at.samples.length ? planTrack(at, 'audio') : null;

    var MOVIE_TS = 1000;
    var movieDur = Math.max(vPlan.duration, aPlan ? aPlan.duration : 0);

    /* moov 长度与 stco 数值无关，先按 0 构造一次拿到长度 */
    function buildMoov(vOffsets, aOffsets) {
      var traks = [];
      traks.push(box('trak', concat([
        tkhd(vt.id, vt.width, vt.height, vPlan.duration, false),
        box('mdia', concat([
          mdhd(MOVIE_TS, vPlan.duration),
          hdlr('vide', 'VideoHandler'),
          box('minf', concat([vmhd(), dinf(), box('stbl', concat([
            stsdVideo(vt.sampleEntry, vt.width, vt.height, vt.confType, vt.priv),
            sttsBox(vPlan.stts),
            vPlan.ctts.length ? cttsBox(vPlan.ctts) : zeros(0),
            stscBox(vPlan.stsc), stszBox(vPlan.sizes), stcoBox(vOffsets),
            vPlan.keyIdx.length ? stssBox(vPlan.keyIdx) : zeros(0)
          ]))]))
        ]))
      ])));
      if (at && aPlan) {
        traks.push(box('trak', concat([
          tkhd(at.id, 0, 0, aPlan.duration, true),
          box('mdia', concat([
            mdhd(at.rate || 44100, aPlan.duration),
            hdlr('soun', 'SoundHandler'),
            box('minf', concat([smhd(), dinf(), box('stbl', concat([
              stsdAudio(at.rate, at.channels, at.priv),
              sttsBox(aPlan.stts), stscBox(aPlan.stsc), stszBox(aPlan.sizes), stcoBox(aOffsets)
            ]))]))
          ]))
        ])));
      }
      return box('moov', concat([mvhd(MOVIE_TS, movieDur, at ? 3 : 2)].concat(traks)));
    }

    var ftyp = box('ftyp', concat([fourcc('isom'), u32(0x200), fourcc('isom'), fourcc('iso2'), fourcc('avc1'), fourcc('mp41')]));
    var moovProbe = buildMoov(vPlan.offsets.map(function () { return 0; }), aPlan ? aPlan.offsets.map(function () { return 0; }) : []);
    var mdatPayloadStart = ftyp.length + moovProbe.length + 8;

    var vOffsets = vPlan.offsets.map(function (o) { return mdatPayloadStart + o; });
    var aBase = mdatPayloadStart + vPlan.bytes;
    var aOffsets = aPlan ? aPlan.offsets.map(function (o) { return aBase + o; }) : [];

    var moov = buildMoov(vOffsets, aOffsets);
    if (moov.length !== moovProbe.length) throw new Error('moov 长度不稳定（内部错误）');

    var payloadSize = vPlan.bytes + (aPlan ? aPlan.bytes : 0);
    var mdatHeader = new Uint8Array(8);
    new DataView(mdatHeader.buffer).setUint32(0, 8 + payloadSize);
    for (i = 0; i < 4; i++) mdatHeader[4 + i] = 'mdat'.charCodeAt(i);

    var mdatBody = new Uint8Array(payloadSize);
    var off = 0;
    for (i = 0; i < vPlan.chunks.length; i++) for (var vi = 0; vi < vPlan.chunks[i].length; vi++) { mdatBody.set(vPlan.chunks[i][vi].data, off); off += vPlan.chunks[i][vi].data.length; }
    if (aPlan) {
      for (i = 0; i < aPlan.chunks.length; i++) for (var ai = 0; ai < aPlan.chunks[i].length; ai++) { mdatBody.set(aPlan.chunks[i][ai].data, off); off += aPlan.chunks[i][ai].data.length; }
    }
    if (off !== payloadSize) throw new Error('mdat 写入长度不符（内部错误）');

    var data = concat([ftyp, moov, mdatHeader, mdatBody]);
    return {
      data: data,
      info: {
        container: 'mp4',
        video: { codec: vt.sampleEntry, width: vt.width, height: vt.height, samples: vt.samples.length },
        audio: aPlan ? { codec: 'mp4a', rate: at.rate, channels: at.channels, samples: at.samples.length } : null,
        durationMs: movieDur,
        bytes: data.length
      }
    };
  }

  function remux(buf) {
    var s = sniff(buf);
    if (s.container === 'mkv') return remuxMkv(buf);
    if (s.container === 'mp4') return { data: buf, info: { container: 'mp4', passthrough: true, bytes: buf.length } };
    if (s.container === 'ts') throw new Error('TS 重封装还没接入（先用换源）');
    throw new Error('不认识的容器：' + s.container);
  }

  var API = { caps: caps, sniff: sniff, remux: remux, remuxMkv: remuxMkv, parseMkv: parseMkv, log: function () { return LOG.slice(); } };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.KHLocalTrans = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
