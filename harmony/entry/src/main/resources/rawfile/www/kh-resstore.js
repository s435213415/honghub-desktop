/* 1.7.168 片库原生存储（网页侧）
   问题：WebView localStorage 一个源约 5MB，片库到 4918 部就写不进去 —— 1.7.167 真机
   从 5465 掉到 4918 就是这个物理上限，业务层再怎么「不设上限」也顶不过它。
   做法：开鸿端有 KHHap 原生桥（resSaveChunk/resCommit/resMeta/resChunk/resClear），
   把 JSON 原文切成 ≤900KB 片段写进应用沙箱 reslib/，条数只受磁盘限制；
   桌面端/浏览器没有这套桥，自动退回原来的 localStorage 路径，行为不变。
   读写都是同步的（桥方法同步返回），因为 getStore / khSaveResList 是同步语义。 */
window.khResNative = (function(){
  var CHUNK = 900 * 1024;          /* 单片上限：再大原生 writeSync 单次耗时明显 */
  var booted = false;              /* 是否已尝试从原生加载 */
  var nativeOk = false;            /* 原生存储可用且已启用 */

  function bridge(){
    try{
      if (window.KHHap && typeof window.KHHap.resSaveChunk === 'function' &&
          typeof window.KHHap.resChunk === 'function') return window.KHHap;
    }catch(e){}
    /* 桌面端（Electron）：主进程按同样接口分片写 userData/reslib，sendSync 同步返回 */
    try{
      if (window.khResBridge && typeof window.khResBridge.resSaveChunk === 'function' &&
          typeof window.khResBridge.resChunk === 'function') return window.khResBridge;
    }catch(e2){}
    return null;
  }
  /* 按 900KB 切片；如果切点正好落在代理对中间，往后退一位，避免两片各自变成半个字符 */
  function split(raw){
    var out = [], i = 0, n = raw.length;
    while(i < n){
      var end = i + CHUNK;
      if(end >= n){ out.push(raw.slice(i)); break; }
      var c = raw.charCodeAt(end - 1);
      if(c >= 0xD800 && c <= 0xDBFF) end++;
      out.push(raw.slice(i, end));
      i = end;
    }
    return out;
  }

  return {
    /* 原生桥是否存在（不代表已有数据） */
    available: function(){ return !!bridge(); },
    enabled: function(){ return nativeOk; },
    /* 首次调用：把原生分片读回内存并解析，返回数组或 null（null = 没数据/读失败，调用方回退） */
    boot: function(){
      if(booted) return nativeOk ? (window.__KH_RES_ARR || null) : null;
      booted = true;
      var b = bridge();
      if(!b) return null;
      var meta = {};
      try{ meta = JSON.parse(String(b.resMeta() || '{}')); }catch(e){ meta = {}; }
      var n = Number(meta.n) || 0;
      /* meta 缺失：可能刚从 localStorage 版本升级上来，等第一次保存时再迁 */
      if(!n) return null;
      var buf = [];
      for(var i = 0; i < n; i++){
        var s = '';
        try{ s = String(b.resChunk(i) || ''); }catch(e2){ s = ''; }
        if(!s) return null;                       /* 缺片：判定损坏，回退不让半截库顶上来 */
        buf.push(s);
      }
      var raw = buf.join('');
      var arr = null;
      try{ arr = JSON.parse(raw); }catch(e3){ arr = null; }
      if(!Array.isArray(arr)) return null;
      nativeOk = true;
      window.__KH_RES_ARR = arr;
      window.__KH_RES_RAW = raw;
      window.__KH_RES_CAP = arr.length;
      return arr;
    },
    /* 写：切片落盘 + 提交 meta；返回 true 表示原生已接管（调用方不必再写 localStorage） */
    save: function(raw, arr){
      var b = bridge();
      if(!b) return false;
      try{
        var parts = split(String(raw || ''));
        for(var i = 0; i < parts.length; i++){
          b.resSaveChunk(i, parts[i]);
        }
        b.resCommit(JSON.stringify({
          n: parts.length, count: (arr && arr.length) || 0,
          bytes: String(raw || '').length, at: Date.now(), v: 1
        }));
        nativeOk = true;
        window.__KH_RES_ARR = arr || null;
        window.__KH_RES_RAW = raw;
        return true;
      }catch(e){
        /* 沙箱写不进去（空间不足/权限）：退回 localStorage，宁可少存也不能丢功能 */
        nativeOk = false;
        try{ khLog('WARN', 'lib', '原生片库写入失败，回退本地缓存：' + (e && e.message ? e.message : e)); }catch(e2){}
        return false;
      }
    },
    clear: function(){
      var b = bridge();
      window.__KH_RES_ARR = null; window.__KH_RES_RAW = '';
      if(b){ try{ b.resClear(); }catch(e){} }
      nativeOk = false;
    },
    /* 已存条数（给设置页显示，不触发解析） */
    count: function(){
      var b = bridge();
      if(!b) return 0;
      try{ return Number((JSON.parse(String(b.resMeta() || '{}')) || {}).count) || 0; }catch(e){ return 0; }
    }
  };
})();
/* 读入口：getStore('kh_vod_res') 会先走这里；返回 null 表示原生没数据，按老路径读 localStorage */
function khResBootArr(){
  try{
    if(!window.khResNative || !window.khResNative.available()) return null;
    return window.khResNative.boot();
  }catch(e){ return null; }
}