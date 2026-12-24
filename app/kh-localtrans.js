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
        /* A2：AV1 / VP9 的 MP4 样本入口（av01 / vp09）必须配 av1C / vpcC 配置盒，本库只实现了
           avcC / hvcC。以前这里照样"转成功"，写出的是 avc1 头 —— 播放器按 H.264 解必然黑屏，
           比直接拒绝更坑人。所以如实拒绝，让用户换源。 */
        else if (codec.indexOf('AV1') >= 0 || codec.indexOf('VP9') >= 0) {
          throw new Error('这个 MKV 的视频编码是 ' + (codec.indexOf('AV1') >= 0 ? 'AV1' : 'VP9') +
            '，端上换壳暂不支持这种编码（硬套 H.264 头会黑屏）。请换 H.264 / HEVC 的片源，或用电脑端转码。');
        }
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
      throw new Error('MKV 里没有可重封装的视频轨（支持 H.264 / HEVC；实际编码：' + (vcodecs || '无') + '）');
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

  /* ---------------- 通用 MP4 装配：MKV / TS / FLV 共用 ---------------- */
  function assembleMp4(vt, vPlan, at, aPlan) {
    var MOVIE_TS = 1000;
    var movieDur = Math.max(vPlan.duration, aPlan ? aPlan.duration : 0);
    var i, j;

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

    var mdatBody = new Uint8Array(payloadSize), off = 0;
    for (i = 0; i < vPlan.chunks.length; i++) {
      for (j = 0; j < vPlan.chunks[i].length; j++) { mdatBody.set(vPlan.chunks[i][j].data, off); off += vPlan.chunks[i][j].data.length; }
    }
    if (aPlan) {
      for (i = 0; i < aPlan.chunks.length; i++) {
        for (j = 0; j < aPlan.chunks[i].length; j++) { mdatBody.set(aPlan.chunks[i][j].data, off); off += aPlan.chunks[i][j].data.length; }
      }
    }
    if (off !== payloadSize) throw new Error('mdat 写入长度不符（内部错误）');

    var data = concat([ftyp, moov, mdatHeader, mdatBody]);
    return {
      data: data,
      info: {
        container: 'mp4',
        video: { codec: vt.sampleEntry, width: vt.width, height: vt.height, samples: vPlan.sizes.length },
        audio: aPlan ? { codec: 'mp4a', rate: at.rate, channels: at.channels, samples: aPlan.sizes.length } : null,
        durationMs: movieDur,
        bytes: data.length
      }
    };
  }

  /* ---------------- H.264 参数集解析（TS / FLV 都要用） ---------------- */
  function BitReader(bytes) { this.b = bytes; this.p = 0; }
  BitReader.prototype.u = function (n) {
    var v = 0;
    for (var i = 0; i < n; i++) {
      var byte = this.b[this.p >> 3];
      if (byte === undefined) throw new Error('SPS 读取越界');
      v = (v << 1) | ((byte >> (7 - (this.p & 7))) & 1);
      this.p++;
    }
    return v;
  };
  BitReader.prototype.ue = function () {
    var z = 0;
    while (this.u(1) === 0) { z++; if (z > 31) throw new Error('SPS 指数哥伦布异常'); }
    if (z === 0) return 0;
    return Math.pow(2, z) - 1 + this.u(z);
  };
  BitReader.prototype.se = function () {
    var v = this.ue();
    return (v & 1) ? (v + 1) / 2 : -(v / 2);
  };

  function toRbsp(bytes) {
    var out = [], zeros = 0;
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      if (zeros >= 2 && b === 3) { zeros = 0; continue; }
      out.push(b);
      zeros = (b === 0) ? zeros + 1 : 0;
    }
    return new Uint8Array(out);
  }

  function parseSps(nal) {
    var rbsp = toRbsp(nal.subarray(1));
    var r = new BitReader(rbsp);
    var profile = r.u(8), compat = r.u(8), level = r.u(8);
    r.ue();
    var chroma = 1;
    if (profile === 100 || profile === 110 || profile === 122 || profile === 244 || profile === 44 ||
        profile === 83 || profile === 86 || profile === 118 || profile === 128 || profile === 138 ||
        profile === 139 || profile === 134 || profile === 135) {
      chroma = r.ue();
      if (chroma === 3) r.u(1);
      r.ue(); r.ue(); r.u(1);
      if (r.u(1)) {
        var n = chroma !== 3 ? 8 : 12;
        for (var i = 0; i < n; i++) {
          if (r.u(1)) {
            var size = i < 6 ? 16 : 64, last = 8, next = 8;
            for (var j = 0; j < size; j++) {
              if (next !== 0) next = (last + r.se() + 256) % 256;
              if (next !== 0) last = next;
            }
          }
        }
      }
    }
    r.ue();
    var pocType = r.ue();
    if (pocType === 0) r.ue();
    else if (pocType === 1) {
      r.u(1); r.se(); r.se();
      var n2 = r.ue();
      for (var k = 0; k < n2; k++) r.se();
    }
    r.ue();
    r.u(1);
    var wMbs = r.ue() + 1;
    var hMap = r.ue() + 1;
    var frameMbsOnly = r.u(1);
    if (!frameMbsOnly) r.u(1);
    r.u(1);
    var cropL = 0, cropR = 0, cropT = 0, cropB = 0;
    if (r.u(1)) { cropL = r.ue(); cropR = r.ue(); cropT = r.ue(); cropB = r.ue(); }
    var subW = (chroma === 3) ? 1 : 2;
    var subH = (chroma === 1) ? 2 : 1;
    var cropUnitY = subH * (2 - frameMbsOnly);
    var width = wMbs * 16 - subW * (cropL + cropR);
    var height = (2 - frameMbsOnly) * hMap * 16 - cropUnitY * (cropT + cropB);
    return { width: width, height: height, profile: profile, compat: compat, level: level };
  }

  function buildAvcC(sps, pps) {
    var out = new Uint8Array(11 + sps.length + pps.length);
    var o = 0;
    out[o++] = 1;
    out[o++] = sps[1]; out[o++] = sps[2]; out[o++] = sps[3];
    out[o++] = 0xFF;      /* lengthSizeMinusOne = 3 */
    out[o++] = 0xE1;      /* numOfSPS = 1 */
    out[o++] = (sps.length >> 8) & 0xFF; out[o++] = sps.length & 0xFF;
    out.set(sps, o); o += sps.length;
    out[o++] = 1;
    out[o++] = (pps.length >> 8) & 0xFF; out[o++] = pps.length & 0xFF;
    out.set(pps, o);
    return out;
  }

  /* ---------------- HEVC 参数集解析 + hvcC 组装（1.7.207：支持 TS 里的 HEVC 换壳） ----------------
     HEVC SPS（nal_unit_type 33）布局：
       [0..1] NAL header
       [2]    sps_video_parameter_set_id(4) | sps_max_sub_layers_minus1(3) | sps_temporal_id_nesting(1)
       [3..14] profile_tier_level 通用 12 字节（space/tier/idc、4B compat、6B constraint、level_idc）
       若 max_sub_layers_minus1 > 0：2 字节 sub_layer present flags，再每层按 flag 补 8/1 字节
       之后 seq_parameter_set_id ue → chroma_format_idc ue → (==3 ? separate_colour_plane u1)
            → pic_width_in_luma_samples ue → pic_height_in_luma_samples ue
            → conformance_window_flag u1 → 四条 ue 裁剪 → bit_depth_luma_minus8 ue */
  function parseHevcSps(nal) {
    var payload = toRbsp(nal.subarray(2));
    if (payload.length < 16) throw new Error('HEVC SPS 太短');
    var maxSub = (payload[0] >> 1) & 0x07;
    var nesting = payload[0] & 0x01;
    var pos = 13;
    if (maxSub > 0) {
      var flags = (payload[pos] << 8) | payload[pos + 1];
      pos += 2;
      for (var k = 0; k < maxSub; k++) {
        if ((flags >> (15 - 2 * k)) & 1) pos += 8;
        if ((flags >> (14 - 2 * k)) & 1) pos += 1;
      }
    }
    var r = new BitReader(payload.subarray(pos));
    r.ue();                                  /* sps_seq_parameter_set_id */
    var chroma = r.ue();
    if (chroma === 3) r.u(1);
    var w = r.ue(), h = r.ue();
    var cropL = 0, cropR = 0, cropT = 0, cropB = 0;
    if (r.u(1)) { cropL = r.ue(); cropR = r.ue(); cropT = r.ue(); cropB = r.ue(); }
    var bitDepth = r.ue() + 8;
    var subW = (chroma === 1 || chroma === 2) ? 2 : 1;
    var subH = (chroma === 1) ? 2 : 1;
    return {
      width: w - subW * (cropL + cropR),
      height: h - subH * (cropT + cropB),
      profileSpace: (payload[1] >> 6) & 0x03,
      tierFlag: (payload[1] >> 5) & 0x01,
      profileIdc: payload[1] & 0x1F,
      compat: payload.subarray(2, 6),
      constraint: payload.subarray(6, 12),
      levelIdc: payload[12],
      chroma: chroma, bitDepth: bitDepth, maxSub: maxSub, nesting: nesting
    };
  }

  /* hvcC（ISO/IEC 14496-15 8.3.3.1.2）：前 12 字节直接取自 SPS 的 profile_tier_level */
  function buildHvcC(vps, sps, pps) {
    var info = parseHevcSps(sps);
    var size = 23 + 3 * 5 + vps.length + sps.length + pps.length;   /* 23 = hvcC 定长头；每数组头 5 字节 */
    var out = new Uint8Array(size), o = 0;
    out[o++] = 1;
    out[o++] = (info.profileSpace << 6) | (info.tierFlag << 5) | (info.profileIdc & 0x1F);
    out.set(info.compat, o); o += 4;
    out.set(info.constraint, o); o += 6;
    out[o++] = info.levelIdc;
    out[o++] = 0xF0; out[o++] = 0x00;        /* min_spatial_segmentation_idc = 0 */
    out[o++] = 0xFC;                          /* parallelismType = 0 */
    out[o++] = 0xFC | (info.chroma & 0x03);   /* chromaFormat */
    out[o++] = 0xF8 | ((info.bitDepth - 8) & 0x07);
    out[o++] = 0xF8 | ((info.bitDepth - 8) & 0x07);
    out[o++] = 0; out[o++] = 0;               /* avgFrameRate */
    out[o++] = ((info.maxSub & 0x07) << 3) | ((info.nesting & 1) << 2) | 3;  /* numTemporalLayers, lengthSizeMinusOne=3 */
    out[o++] = 3;                             /* numOfArrays：VPS / SPS / PPS */
    var arrs = [[32, vps], [33, sps], [34, pps]];
    for (var i = 0; i < 3; i++) {
      var nal = arrs[i][1];
      out[o++] = 0x80 | (arrs[i][0] & 0x3F);  /* array_completeness = 1 */
      out[o++] = 0; out[o++] = 1;             /* numNalus = 1 */
      out[o++] = (nal.length >> 8) & 0xFF; out[o++] = nal.length & 0xFF;
      out.set(nal, o); o += nal.length;
    }
    if (o !== size) throw new Error('hvcC 长度不符（内部错误）');
    return out;
  }

  function splitAnnexB(data) {
    var idx = [], i;
    for (i = 0; i + 3 < data.length; i++) {
      if (data[i] === 0 && data[i + 1] === 0) {
        if (data[i + 2] === 1) { idx.push({ s: i + 3, sc: 3 }); i += 2; }
        else if (data[i + 2] === 0 && data[i + 3] === 1) { idx.push({ s: i + 4, sc: 4 }); i += 3; }
      }
    }
    var nals = [];
    for (i = 0; i < idx.length; i++) {
      var s = idx[i].s;
      var e = (i + 1 < idx.length) ? (idx[i + 1].s - idx[i + 1].sc) : data.length;
      if (e > s) nals.push(data.subarray(s, e));
    }
    return nals;
  }

  /* 把多条轨道的时间戳统一归零：TS 的 PTS 常从几秒起跳，不归零会让 mvhd 时长算错、音画对不齐 */
  function zeroBaseAll(lists) {
    var min = Infinity, i, j;
    for (i = 0; i < lists.length; i++) {
      var L = lists[i];
      if (!L) continue;
      for (j = 0; j < L.length; j++) {
        var v = (L[j].dtsMs === undefined) ? L[j].tsMs : L[j].dtsMs;
        if (v < min) min = v;
      }
    }
    if (!isFinite(min) || min <= 0) return 0;
    for (i = 0; i < lists.length; i++) {
      var M = lists[i];
      if (!M) continue;
      for (j = 0; j < M.length; j++) {
        M[j].tsMs -= min;
        if (M[j].dtsMs !== undefined) M[j].dtsMs -= min;
      }
    }
    return min;
  }

  /* 补齐每帧时长：按 DTS（没有就用 PTS）差，末帧用默认值 */
  function fillDur(samples, defMs) {
    var arr = samples.slice().sort(function (a, b) {
      return (a.dtsMs === undefined ? a.tsMs : a.dtsMs) - (b.dtsMs === undefined ? b.tsMs : b.dtsMs);
    });
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].durMs > 0) continue;
      var nxt = arr[i + 1];
      var cur = (arr[i].dtsMs === undefined) ? arr[i].tsMs : arr[i].dtsMs;
      var nx = nxt ? ((nxt.dtsMs === undefined) ? nxt.tsMs : nxt.dtsMs) : 0;
      var d = nxt ? (nx - cur) : 0;
      arr[i].durMs = (d > 0 && d < 2000) ? d : defMs;
    }
  }

  /* ---------------- FLV 解析（H.264 + AAC） ---------------- */
  function remuxFlv(buf) {
    var b = buf;
    if (b.length < 13) throw new Error('FLV 文件太短');
    var headerSize = (b[5] * 16777216) + (b[6] << 16) + (b[7] << 8) + b[8];
    var p = (headerSize >= 9 ? headerSize : 9) + 4;
    var avcC = null, asc = null, ascInfo = null;
    var vs = [], as = [];

    while (p + 11 <= b.length) {
      var tagType = b[p];
      var dataSize = (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];
      var dts = ((b[p + 4] << 16) | (b[p + 5] << 8) | b[p + 6]) + b[p + 7] * 16777216;
      var body = p + 11, bend = body + dataSize;
      if (bend > b.length || dataSize < 0) break;
      if (tagType === 9 && dataSize > 5) {
        var ftype = (b[body] >> 4) & 0x0F, cid = b[body] & 0x0F;
        if (cid === 7) {
          var pkt = b[body + 1];
          var cts = readInt(b, body + 2, 3);
          var pl = b.subarray(body + 5, bend);
          if (pkt === 0) avcC = pl;
          else if (pkt === 1) vs.push({ data: pl, tsMs: dts + cts, dtsMs: dts, key: ftype === 1, durMs: 0 });
        }
      } else if (tagType === 8 && dataSize > 2) {
        var fmt = (b[body] >> 4) & 0x0F;
        if (fmt === 10) {
          var atype = b[body + 1];
          var ap = b.subarray(body + 2, bend);
          if (atype === 0) asc = ap;
          else as.push({ data: ap, tsMs: dts, dtsMs: dts, key: true, durMs: 0 });
        }
      }
      p = bend + 4;
    }
    if (!avcC) throw new Error('FLV 里没有 AVC 配置，只有 H.264 的 FLV 能换封装');
    if (!vs.length) throw new Error('FLV 里没读到视频帧');

    /* avcC 里取第一个 SPS 解宽高 */
    var sps = null, spsLen = 0;
    var q = 5;
    var numSps = avcC[q] & 0x1F;
    q += 1;
    if (numSps > 0) {
      spsLen = (avcC[q] << 8) | avcC[q + 1];
      q += 2;
      sps = avcC.subarray(q, q + spsLen);
    }
    var dim = { width: 1280, height: 720 };
    if (sps && sps.length > 4) { try { dim = parseSps(sps); } catch (e) { log('SPS 解析失败：' + e.message); } }

    if (asc && asc.length >= 2) {
      var fi = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
      var ch = (asc[1] >> 3) & 0x0F;
      ascInfo = { asc: asc, rate: AAC_RATES[fi] || 44100, ch: ch || 2 };
    }

    fillDur(vs, Math.round(1000 / 30));
    if (as.length) fillDur(as, 23);

    var vt = { id: 1, sampleEntry: 'avc1', confType: 'avcC', priv: avcC, width: dim.width, height: dim.height, samples: vs };
    var at = ascInfo ? { id: 2, rate: ascInfo.rate, channels: ascInfo.ch, priv: ascInfo.asc, samples: as } : null;
    var vPlan = planTrack(vt, 'video');
    var aPlan = (at && at.samples.length) ? planTrack(at, 'audio') : null;
    return assembleMp4(vt, vPlan, at, aPlan);
  }

  /* ---------------- TS（MPEG-TS）解析 ---------------- */
  var AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

  function tsPayloadOffset(b, i) {
    var afc = (b[i + 3] >> 4) & 0x03;
    if (afc === 1) return i + 4;
    if (afc === 3) return i + 5 + b[i + 4];
    return -1;
  }

  function parseTsPat(b, i) {
    var o = tsPayloadOffset(b, i);
    if (o < 0 || o >= b.length) return -1;
    var sec = o + 1 + b[o];            /* PSI 段前面有 pointer_field */
    if (sec + 12 >= b.length || b[sec] !== 0x00) return -1;
    var sl = ((b[sec + 1] & 0x0F) << 8) | b[sec + 2];
    var end = sec + 3 + sl - 4;
    for (var p = sec + 8; p + 4 <= end && p + 4 <= b.length; p += 4) {
      var prog = (b[p] << 8) | b[p + 1];
      var pid = ((b[p + 2] & 0x1F) << 8) | b[p + 3];
      if (prog !== 0) return pid;
    }
    return -1;
  }

  function parseTsPmt(b, i) {
    var out = { vPid: -1, aPid: -1, vType: 0 };
    var o = tsPayloadOffset(b, i);
    if (o < 0 || o >= b.length) return out;
    var sec = o + 1 + b[o];
    if (sec + 12 >= b.length || b[sec] !== 0x02) return out;
    var sl = ((b[sec + 1] & 0x0F) << 8) | b[sec + 2];
    var end = sec + 3 + sl - 4;
    var pil = ((b[sec + 10] & 0x0F) << 8) | b[sec + 11];
    var p = sec + 12 + pil;
    while (p + 5 <= end && p + 5 <= b.length) {
      var st = b[p];
      var epid = ((b[p + 1] & 0x1F) << 8) | b[p + 2];
      var esil = ((b[p + 3] & 0x0F) << 8) | b[p + 4];
      if ((st === 0x1B || st === 0x24) && out.vPid < 0) { out.vPid = epid; out.vType = st; }
      else if ((st === 0x0F || st === 0x03 || st === 0x04) && out.aPid < 0) { out.aPid = epid; }
      p += 5 + esil;
    }
    return out;
  }

  function readTs33(b, p) {
    return ((b[p] >> 1) & 0x07) * 1073741824 + (b[p + 1] << 22) +
      (((b[p + 2] >> 1) & 0x7F) << 15) + (b[p + 3] << 7) + ((b[p + 4] >> 1) & 0x7F);
  }

  function adtsAsc(hdr) {
    var profile = ((hdr[2] >> 6) & 0x03) + 1;
    var fi = (hdr[2] >> 2) & 0x0F;
    var ch = ((hdr[2] & 0x01) << 2) | ((hdr[3] >> 6) & 0x03);
    return {
      asc: new Uint8Array([(profile << 3) | (fi >> 1), ((fi & 1) << 7) | (ch << 3)]),
      rate: AAC_RATES[fi] || 44100,
      ch: ch || 2
    };
  }

  function remuxTs(buf) {
    var b = buf, i;
    if (b.length < 188 * 3) throw new Error('TS 文件太短');
    var start = 0;
    for (var s0 = 0; s0 < Math.min(376, b.length - 376); s0++) {
      if (b[s0] === 0x47 && b[s0 + 188] === 0x47 && b[s0 + 376] === 0x47) { start = s0; break; }
    }

    var pmtPid = -1, vPid = -1, aPid = -1, vType = 0;
    for (i = start; i + 188 <= b.length; i += 188) {
      var pid0 = ((b[i + 1] & 0x1F) << 8) | b[i + 2];
      if (pid0 === 0 && (b[i + 1] & 0x40)) {
        var cand = parseTsPat(b, i);
        if (cand >= 0) pmtPid = cand;
      } else if (pmtPid >= 0 && pid0 === pmtPid && (b[i + 1] & 0x40)) {
        var pm = parseTsPmt(b, i);
        if (pm.vPid >= 0) { vPid = pm.vPid; aPid = pm.aPid; vType = pm.vType; break; }
      }
    }
    if (vPid < 0) throw new Error('TS 里没找到视频流（可能只有音频，或流被加密）');
    if (vType === 0x24) log('TS 的视频是 HEVC，按 hvc1 换壳');

    /* 1.7.207：HEVC 已支持，不再直接拒绝 */
    var isHevc = (vType === 0x24);
    var vs = [], as = [], sps = null, pps = null, ascInfo = null;
    var hvps = null, hsps = null, hpps = null;
    var cur = { v: null, a: null };

    function flush(kind) {
      var c = cur[kind];
      if (!c || !c.parts.length) { cur[kind] = null; return; }
      var data = concat(c.parts);
      var tsMs = Math.round((c.pts || 0) / 90);
      if (kind === 'v') {
        var nals = splitAnnexB(data), kept = [], key = false, k;
        for (k = 0; k < nals.length; k++) {
          var nb = nals[k];
          if (isHevc) {
            /* HEVC 的 NAL 类型在首字节高 6 位：[32]=VPS [33]=SPS [34]=PPS [35]=AUD [16..23]=IRAP */
            var ht = (nb[0] >> 1) & 0x3F;
            if (ht === 32) { hvps = nb; continue; }
            if (ht === 33) { hsps = nb; continue; }
            if (ht === 34) { hpps = nb; continue; }
            if (ht === 35) continue;
            if (ht >= 16 && ht <= 23) key = true;
            kept.push(nb);
            continue;
          }
          var t = nb[0] & 0x1F;
          if (t === 7) { sps = nb; continue; }
          if (t === 8) { pps = nb; continue; }
          if (t === 9 || t === 12) continue;
          if (t === 5) key = true;
          kept.push(nb);
        }
        if (kept.length) {
          var total = 0, m;
          for (m = 0; m < kept.length; m++) total += 4 + kept[m].length;
          var outBuf = new Uint8Array(total), o = 0;
          for (m = 0; m < kept.length; m++) {
            var L = kept[m].length;
            outBuf[o++] = (L >>> 24) & 0xFF; outBuf[o++] = (L >>> 16) & 0xFF;
            outBuf[o++] = (L >>> 8) & 0xFF; outBuf[o++] = L & 0xFF;
            outBuf.set(kept[m], o); o += L;
          }
          vs.push({ data: outBuf, tsMs: tsMs, dtsMs: tsMs, key: key, durMs: 0 });
        }
      } else {
        var p = 0;
        while (p + 7 <= data.length) {
          if (data[p] !== 0xFF || (data[p + 1] & 0xF0) !== 0xF0) { p++; continue; }
          var protAbsent = data[p + 1] & 0x01;
          var hl = protAbsent ? 7 : 9;
          var fl = ((data[p + 3] & 0x03) << 11) | (data[p + 4] << 3) | ((data[p + 5] >> 5) & 0x07);
          if (fl < hl || p + fl > data.length) break;
          if (!ascInfo) ascInfo = adtsAsc(data.subarray(p, p + hl));
          var at2 = tsMs;
          as.push({ data: data.subarray(p + hl, p + fl), tsMs: at2, dtsMs: at2, key: true, durMs: 0 });
          tsMs += Math.round(1024 * 1000 / ((ascInfo && ascInfo.rate) || 44100));
          p += fl;
        }
      }
      cur[kind] = null;
    }

    for (i = start; i + 188 <= b.length; i += 188) {
      var pid = ((b[i + 1] & 0x1F) << 8) | b[i + 2];
      if (pid !== vPid && pid !== aPid) continue;
      var isV = (pid === vPid);
      var o2 = tsPayloadOffset(b, i);
      if (o2 < 0 || o2 >= i + 188) continue;
      var end2 = i + 188;
      if (end2 > b.length) break;
      var slot = isV ? 'v' : 'a';
      if (b[i + 1] & 0x40) {
        flush(slot);
        if (b[o2] === 0 && b[o2 + 1] === 0 && b[o2 + 2] === 1) {
          var hdrLen = b[o2 + 8];
          var pd = (b[o2 + 7] >> 6) & 0x03;
          var pts = (pd === 2 || pd === 3) ? readTs33(b, o2 + 9) : 0;
          var ps = o2 + 9 + hdrLen;
          if (ps <= end2) cur[slot] = { parts: [b.subarray(ps, end2)], pts: pts };
        }
      } else if (cur[slot]) {
        cur[slot].parts.push(b.subarray(o2, end2));
      }
    }
    flush('v'); flush('a');

    if (!vs.length) throw new Error('TS 里没读到视频帧');

    var dim = { width: 1280, height: 720 }, confType, conf, se;
    if (isHevc) {
      if (!hvps || !hsps || !hpps) throw new Error('TS 里是 HEVC，但没读全 VPS/SPS/PPS，构造不了 MP4 头（请换源）');
      try { dim = parseHevcSps(hsps); } catch (e) { log('TS HEVC SPS 解析失败：' + e.message); }
      confType = 'hvcC'; conf = buildHvcC(hvps, hsps, hpps); se = 'hvc1';
    } else {
      if (!sps || !pps) throw new Error('TS 里没读到 SPS/PPS，构造不了 MP4 头');
      try { dim = parseSps(sps); } catch (e) { log('TS SPS 解析失败：' + e.message); }
      confType = 'avcC'; conf = buildAvcC(sps, pps); se = 'avc1';
    }

    zeroBaseAll([vs, as]);
    fillDur(vs, 40);
    if (as.length) fillDur(as, 23);

    var vt = { id: 1, sampleEntry: se, confType: confType, priv: conf, width: dim.width || 1280, height: dim.height || 720, samples: vs };
    var at = (as.length && ascInfo) ? { id: 2, rate: ascInfo.rate, channels: ascInfo.ch, priv: ascInfo.asc, samples: as } : null;
    var vPlan = planTrack(vt, 'video');
    var aPlan = at ? planTrack(at, 'audio') : null;
    return assembleMp4(vt, vPlan, at, aPlan);
  }

  function remux(buf) {
    var s = sniff(buf);
    if (s.container === 'mkv') return remuxMkv(buf);
    if (s.container === 'ts') return remuxTs(buf);
    if (s.container === 'flv') return remuxFlv(buf);
    if (s.container === 'mp4') return { data: buf, info: { container: 'mp4', passthrough: true, bytes: buf.length } };
    throw new Error('不认识的容器：' + s.container);
  }

  var API = {
    caps: caps, sniff: sniff, remux: remux, remuxMkv: remuxMkv, remuxTs: remuxTs, remuxFlv: remuxFlv,
    parseMkv: parseMkv, parseSps: parseSps, parseHevcSps: parseHevcSps, buildHvcC: buildHvcC, log: function () { return LOG.slice(); }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.KHLocalTrans = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
