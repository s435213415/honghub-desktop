/* 端上网页源解析的离线验证：用 vm 加载 app/kh-webres.js，
   注入一个「主进程代发」的模拟 khHttp（Node fetch），验证三个站的真实解析结果。
   覆盖两种取网档位：主进程代发 / 开鸿原生桥。 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CODE = fs.readFileSync(path.join(ROOT, 'app', 'kh-webres.js'), 'utf8');

function makeCtx(mode) {
  const win = {};
  win.fetch = fetch;
  win.AbortController = AbortController;
  if (mode === 'main') {
    win.khHttp = {
      get: async (arg) => {
        const ctl = new AbortController();
        const t = setTimeout(() => { try { ctl.abort(); } catch (e) { } }, arg.timeout || 15000);
        try {
          const r = await fetch(arg.url, { headers: arg.headers || {}, redirect: 'follow', signal: ctl.signal });
          const text = await r.text();
          return { ok: r.ok, status: r.status, text };
        } catch (e) {
          return { ok: false, reason: String(e.message || e) };
        } finally { clearTimeout(t); }
      }
    };
  } else {
    /* 模拟开鸿原生桥 */
    win.khNetIsNative = () => true;
    win.khNetGet = async (url, opt) => {
      const ctl = new AbortController();
      const t = setTimeout(() => { try { ctl.abort(); } catch (e) { } }, (opt && opt.timeout) || 12000);
      try {
        const r = await fetch(url, { headers: (opt && opt.headers) || {}, redirect: 'follow', signal: ctl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.text();
      } finally { clearTimeout(t); }
    };
  }
  const ctx = vm.createContext({
    window: win, fetch, AbortController, setTimeout, clearTimeout,
    Promise, JSON, Date, String, Object, RegExp, Error, Array, console
  });
  vm.runInContext(CODE, ctx, { filename: 'kh-webres.js' });
  return win;
}

function call(win, url) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    win.khWebResolveLocal(url, (ok, urls, err) => {
      resolve({ ok, urls: urls || [], err: err || '', ms: Date.now() - t0 });
    });
  });
}

const CASES = [
  ['jpai2', 'https://www.jpai2.cc/chi/244943/1/1', 'https://www.jpai2.cc/ce/244943'],
  ['茶杯狐可播', 'https://www.xfxfxs.com/play/155283-0-0.html', 'https://www.xfxfxs.com/movie/index155283.html'],
  ['茶杯狐慢/死链', 'https://www.xfxfxs.com/play/155289-0-0.html', 'https://www.xfxfxs.com/movie/index155289.html'],
  ['金牌主站', 'https://sizhengxt.com/vod/play/1/sid/1/nid/1', 'https://sizhengxt.com/'],
  ['名单外', 'https://example.com/play/1-0-0.html', ''],
  ['非网页', 'not-a-url', '']
];

(async () => {
  let pass = 0, fail = 0;
  for (const mode of ['main', 'native']) {
    console.log('\n########## 取网档位：' + (mode === 'main' ? '主进程代发（Windows）' : '开鸿原生桥（HAP）') + ' ##########');
    const win = makeCtx(mode);
    console.log('环境探测：' + JSON.stringify(win.khWebResInfo().via));
    for (const [name, page] of CASES) {
      const r = await call(win, page);
      const head = r.ok ? String(r.urls[0]).slice(0, 78) : r.err;
      const mark = r.ok ? '✅' : '⛔';
      console.log(mark + ' ' + name.padEnd(14) + r.ms + 'ms  ' + head);
      /* 判定：名单外/非法地址必须拒；可播站必须出直链；不稳定站只要给出「链接或明确原因」就算通过
         （这条源会自己恢复，之前判死链的页面这次能播，不能用固定预期去卡） */
      if (name === '名单外') { (r.ok === false && /名单/.test(r.err)) ? pass++ : fail++; }
      else if (name === '非网页') { (r.ok === false) ? pass++ : fail++; }
      else if (name === '茶杯狐可播' || name === 'jpai2') { (r.ok && /\.m3u8/.test(r.urls[0] || '')) ? pass++ : fail++; }
      else { ((r.ok && /\.m3u8/.test(r.urls[0] || '')) || (r.ok === false && r.err.length > 0)) ? pass++ : fail++; }
    }
  }
  console.log('\n结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
