/* HongHub 前端模块：片单/平台基线/远程配置/直播/升级状态机
   由 app/index.html 单文件版拆分（1.7.72 模块化），按 <script> 顺序加载，顶层函数/常量共享全局作用域。 */
/* ---------------- 片单数据：全部为真实网络片源，每部 3 路自动回退，应用不内置任何本地视频 ---------------- */
/* 1.7.102：不再预置任何样本片源。原 6 部开源电影 / 早年预告（含 2 部完整版）已整块移除；
   片源全部来自「资源」页自建与平台入口，包内不带任何预置条目，也不留占位条目。 */
var MOVIES = [];
/* 1.7.143 扩容：片库上限 300 → 1000（1.7.143）→ 3000（1.7.144）→ 5000（1.7.158）→ 20000（1.7.164）。
   1.7.158 起因片库到 3154 部：3000 上限导致设备端只存到 2786 部、与中枢计数长期对不上。
   1.7.164 起「不设上限」：服务端库与采集都不封顶，这里只留一个 20000 的落盘目标，
   真正写不下时由 khSaveResList() 按 90% 回退，绝不出现「一部都存不进去」。
   浏览、搜索、二级分类全部走 /vod-page.json 按需分页，不受本地缓存条数影响。 */
var RES_MAX = 200000;
/* 落盘：localStorage 一般 5MB，超了会被静默吞掉（setStore 内部 try/catch），
   历史上就是这个原因让设备端条数跟中枢对不上。这里改成「写不下就按 90% 回退再写」，
   并把实际存下的条数记在 window.__KH_RES_CAP，界面可以如实显示。 */
function khSaveResList(list){
  var arr = Array.isArray(list) ? list.slice(0, RES_MAX) : [];
  /* 1.7.168：有原生桥（开鸿）就先写沙箱分片，成功即结束 —— localStorage 的 5MB 上限不再挡条数。
     写失败（空间不足等）会自动落到下面的 localStorage 回退逻辑，不会丢功能。 */
  var raw0 = '';
  try{ raw0 = JSON.stringify(arr); }catch(e0){ raw0 = ''; }
  if(raw0 && window.khResNative && window.khResNative.available()){
    if(window.khResNative.save(raw0, arr)){
      mem['kh_vod_res'] = arr;
      memRaw['kh_vod_res'] = raw0;
      window.__KH_RES_CAP = arr.length;
      window.__KH_RES_MODE = 'native';
      return arr.length;
    }
  }
  window.__KH_RES_MODE = 'local';
  for(;;){
    var raw = '';
    try{ raw = JSON.stringify(arr); }catch(e){ raw = ''; }
    if(raw){
      try{
        localStorage.setItem('kh_vod_res', raw);
        mem['kh_vod_res'] = arr;
        memRaw['kh_vod_res'] = raw;
        window.__KH_RES_CAP = arr.length;
        return arr.length;
      }catch(e2){ /* 配额满：回退 */ }
    }
    if(arr.length <= 0){
      try{ localStorage.removeItem('kh_vod_res'); }catch(e3){}
      mem['kh_vod_res'] = []; memRaw['kh_vod_res'] = '[]';
      window.__KH_RES_CAP = 0;
      return 0;
    }
    var next = Math.floor(arr.length * 0.9);
    if(next >= arr.length) next = arr.length - 1;
    if(next < 0) next = 0;
    /* 1.7.167：配额满时优先丢「最旧的采集条目」，用户自建（own）一律保住；
       原来按数组尾部裁剪，裁掉的恰好是刚采进来的新片，等于越采越旧。 */
    var dropN = arr.length - next;
    var kept = [], dropped = 0;
    for(var q = 0; q < arr.length; q++){
      var it = arr[q];
      if(dropped < dropN && it && !it.own){ dropped++; continue; }
      kept.push(it);
    }
    if(kept.length >= arr.length) kept = arr.slice(0, Math.max(0, next));
    arr = kept;
    try{ khLog('WARN', 'lib', '本地缓存写满，回落到 ' + arr.length + ' 条（片库总数不受影响，页面上按需分页取）'); }catch(e4){}
  }
}
/* ---------------- 影视资源配置：内置资源 + 自建资源 ---------------- */
var RES_CATEGORIES = ['电影','动画','短剧','剧集','纪录片','综艺'];
function getRes(){
  var v = getStore('kh_vod_res', []);
  if(!Array.isArray(v)){ khSaveResList([]); return []; }
  var out = [];
  for(var i=0;i<v.length;i++){
    var r = v[i];
    if(r && typeof r.title === 'string' && Array.isArray(r.sources) && r.sources.length) out.push(r);
  }
  return out;
}
/* 1.7.91 #53：儿童模式在数据源头过滤，首页 / 分类 / 搜索 / 推荐 / 自动下一部共用同一份结果 */
function allMovies(){
  var list = MOVIES.concat(getRes());
  try{
    if(typeof khKidOn === 'function' && khKidOn() && typeof khKidAllows === 'function'){
      return list.filter(function(m){ return khKidAllows(m); });
    }
  }catch(e){}
  return list;
}
/* 最近观看置顶：按本机历史顺序，最近看过的排前；未看过的保持原相对顺序（稳定排序）。 */
function khRecentFirst(list){
  var hist = getHistory();
  var rank = {};
  for(var i=0;i<hist.length;i++) rank[hist[i]] = i;
  return list.slice().sort(function(a,b){
    var ra = (a.id in rank) ? rank[a.id] : Number.MAX_SAFE_INTEGER;
    var rb = (b.id in rank) ? rank[b.id] : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}
/* ---------------- 各大网站平台影视资源（2026-11-13 同步更新） ----------------
   预置平台从 6 个扩充到 13 个，全部为官方站点首页；下方 SEARCH_TPL 为每个平台
   按分类同步更新的官方检索 / 频道入口，均已逐条 HTTP 实测可达。 */
/* mode：wap=移动 H5（移动 UA 打开 mobile 地址）/ pc=官方桌面网页
   oversea=海外站（需网络条件，建议系统浏览器）/ project=只读项目页。
   mobile 与 mode 由 _signtmp/probe_platforms.py 双 UA 实测得出：
   1905 / 猫眼 / YY 的 www 域对桌面 UA 返回 403 / 403 / 436，移动 UA 则为 200；
   淘票票 www 域 8 跳重定向到登录页（-310 元凶之一），已换成不跳转的落地域名。 */
var PLAT_MODE = {
  wap:{label:'H5 可看',hint:'手机/平板网页版，点开即用',direct:true},
  pc:{label:'网页版',hint:'官方桌面网页，可在顶部切手机版',direct:true},
  oversea:{label:'海外站',hint:'受网络条件限制，建议系统浏览器打开',direct:false},
  project:{label:'只读项目页',hint:'第三方桌面端项目介绍，不能安装到开鸿',direct:false}
};
var BUILTIN_SITES = [
  {name:"哔哩哔哩",url:"https://www.bilibili.com",color:"#FB7299",tag:"B",cat:"综合视频",mode:"wap",mobile:"https://m.bilibili.com/"},
  {name:"腾讯视频",url:"https://v.qq.com",color:"#FF6A00",tag:"腾",cat:"综合视频",mode:"wap",mobile:"https://m.v.qq.com/"},
  {name:"爱奇艺",url:"https://www.iqiyi.com",color:"#00BE06",tag:"爱",cat:"综合视频",mode:"wap",mobile:"https://m.iqiyi.com/"},
  {name:"优酷",url:"https://www.youku.com",color:"#1E8FFF",tag:"优",cat:"综合视频",mode:"wap",mobile:"https://m.youku.com/"},
  {name:"芒果TV",url:"https://www.mgtv.com",color:"#FF7A2F",tag:"芒",cat:"综合视频",mode:"wap",mobile:"https://m.mgtv.com/"},
  {name:"西瓜视频",url:"https://www.ixigua.com",color:"#F04142",tag:"西",cat:"综合视频",mode:"wap",mobile:"https://m.ixigua.com/"},
  {name:"咪咕视频",url:"https://www.miguvideo.com",color:"#E60012",tag:"咪",cat:"综合视频",mode:"wap",mobile:"https://m.miguvideo.com/"},
  {name:"AcFun",url:"https://www.acfun.cn",color:"#FD4C5B",tag:"A",cat:"综合视频",mode:"wap",mobile:"https://m.acfun.cn/"},
  {name:"搜狐视频",url:"https://tv.sohu.com",color:"#FF6600",tag:"搜",cat:"综合视频",mode:"pc"},
  {name:"乐视视频",url:"https://www.le.com",color:"#D4237A",tag:"乐",cat:"综合视频",mode:"wap",mobile:"https://m.le.com/"},
  {name:"PPTV 聚力",url:"https://www.pptv.com",color:"#1E8FFF",tag:"P",cat:"综合视频",mode:"wap",mobile:"https://m.pptv.com/"},
  {name:"央视频",url:"https://www.yangshipin.cn",color:"#D2232A",tag:"央",cat:"综合视频",mode:"pc"},
  {name:"风行网",url:"https://www.fun.tv",color:"#FF5000",tag:"风",cat:"综合视频",mode:"pc"},
  {name:"好看视频",url:"https://haokan.baidu.com",color:"#2932E1",tag:"好",cat:"综合视频",mode:"pc"},
  {name:"央视网",url:"https://tv.cctv.com",color:"#B01F24",tag:"视",cat:"综合视频",mode:"pc"},
  {name:"中国蓝TV",url:"https://www.cztv.com",color:"#0057B8",tag:"蓝",cat:"广电官网",mode:"pc"},
  {name:"荔枝网",url:"https://www.jstv.com",color:"#E8442E",tag:"荔",cat:"广电官网",mode:"pc"},
  {name:"SMG上海台",url:"https://www.smg.cn",color:"#1E8FFF",tag:"上",cat:"广电官网",mode:"pc"},
  {name:"抖音",url:"https://www.douyin.com",color:"#161823",tag:"抖",cat:"短视频/社区",mode:"pc"},
  {name:"快手",url:"https://www.kuaishou.com",color:"#FF4906",tag:"快",cat:"短视频/社区",mode:"wap"},
  {name:"梨视频",url:"https://www.pearvideo.com",color:"#FF6633",tag:"梨",cat:"短视频/社区",mode:"pc"},
  {name:"腾讯微视",url:"https://weishi.qq.com",color:"#FF6A00",tag:"微",cat:"短视频/社区",mode:"wap"},
  {name:"豆瓣电影",url:"https://movie.douban.com",color:"#2E963D",tag:"豆",cat:"影视资讯/数据库",mode:"wap",mobile:"https://m.douban.com/movie/"},
  {name:"1905电影网",url:"https://www.1905.com",color:"#C8102E",tag:"19",cat:"影视资讯/数据库",mode:"wap",mobile:"https://m.1905.com/"},
  {name:"猫眼电影",url:"https://www.maoyan.com",color:"#EE4D2D",tag:"猫",cat:"影视资讯/数据库",mode:"wap",mobile:"https://m.maoyan.com/"},
  {name:"淘票票",url:"https://dianying.taobao.com",color:"#FF5000",tag:"淘",cat:"影视资讯/数据库",mode:"wap",mobile:"https://m.taopiaopiao.com/"},
  {name:"斗鱼",url:"https://www.douyu.com",color:"#FF5C00",tag:"鱼",cat:"直播平台",mode:"pc",mobile:"https://m.douyu.com/"},
  {name:"虎牙直播",url:"https://www.huya.com",color:"#FF8000",tag:"虎",cat:"直播平台",mode:"wap",mobile:"https://m.huya.com/"},
  {name:"YY直播",url:"https://www.yy.com",color:"#FF6A00",tag:"Y",cat:"直播平台",mode:"wap",mobile:"https://m.yy.com/"},
  {name:"IMDb",url:"https://www.imdb.com",color:"#F5C518",tag:"IM",cat:"海外官方",mode:"oversea"},
  {name:"烂番茄",url:"https://www.rottentomatoes.com",color:"#FA320A",tag:"RT",cat:"海外官方",mode:"oversea"},
  {name:"YouTube",url:"https://www.youtube.com",color:"#FF0000",tag:"YT",cat:"海外官方",mode:"oversea"},
  {name:"Vimeo",url:"https://vimeo.com",color:"#1AB7EA",tag:"VM",cat:"海外官方",mode:"oversea"},
  {name:"找剧AI",url:"https://zhaoju4.com/",color:"#7C5CFF",tag:"找",cat:"AI 搜剧",mode:"pc"},
  {name:"红果短剧",url:"https://hongguoduanju.com/",color:"#FF4D4F",tag:"红",cat:"短剧平台",mode:"wap"},
  {name:"hongguo-player",url:"https://git.hiwiki.org/zh-CN/repo/yangbin1322/hongguo-player",color:"#3B456B",tag:"H",cat:"第三方桌面端",mode:"project"},
  {name:"华数TV",url:"https://www.wasu.com.cn",color:"#1E8FFF",tag:"华",cat:"综合视频",mode:"pc"},
  {name:"网易视频",url:"https://v.163.com",color:"#E60012",tag:"易",cat:"综合视频",mode:"pc"},
  {name:"凤凰视频",url:"https://v.ifeng.com",color:"#F5A623",tag:"凤",cat:"综合视频",mode:"pc"},
  {name:"时光网",url:"https://www.mtime.com",color:"#2B6CB0",tag:"光",cat:"影视资讯/数据库",mode:"pc"},
  {name:"网易CC直播",url:"https://live.163.com",color:"#E60012",tag:"C",cat:"直播平台",mode:"pc"},
  {name:"龙珠直播",url:"https://www.longzhu.com",color:"#1E8FFF",tag:"珠",cat:"直播平台",mode:"wap",mobile:"https://m.longzhu.com/"},
  {name:"六间房",url:"https://www.6.cn",color:"#FF4D4F",tag:"六",cat:"直播平台",mode:"pc"},
  {name:"小红书",url:"https://www.xiaohongshu.com",color:"#FF2442",tag:"书",cat:"短视频/社区",mode:"pc"},
  {name:"齐鲁网",url:"https://www.iqilu.com",color:"#0057B8",tag:"鲁",cat:"广电官网",mode:"pc"},
  {name:"北京时间",url:"https://www.btime.com",color:"#D2232A",tag:"京",cat:"广电官网",mode:"pc"},
  {name:"四川广电",url:"https://www.sctv.com",color:"#2E963D",tag:"川",cat:"广电官网",mode:"pc"},
  {name:"河北广电",url:"https://www.hebtv.com",color:"#1E8FFF",tag:"冀",cat:"广电官网",mode:"pc"},
  {name:"黑龙江广电",url:"https://www.hljtv.com",color:"#7C5CFF",tag:"黑",cat:"广电官网",mode:"pc"},
  {name:"云南广电",url:"https://www.yntv.cn",color:"#1AB7EA",tag:"滇",cat:"广电官网",mode:"pc"},
  {name:"广西广电",url:"https://www.gxtv.cn",color:"#FF7A2F",tag:"桂",cat:"广电官网",mode:"pc"},
  {name:"内蒙古广电",url:"https://www.nmtv.cn",color:"#8B5E3C",tag:"蒙",cat:"广电官网",mode:"pc"},
  {name:"山西广电",url:"https://www.sxrtv.com",color:"#C8102E",tag:"晋",cat:"广电官网",mode:"pc"},
  {name:"河南广电",url:"https://www.hntv.tv",color:"#E8442E",tag:"豫",cat:"广电官网",mode:"pc"},
  {name:"贵州广电",url:"https://www.gzstv.com",color:"#00BE06",tag:"黔",cat:"广电官网",mode:"pc"},
  {name:"甘肃广电",url:"https://www.gstv.com.cn",color:"#B8860B",tag:"陇",cat:"广电官网",mode:"pc"},
  {name:"吉林广电",url:"https://www.jlntv.cn",color:"#2932E1",tag:"吉",cat:"广电官网",mode:"pc"},
  {name:"江西广电",url:"https://www.jxntv.cn",color:"#D4237A",tag:"赣",cat:"广电官网",mode:"pc"},
  {name:"湖北广电",url:"https://www.hbtv.com.cn",color:"#00665A",tag:"鄂",cat:"广电官网",mode:"pc"},
  {name:"天津北方网",url:"https://www.enorth.com.cn",color:"#D2232A",tag:"津",cat:"广电官网",mode:"pc"},
  {name:"南方网",url:"https://www.southcn.com",color:"#0057B8",tag:"粤",cat:"广电官网",mode:"pc"},
  {name:"安徽广电",url:"https://www.ahtv.cn",color:"#2E963D",tag:"皖",cat:"广电官网",mode:"pc"},
  {name:"重庆广电",url:"https://www.cbg.cn",color:"#FF6A00",tag:"渝",cat:"广电官网",mode:"pc"},
  {name:"南海网",url:"https://www.hinews.cn",color:"#1AB7EA",tag:"琼",cat:"广电官网",mode:"pc"},
  {name:"新疆广电",url:"https://www.xjtvs.com.cn",color:"#7C5CFF",tag:"新",cat:"广电官网",mode:"pc"},
  {name:"宁夏广电",url:"https://www.nxtv.cn",color:"#E60012",tag:"宁",cat:"广电官网",mode:"pc"},
  {name:"陕西广电",url:"http://www.snrtv.com/",color:"#C8102E",tag:"陕",cat:"广电官网",mode:"pc"},
  {name:"香港TVB",url:"https://www.tvb.com",color:"#3B456B",tag:"港",cat:"广电官网",mode:"pc"},
  {name:"VEVO",url:"https://www.vevo.com",color:"#FF0000",tag:"VE",cat:"海外官方",mode:"oversea"},
  {name:"腾讯动漫",url:"https://ac.qq.com",color:"#FF6A00",tag:"腾",cat:"动漫漫画",mode:"pc"},
  {name:"B站漫画",url:"https://manga.bilibili.com",color:"#FB7299",tag:"漫",cat:"动漫漫画",mode:"pc"},
  {name:"快看漫画",url:"https://www.kuaikanmanhua.com",color:"#FF5C8A",tag:"快",cat:"动漫漫画",mode:"pc"},
  {name:"直播吧",url:"https://www.zhibo8.com",color:"#1E8FFF",tag:"直",cat:"体育视频",mode:"pc"},
  {name:"懂球帝",url:"https://www.dongqiudi.com",color:"#00BE06",tag:"懂",cat:"体育视频",mode:"pc"},
  {name:"虎扑",url:"https://www.hupu.com",color:"#FF8000",tag:"扑",cat:"体育视频",mode:"pc"},
  {name:"腾讯体育",url:"https://sports.qq.com",color:"#FF6A00",tag:"体",cat:"体育视频",mode:"pc"},
  {name:"央视体育",url:"https://sports.cctv.com",color:"#B01F24",tag:"视",cat:"体育视频",mode:"pc"},
  {name:"微博",url:"https://weibo.com",color:"#E6162D",tag:"微",cat:"短视频/社区",mode:"pc"},
  {name:"皮皮虾",url:"https://www.pipix.com",color:"#FF6633",tag:"皮",cat:"短视频/社区",mode:"pc"},
  {name:"福建海博TV",url:"https://www.fjtv.net",color:"#0057B8",tag:"闽",cat:"广电官网",mode:"pc"},
  {name:"青海长云网",url:"https://www.qhbtv.com.cn",color:"#2E963D",tag:"青",cat:"广电官网",mode:"pc"},
  {name:"西藏之声",url:"http://www.vtibet.com",color:"#7C5CFF",tag:"藏",cat:"广电官网",mode:"pc"},
  {name:"百视通BesTV",url:"https://www.bestv.com.cn",color:"#1E8FFF",tag:"百",cat:"综合视频",mode:"pc"},
  {name:"网易云音乐",url:"https://music.163.com",color:"#C20C0C",tag:"云",cat:"音乐",mode:"pc"},
  {name:"QQ音乐",url:"https://y.qq.com",color:"#31C27C",tag:"Q",cat:"音乐",mode:"pc"},
  {name:"酷狗音乐",url:"https://www.kugou.com",color:"#2C9CF0",tag:"狗",cat:"音乐",mode:"pc"},
  {name:"酷我音乐",url:"https://www.kuwo.cn",color:"#FFB800",tag:"酷",cat:"音乐",mode:"pc"},
  {name:"咪咕音乐",url:"https://music.migu.cn",color:"#E60012",tag:"咪",cat:"音乐",mode:"pc"},
  {name:"全民K歌",url:"https://kg.qq.com",color:"#FF4D4F",tag:"唱",cat:"音乐",mode:"pc"},
  {name:"汽水音乐",url:"https://music.douyin.com",color:"#FE2C55",tag:"汽",cat:"音乐",mode:"pc"},
  {name:"Apple Music",url:"https://music.apple.com/cn",color:"#FA2D48",tag:"A",cat:"音乐",mode:"pc"},
  {name:"千千音乐",url:"https://music.taihe.com",color:"#1E90FF",tag:"千",cat:"音乐",mode:"pc"},
  {name:"荔枝FM",url:"https://www.lizhi.fm",color:"#FF4D4F",tag:"荔",cat:"有声/播客",mode:"pc"},
  {name:"Spotify",url:"https://open.spotify.com",color:"#1DB954",tag:"S",cat:"音乐（海外）",mode:"oversea"},
  {name:"YouTube Music",url:"https://music.youtube.com",color:"#FF0000",tag:"YM",cat:"音乐（海外）",mode:"oversea"},
  {name:"SoundCloud",url:"https://soundcloud.com",color:"#FF5500",tag:"SC",cat:"音乐（海外）",mode:"oversea"},
  {name:"澎湃新闻",url:"https://www.thepaper.cn",color:"#1A1A1A",tag:"澎",cat:"资讯/门户",mode:"pc"},
  {name:"观察者网",url:"https://www.guancha.cn",color:"#C8102E",tag:"观",cat:"资讯/门户",mode:"pc"},
  {name:"36氪",url:"https://36kr.com",color:"#121212",tag:"36",cat:"资讯/门户",mode:"pc"},
  {name:"人民网视频",url:"https://tv.people.com.cn",color:"#D2232A",tag:"人",cat:"资讯/门户",mode:"pc"},
  {name:"新华网",url:"https://www.news.cn",color:"#E60012",tag:"新",cat:"资讯/门户",mode:"pc"},
  {name:"中新网",url:"https://www.chinanews.com",color:"#0057B8",tag:"中",cat:"资讯/门户",mode:"pc"},
  {name:"新浪体育",url:"https://sports.sina.com.cn",color:"#FF8200",tag:"浪",cat:"资讯/门户",mode:"pc"},
  {name:"搜狐体育",url:"https://sports.sohu.com",color:"#FF6600",tag:"狐",cat:"资讯/门户",mode:"pc"},
  {name:"懂车帝",url:"https://www.dongchedi.com",color:"#0066FF",tag:"车",cat:"汽车",mode:"pc"},
  {name:"汽车之家",url:"https://www.autohome.com.cn",color:"#F47B2A",tag:"家",cat:"汽车",mode:"pc"},
  {name:"游民星空",url:"https://www.gamersky.com",color:"#2E963D",tag:"游",cat:"游戏",mode:"pc"},
  {name:"17173",url:"https://www.17173.com",color:"#E8442E",tag:"17",cat:"游戏",mode:"pc"},
  {name:"4399",url:"https://www.4399.com",color:"#FF6600",tag:"43",cat:"游戏",mode:"pc"},
  {name:"下厨房",url:"https://www.xiachufang.com",color:"#E23B3B",tag:"厨",cat:"生活/图文",mode:"pc"},
  {name:"图虫",url:"https://tuchong.com",color:"#2932E1",tag:"图",cat:"生活/图文",mode:"pc"},
  {name:"站酷",url:"https://www.zcool.com.cn",color:"#0099FF",tag:"站",cat:"生活/图文",mode:"pc"},
  {name:"知乎",url:"https://www.zhihu.com",color:"#0066FF",tag:"知",cat:"生活/图文",mode:"pc"},
  {name:"大众点评",url:"https://www.dianping.com",color:"#FF6633",tag:"评",cat:"生活/图文",mode:"pc"},
  {name:"网易公开课",url:"https://open.163.com",color:"#E60012",tag:"课",cat:"教育",mode:"pc"},
  {name:"腾讯课堂",url:"https://ke.qq.com",color:"#FF6A00",tag:"堂",cat:"教育",mode:"pc"},
  {name:"喜马拉雅",url:"https://www.ximalaya.com",color:"#FF8200",tag:"喜",cat:"有声/播客",mode:"pc"},
  {name:"小宇宙播客",url:"https://www.xiaoyuzhoufm.com",color:"#5B8DEF",tag:"宙",cat:"有声/播客",mode:"pc"},
  {name:"蜻蜓FM",url:"https://www.qingting.fm",color:"#2E7D32",tag:"蜻",cat:"有声/播客",mode:"pc"},
  {name:"花椒直播",url:"https://www.huajiao.com",color:"#FF5C00",tag:"椒",cat:"直播平台",mode:"pc"},
  {name:"映客直播",url:"https://www.inke.cn",color:"#FF2442",tag:"映",cat:"直播平台",mode:"pc"},
  {name:"酷狗直播",url:"https://fanxing.kugou.com",color:"#2C9CF0",tag:"星",cat:"直播平台",mode:"pc"},
  {name:"淘宝直播",url:"https://live.taobao.com",color:"#FF5000",tag:"淘",cat:"电商直播",mode:"pc"},
  {name:"京东直播",url:"https://zhibo.jd.com",color:"#E1251B",tag:"京",cat:"电商直播",mode:"pc"}
];
/* 平台 × 影视资源分类：与站内 RES_CATEGORIES / MOVIES 的分类口径保持一致 */
var PLATFORM_CATS = [
  {cat:'电影', kw:'电影'},
  {cat:'动画', kw:'动漫'},
  {cat:'短剧', kw:'短剧'},
  {cat:'剧集', kw:'电视剧'},
  {cat:'纪录片', kw:'纪录片'},
  {cat:'综艺', kw:'综艺'}
];
/* 官方检索模板，{kw} 会被替换为 URL 编码的关键词。逐条 HTTP 实测：
   - 仅保留服务端渲染、HTML 回显检索词、参数真实生效的入口；
   - 梨视频、1905、YY、淘票票及海外站、多数广电门户实测无稳定公开检索页，留空并诚实标「官方首页」，
     不再把首页伪装成分类直达。当前共 20 个平台提供真·分类检索。 */
var SEARCH_TPL = {
  '哔哩哔哩':'https://search.bilibili.com/all?keyword={kw}',
  '腾讯视频':'https://v.qq.com/x/search/?q={kw}',
  '爱奇艺':'https://so.iqiyi.com/so/q_{kw}',
  '优酷':'https://so.youku.com/search_video/q_{kw}',
  '芒果TV':'https://www.mgtv.com/so/?keyword={kw}',
  '西瓜视频':'https://www.ixigua.com/search/{kw}/',
  '咪咕视频':'https://www.miguvideo.com/mgs/website/prd/search.html?keyword={kw}',
  'AcFun':'https://www.acfun.cn/search?keyword={kw}',
  '乐视视频':'https://so.le.com/s?wd={kw}',
  'PPTV 聚力':'https://search.pptv.com/s_video?kw={kw}',
  '央视网':'https://search.cctv.com/search.php?qtext={kw}&type=web',
  '抖音':'https://www.douyin.com/search/{kw}',
  '快手':'https://www.kuaishou.com/search/video?searchKey={kw}',
  '腾讯微视':'https://weishi.qq.com/search?keyword={kw}',
  '豆瓣电影':'https://search.douban.com/movie/subject_search?search_text={kw}',
  '猫眼电影':'https://m.maoyan.com/apollo/search?query={kw}',
  '斗鱼':'https://www.douyu.com/search?kw={kw}',
  '虎牙直播':'https://www.huya.com/search?kw={kw}',
  '找剧AI':'https://zhaoju4.com/search?keyword={kw}',
  '红果短剧':'https://hongguoduanju.com/search?keyword={kw}'
};
function platformKw(cat){
  for(var i=0;i<PLATFORM_CATS.length;i++) if(PLATFORM_CATS[i].cat === cat) return PLATFORM_CATS[i].kw;
  return cat || '电影';
}
/* 生成某平台某关键词的官方资源入口；无模板时降级到平台首页 */
function platformUrl(name, kw){
  var t = SEARCH_TPL[name];
  if(t) return t.replace('{kw}', encodeURIComponent(kw));
  for(var i=0;i<BUILTIN_SITES.length;i++) if(BUILTIN_SITES[i].name === name) return BUILTIN_SITES[i].url;
  return 'https://www.bilibili.com';
}
function platformSearchCount(){
  var n = 0;
  for(var k in SEARCH_TPL){ if(Object.prototype.hasOwnProperty.call(SEARCH_TPL,k) && SEARCH_TPL[k]) n++; }
  return n;
}
/* 取 URL 域名，用于平台入口的简洁副标题（完整地址放 title 与复制） */
function hostOf(u){
  try{ return new URL(u).host; }catch(e){ return String(u || '').slice(0, 30); }
}
/* 平台入口副标题：分类直达显示「域名 · 检索「关键词」」，无模板的显示官方首页 */
function platformSub(name, purl, kw){
  return hostOf(purl) + ' · ' + (SEARCH_TPL[name] ? '检索「' + kw + '」' : '官方首页');
}
/* ---- 平台打开方式（1.6.0）----
   桌面 UA 在 1905 / 猫眼 / YY 上会被 403 / 403 / 436 拒绝，移动 UA 才是 200；
   因此每个平台带一个 UA 模式，原生网页页据此设 User-Agent。 */
function siteByName(name){
  for(var i=0;i<BUILTIN_SITES.length;i++) if(BUILTIN_SITES[i].name === name) return BUILTIN_SITES[i];
  return null;
}
function platMode(s){
  var m = s && s.mode;
  return (m && PLAT_MODE[m]) ? m : 'pc';
}
function platDirect(s){ return !!PLAT_MODE[platMode(s)].direct; }
/* 官网入口默认落地地址：优先实测可用的移动 H5 */
function platOpenUrl(s){
  if(s && typeof s.mobile === 'string' && /^https?:\/\//i.test(s.mobile)) return s.mobile;
  return s ? s.url : '';
}
/* 官网入口的 UA / 打开模式：完整传给原生网页页，oversea / project 只用于显示提示 */
function platEntryMode(s){
  return platMode(s);
}
/* 分类检索页的 UA：m.* 域用移动 UA，其余统一桌面 UA（检索页多为 PC 站） */
function platSearchMode(name, purl){
  try{ if(/^m\./i.test(new URL(purl).hostname)) return 'wap'; }catch(e){}
  return 'pc';
}
function platBadge(s){
  var m = platMode(s), c = PLAT_MODE[m];
  var cls = m === 'wap' ? 'wap' : (m === 'pc' ? 'pc' : 'warn');
  return '<span class="pmode ' + cls + '" title="' + esc(c.hint) + '">' + c.label + '</span>';
}
/* 可直接打开的排前面，受限站点自动沉底；「按可播率」时先按 7 天实测可播率再按直达 */
function platSorted(list){
  var byRate = state.platSort === 'rate';
  return list.slice().sort(function(a,b){
    if(byRate){
      var ra = khPlatRate(a.name), rb = khPlatRate(b.name);
      if(rb - ra > 0.0001) return 1;
      if(ra - rb > 0.0001) return -1;
    }
    var d = (platDirect(b) ? 1 : 0) - (platDirect(a) ? 1 : 0);
    return d;
  });
}
/* 平台可播率：本机按天累计探测结果，保留最近 7 天（不伪造全网热度，只报本机实测） */
var PLAT_HIST_KEY = 'kh_plat_hist';
function khPlatHistAll(){ try{ return getStore(PLAT_HIST_KEY, {}) || {}; }catch(e){ return {}; } }
function khPlatHistAdd(name, ok){
  try{
    var all = khPlatHistAll();
    var day = new Date().toISOString().slice(0, 10);
    var rec = all[name] || {};
    var d = rec[day] || { ok: 0, bad: 0 };
    if(ok) d.ok = (d.ok || 0) + 1; else d.bad = (d.bad || 0) + 1;
    rec[day] = d;
    /* 只保留 7 天，避免 208 平台 × 无限天数把本地存储撑爆 */
    var days = Object.keys(rec).sort().slice(-7);
    var slim = {}; for(var i=0;i<days.length;i++) slim[days[i]] = rec[days[i]];
    all[name] = slim;
    setStore(PLAT_HIST_KEY, all);
  }catch(e){}
}
function khPlatRate(name){
  try{
    var rec = khPlatHistAll()[name] || {};
    var ok = 0, bad = 0;
    for(var k in rec){ if(Object.prototype.hasOwnProperty.call(rec, k)){ ok += rec[k].ok || 0; bad += rec[k].bad || 0; } }
    var total = ok + bad;
    if(!total) return -1;                 /* 无数据：不参与排序，也不显示假百分比 */
    return ok / total;
  }catch(e){ return -1; }
}
function khPlatRateLabel(name){
  var r = khPlatRate(name);
  if(r < 0) return '';
  var pct = Math.round(r * 100);
  var cls = pct >= 70 ? 'ok' : (pct >= 40 ? 'ping' : 'down');
  return '<span class="pdot ' + cls + '" title="本机最近 7 天实测可播率 ' + pct + '%（' +
    ((khPlatHistAll()[name] && Object.keys(khPlatHistAll()[name]).length) || 0) + ' 天数据）"></span>' +
    '<span style="color:#8A8FA3;font-size:11.5px;margin-left:4px">' + pct + '%</span>';
}

/* ---------------- 红果 / 找剧AI 一键直达（云端清单可热更新） ----------------
   红果官方网页版 hongguoduanju.com（novelquickapp.com 会 302 到此，直接用落地域名避免重定向循环）。
   hgDetail 指向当日热播剧的播放页，由工程流水线每次发版时从官网抓取后写进云端清单。 */
var KH_QUICK_DEFAULT = {
  hgHome:'https://hongguoduanju.com/',
  hgRank:'https://hongguoduanju.com/rank/hot-drama',
  hgDetail:'https://hongguoduanju.com/detail?series_id=7705741128217152574',
  zjHome:'https://zhaoju4.com/',
  zjSearch:'https://zhaoju4.com/search'
};
window.KH_QUICK = null;
function khQuick(){ return window.KH_QUICK || KH_QUICK_DEFAULT; }

/* ---------------- 问题中心 · 自动收集（1.7.0） ----------------
   统一收集脚本 / 资源 / 播放 / 异步 / 平台巡检 / 片源 / 清单 / 升级 / 兼容 /
   原生网页页回流等异常，本地环形持久化（最多 300 条）、60 秒同类去重、分级统计。
   数据只存本机、不上传，不含账号与片源内容；「问题」页可一键复制诊断报告。 */
var ISSUE_KEY = 'kh_issues_v1';
var ISSUE_CFG_KEY = 'kh_issue_cfg_v1';
var ISSUE_MAX = 300;
var ISSUE_MERGE_MS = 60000;
var ISSUE_KINDS = {'脚本':'error','资源':'warn','播放':'error','异步':'error','渲染':'error',
  '平台':'warn','源':'warn','清单':'warn','升级':'warn','兼容':'warn',
  '网页':'error','自检':'info','网络':'warn'};
/* 风暴保护：同一类别 1 小时内累计超过该值后只加计数，不再新增条目 */
var ISSUE_KIND_HOURLY = 120;
/* 每日外发上限：非手动触发的自动上报一天最多这么多条，超限静默到次日；
   手动「立即上报」不受限，避免客户想反馈却被拦住。 */
var ISSUE_DAILY_MAX = 50;
function issueCfg(){
  var c = getStore(ISSUE_CFG_KEY, null);
  if(!c || typeof c !== 'object') c = {auto:true, createdAt:Date.now()};
  return {auto: c.auto !== false, createdAt: c.createdAt || 0};
}
function saveIssueCfg(c){ setStore(ISSUE_CFG_KEY, c); }
function issueList(){ var v = getStore(ISSUE_KEY, []); return Array.isArray(v) ? v : []; }
function issueSev(kind){ return ISSUE_KINDS[kind] || 'warn'; }
function issueDevice(){
  var d = window.KH_DEVICE;
  if(!d) return '浏览器预览';
  return (d.marketName || d.deviceType || '未知设备') + ' / ' + (d.osFullName || '开鸿') +
         ' API' + (d.apiVersion || '?') + ' / ' + (d.tier || 'mid') + '档 / v' + (d.appVersion || '?');
}
function issueVer(){
  try{
    var d = window.KH_DEVICE || {};
    var v = d.appVersion || d.appCode || (typeof KH_APP_CODE !== 'undefined' ? KH_APP_CODE : '') || '?';
    return String(v).slice(0, 12);
  }catch(e){ return '?'; }
}
function issuePlat(){
  try{
    if(window.KH_HARMONY) return 'hap';
    if(window.KH_DESKTOP) return 'desktop';
    return 'web';
  }catch(e){ return 'web'; }
}
/* 当日计数，键随日期滚动，跨天自动归零 */
function issueDaily(){
  var day = new Date().toISOString().slice(0, 10);
  var d = getStore('kh_issue_daily_v1', null);
  if(!d || typeof d !== 'object' || d.day !== day) d = {day: day, n: 0};
  return d;
}
/* 外发 URL 再脱敏一层：去掉 query 里的签名 / token 键，路径只留到 160 字 */
function issueSafeUrl(u){
  try{
    var x = new URL(String(u));
    var banned = /^(token|auth|auth_key|authkey|sign|signature|sig|key|api_key|apikey|access_token|secret|password|pwd|expires|st|wssecret|wstime|e)$/i;
    var qs = [];
    x.searchParams.forEach(function(v, k){
      if(banned.test(k)) return;
      qs.push(k + '=' + (String(v).length > 12 ? '[v]' : v));
    });
    return (x.origin + x.pathname).slice(0, 160) + (qs.length ? '?' + qs.slice(0, 3).join('&') : '');
  }catch(e){ return String(u || '').slice(0, 80).replace(/[?&#].*$/, ''); }
}
function issuePush(kind, msg, extra){
  try{
    if(!issueCfg().auto) return;
    var text = String(msg === undefined ? '' : msg).replace(/\s+/g, ' ').slice(0, 240);
    if(!text) return;
    var view = (typeof state !== 'undefined' && state) ? state.view : 'boot';
    var host = (extra && extra.url) ? hostOf(extra.url) : '';
    /* 指纹：类别|错误码|页面|域名|版本|平台|文案前 80 字。
       带版本才能判断「新版是否已修好」，带平台才能区分桌面 / HAP / 网页。 */
    var ver = issueVer(), plat = issuePlat();
    var key = kind + '|' + String((extra && extra.code) || '') + '|' + view + '|' + host + '|' + ver + '|' + plat + '|' + text.slice(0, 80);
    var now = Date.now(), list = issueList(), hit = null;
    for(var i=0;i<list.length && i<40;i++){
      if(list[i].key === key && now - (list[i].ts || 0) < ISSUE_MERGE_MS){ hit = list[i]; break; }
    }
    if(hit){
      hit.n = (hit.n || 1) + 1; hit.ts = now; hit.lastTs = now;
      if(!hit.firstTs) hit.firstTs = hit.ts;
      if(extra && extra.url) hit.url = issueSafeUrl(extra.url);
    } else {
      var sameKind = 0;
      for(var j=0;j<list.length;j++){ if(list[j].kind === kind && now - (list[j].ts || 0) < 3600000) sameKind += (list[j].n || 1); }
      if(sameKind >= ISSUE_KIND_HOURLY){
        for(var m=0;m<list.length;m++){ if(list[m].kind === kind){ list[m].n = (list[m].n || 1) + 1; list[m].ts = now; list[m].lastTs = now; break; } }
        setStore(ISSUE_KEY, list);
        return;
      }
      var row = {key:key, ts:now, firstTs:now, lastTs:now, kind:kind, msg:text, n:1, sev:issueSev(kind),
                 view:view, dev:issueDevice(), ver:ver, plat:plat};
      if(extra && extra.code !== undefined) row.code = String(extra.code).slice(0, 20);
      if(extra && extra.url) row.url = issueSafeUrl(extra.url);
      if(extra && extra.lv !== undefined) row.lv = Math.max(0, Number(extra.lv) || 0);
      if(extra && extra.live) row.live = true;
      if(extra && extra.buf !== undefined) row.buf = Math.max(0, Math.round(Number(extra.buf) || 0));
      list.unshift(row);
      if(list.length > ISSUE_MAX) list.length = ISSUE_MAX;
    }
    setStore(ISSUE_KEY, list);
    if(issueSev(kind) === 'error') issueRemoteMaybe();
    /* 正在问题页时不打断操作，延后重绘 */
    if(typeof state !== 'undefined' && state && state.view === 'issues' && typeof render === 'function'){
      clearTimeout(state.issuePaintTimer);
      state.issuePaintTimer = setTimeout(render, 800);
    }
  }catch(e){}
}
window.__khIssue = issuePush;
/* 原生网页页（ArkWeb）加载失败写进 AppStorage 队列，返回影站后由桥接拉回 */
window.__khPushNativeIssues = function(txt){
  try{
    var arr = JSON.parse(txt);
    if(!Array.isArray(arr)) return;
    for(var i=0;i<arr.length && i<40;i++){
      var f = String(arr[i] || '').split('\u0002');
      issuePush(f[0] || '网页', (f[1] ? '[' + f[1] + '] ' : '') + (f[2] || '网页加载失败'),
                {code:f[1] || '', url:f[3] || ''});
    }
  }catch(e){}
};
function pullNativeIssues(){
  try{
    if(window.KaihongBridge && typeof window.KaihongBridge.pullIssues === 'function'){
      window.KaihongBridge.pullIssues();
    }
  }catch(e){}
}
function issueStats(){
  var list = issueList(), now = Date.now(), day = 0, byKind = {}, byMsg = {};
  for(var i=0;i<list.length;i++){
    var it = list[i];
    if(now - (it.ts||0) < 86400000) day += (it.n || 1);
    byKind[it.kind] = (byKind[it.kind] || 0) + (it.n || 1);
    byMsg[it.key] = (byMsg[it.key] || 0) + (it.n || 1);
  }
  var top = [];
  for(var k in byMsg){ if(Object.prototype.hasOwnProperty.call(byMsg,k)) top.push({key:k, n:byMsg[k]}); }
  top.sort(function(a,b){ return b.n - a.n; });
  return {total:list.length, day:day, kinds:byKind, top:top.slice(0,8)};
}
function issueTotalCount(){
  var l = issueList(), n = 0;
  for(var i=0;i<l.length;i++) n += (l[i].n || 1);
  return n;
}
/* 自动体检：启动后 3.5 秒一次，之后每 10 分钟随源清单刷新复检 */
function runIssueSelfCheck(manual){
  try{
    var st = srcHealthStat(), m = srcMeta();
    /* 1.7.126：资源数口径修正 —— 中枢片源在启动 6 秒后才拉取，3.5 秒的首次自检读到 0 部，
       上报就写成「资源 0 部」（实测持续误报 236 条）。改为优先用本机缓存条数并标明状态。 */
    var resN = allMovies().length, cachedN = 0;
    try{ var _cr = getStore('kh_vod_res', []); cachedN = Array.isArray(_cr) ? _cr.length : 0; }catch(e){}
    var resTxt;
    if(resN > 0) resTxt = '资源 ' + resN + ' 部';
    else if(cachedN > 0) resTxt = '资源 ' + cachedN + ' 部（本机缓存）';
    else resTxt = '资源 0 部（本机库为空，等待中枢下发）';
    /* 1.7.126：探测未完成时报「探测中」，不把 unknown 当 0 报出去
       （实测同一设备 10 分钟内出现 0 / 1 / 109 三种值）。 */
    var lineTxt = (st.good > 0 || st.bad > 0)
      ? ('可用线路 ' + st.good + ' 降权 ' + st.bad)
      : ('可用线路 探测中（' + st.unknown + ' 条待定）');
    var line = resTxt + ' / 直播 ' + LIVE_CHANNELS.length +
      ' 频道 / 源清单 v' + (m.v || 0) + ' / 平台 ' + BUILTIN_SITES.length +
      ' / ' + lineTxt + ' / 已记录问题 ' + issueTotalCount() + ' 次';
    /* 1.7.190g：自动体检默认静默。
       原来每台设备每次启动 + 每 10 分钟都推一条「自动体检：…」，中枢「问题累计」被这类状态汇报灌到 76 条，
       真问题（无音轨 / 编码不支持 / 入口不可达）全被淹。现在只在这三种情况下上报：
       ① 手动体检（用户主动点，要留痕）；② 线路全废（good+bad 都是 0）；③ 降权线路达到阈值。
       平时只刷新本地状态，不产生上报条目。 */
    var allDown = (st.good + st.bad === 0);
    if(manual) issuePush('自检', '手动体检：' + line);
    else if(allDown && st.unknown > 0) issuePush('自检', '自动体检：' + line + '（线路探测全部失败）');
    /* 降权告警：阈值 5→8，且同一降权条数 6 小时内只报一次，避免同一条反复计入问题 */
    if(st.bad >= 8){
      var _badKey = 'kh_bad_alert', _bNow = Date.now(), _bOld = 0;
      try{ _bOld = Number(getStore(_badKey, 0)) || 0; }catch(e){}
      if(!_bOld || (_bNow - _bOld) > 6 * 3600 * 1000){
        try{ setStore(_badKey, _bNow); }catch(e){}
        issuePush('自检', '降权线路较多（' + st.bad + ' 条），建议检查网络或刷新源清单');
      }
    }
    var rel = window.KH_RELEASE && window.KH_RELEASE.latest, dev = window.KH_DEVICE;
    if(rel && dev && Number(dev.apiVersion) > 0 && Number(dev.apiVersion) < Number(rel.minApi)){
      issuePush('兼容', '系统 API' + dev.apiVersion + ' 低于最低要求 API' + rel.minApi);
    }
    if(manual && typeof toast === 'function') toast('体检完成：' + line);
  }catch(e){}
  pullNativeIssues();
  issueRemoteSend(false);
  if(manual && typeof render === 'function') render();
}
function issueReport(){
  var s2 = issueStats(), st = srcHealthStat(), m = srcMeta(), lines = [];
  lines.push('鸿汇影 · 问题诊断报告');
  lines.push('生成时间：' + new Date().toLocaleString('zh-CN', {hour12:false}));
  lines.push('设备：' + issueDevice());
  lines.push('应用：v' + ((window.KH_DEVICE && window.KH_DEVICE.appVersion) || '?') +
             ' / 源清单 v' + (m.v || 0) + ' / 云端 ' +
             ((window.KH_RELEASE && window.KH_RELEASE.latest && window.KH_RELEASE.latest.versionName) || '未知'));
  lines.push('规模：' + allMovies().length + ' 部资源 / ' + LIVE_CHANNELS.length + ' 频道 / ' +
             BUILTIN_SITES.length + ' 平台 / 可用线路 ' + st.good + ' 降权 ' + st.bad);
  lines.push('问题：共 ' + issueTotalCount() + ' 次 / 近 24 小时 ' + s2.day + ' 次 / 去重 ' + s2.total + ' 条');
lines.push('启动耗时：' + (Number(getStore('kh_boot_ms', 0)) || 0) + ' ms（脚本就绪到首屏渲染完成）');
  lines.push('播放：兼容模式 ' + (state.compatMode ? '开' : '关') +
    ' · 响度均衡 ' + (state.loudnessEq ? (state.audioGraph ? '开（已接音频图）' : '开（待播放接入）') : '关'));
  var _ps = state.playStats || {};
  lines.push('本次播放：首帧 ' + (_ps.firstFrameMs ? _ps.firstFrameMs + ' ms' : '未起播') +
    ' · 缓冲 ' + (_ps.buffering || 0) + ' 次 · 降档 ' + (_ps.downgrades || 0) + ' 次 · 切源 ' + (_ps.sourceSwitches || 0) + ' 次');
  if(window.KH_ENV_INFO){
    var _ei = window.KH_ENV_INFO;
    var _disk = _ei.diskFreeBytes == null ? '未知' : (Math.round(_ei.diskFreeBytes / 1024 / 1024) + 'MB 可用');
    lines.push('环境：硬件加速 ' + (_ei.disableGpu ? '已关闭（软渲染）' : '默认') +
      ' · 数据目录 ' + (_ei.writeOk === true ? '可写' : (_ei.writeOk === false ? '不可写' : '未知')) +
      (_ei.portsExhausted ? ' · 端口曾全部占用' : '') +
      ' · 系统 ' + (_ei.platform || '?') + ' ' + (_ei.sysVersion || '?') + (_ei.oldSystem ? '（版本偏低，可能不兼容）' : '') +
      ' · 磁盘 ' + _disk + (_ei.diskOk === false ? '（空间紧张）' : ''));
  }
  /* 本机桥能力（#118）：标注桌面 Electron 桥是否就绪；纯网页 / HAP 为无桥环境，如实呈现 */
  try{
    var _bridges = [
      ['外部播放器', !!window.khExternal],
      ['系统通知', !!window.khNotify],
      ['下载进度', !!window.khDownload],
      ['媒体快捷键', !!window.khShortcut]
    ];
    lines.push('本机桥：' + _bridges.map(function(b){ return b[0] + (b[1] ? ' 可用' : ' 不可用'); }).join(' · '));
  }catch(e){}
  /* 升级链路状态并入诊断报告（#104）：当前阶段 + 最近一次升级尝试 */
  try{
    var _up = window.KH_UPGRADE;
    var _att = getStore('kh_upgrade_attempt', null);
    if(_up || _att){
      lines.push('---- 升级 ----');
      if(_up){
        var _ulabel = KH_UPGRADE_STAGES[_up.stage] || _up.stage || '?';
        lines.push('当前阶段：' + _ulabel + ' · ' + esc(String(_up.message || '')) +
          (_up.percent ? ' · ' + _up.percent + '%' : '') +
          (_up.failKind ? ' · 失败归类 ' + _up.failKind : ''));
      }
      if(_att && _att.from != null){
        lines.push('上次尝试：从 #' + _att.from + ' · ' +
          new Date(Number(_att.at)).toLocaleString('zh-CN',{hour12:false}) + ' · ' + (_att.kind || 'install'));
      }
    }
  }catch(e){}
  if(window.KH_CRASH_LOG && window.KH_CRASH_LOG.length){
    lines.push('---- 本机崩溃 / 异常（最近 ' + window.KH_CRASH_LOG.length + ' 条）----');
    for(var ci=0; ci<window.KH_CRASH_LOG.length && ci<10; ci++){
      var cr = window.KH_CRASH_LOG[ci];
      lines.push(new Date(cr.ts).toLocaleString('zh-CN', {hour12:false}) + ' [' + cr.kind + '] ×' + (cr.n||1) + ' ' + cr.reason);
    }
  }
  lines.push('---- 高频问题 ----');
  for(var i=0;i<s2.top.length;i++){
    var kp = s2.top[i].key.split('|');
    lines.push((i+1) + '. [' + kp[0] + '] ×' + s2.top[i].n + ' ' + kp.slice(1).join('|'));
  }
  if(!s2.top.length) lines.push('（暂无记录）');
  lines.push('---- 最近明细（最多 30 条）----');
  var list = issueList();
  for(var j=0;j<list.length && j<30;j++){
    var it = list[j];
    lines.push(new Date(it.ts).toLocaleString('zh-CN', {hour12:false}) + ' [' + it.kind + ']' +
      (it.code ? '(' + it.code + ')' : '') + ' ×' + (it.n||1) + ' ' + it.msg +
      (it.url ? ' @ ' + it.url : ''));
  }
  lines.push('说明：数据仅存本机，不含账号与片源内容。');
  return lines.join('\n');
}
/* 1.7.199 一键求助：把诊断报告压成一段能直接发微信的短话（约 10 行）。
   客户不用描述现象；开发端看这段就知道版本、设备、中枢通不通、最近错在哪。 */
function khHelpBrief(){
  var L = [], st = null, m = null, s2 = null;
  try{ st = srcHealthStat(); }catch(e){}
  try{ m = srcMeta(); }catch(e){}
  try{ s2 = issueStats(); }catch(e){}
  L.push('【鸿汇影求助】' + new Date().toLocaleString('zh-CN', {hour12:false}));
  /* 设备串里带完整 UA，发微信太长也没用：去掉 UA 段，只留机型/系统档/版本 */
  var _dev = String(issueDevice() || '').split(' / ').filter(function (x) {
    return x && x.indexOf('Mozilla') !== 0;
  }).join(' / ').slice(0, 90);
  L.push('版本 v' + ((window.KH_DEVICE && window.KH_DEVICE.appVersion) || '?') +
    (m ? ' · 源清单 v' + (m.v || 0) : '') + ' · 设备 ' + _dev);
  if(window.KH_ENV_INFO){
    var _e = window.KH_ENV_INFO;
    L.push('系统 ' + (_e.platform || '?') + ' ' + (_e.sysVersion || '?') +
      ' · 数据目录 ' + (_e.writeOk === true ? '可写' : (_e.writeOk === false ? '不可写' : '未知')) +
      (_e.diskFreeBytes == null ? '' : ' · 磁盘剩 ' + Math.round(_e.diskFreeBytes / 1048576) + 'MB'));
  }
  var _hub = '';
  try{ _hub = (typeof khVodHubBase === 'function' && khVodHubBase()) || ''; }catch(e2){}
  L.push('片库 ' + allMovies().length + ' 部 · 线路可用 ' + (st ? st.good : '?') + ' / 降权 ' + (st ? st.bad : '?') +
    ' · 频道 ' + LIVE_CHANNELS.length + ' · 中枢 ' + (_hub ? ('已连 ' + _hub) : '未连上'));
  L.push('启动耗时 ' + (Number(getStore('kh_boot_ms', 0)) || 0) + ' ms · 问题累计 ' + issueTotalCount() + ' 次');
  var top = (s2 && s2.top) || [];
  if(top.length){
    L.push('---- 最近高频 ----');
    for(var i=0;i<top.length && i<3;i++){
      var kp = String(top[i].key).split('|');
      L.push('· [' + kp[0] + '] ×' + top[i].n + ' ' + kp.slice(1).join('|').slice(0, 70));
    }
  }
  var _il = [];
  try{ _il = issueList(); }catch(e3){}
  if(_il.length){
    var _it = _il[0];
    L.push('---- 最近一条 ----');
    L.push(new Date(_it.ts).toLocaleString('zh-CN', {hour12:false}) + ' [' + _it.kind + ']' +
      (_it.code ? '(' + _it.code + ')' : '') + ' ' + String(_it.msg || '').slice(0, 90));
  }
  L.push('（更完整的现场可在本页「导出 JSON」后一起发）');
  return L.join('\n');
}
function copyIssueText(txt, label){
  var ok = false;
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(txt); ok = true; }
  }catch(e){}
  if(!ok){
    try{
      var ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    }catch(e2){}
  }
  toast(ok ? (label || '报告') + '已复制，可粘贴反馈' : '复制失败，请长按下方文本框手动复制');
  return ok;
}
/* 诊断报告导出文件（#96）：Blob 下载 .txt / .json；环境不支持下载时回退复制文本 */
function downloadTextFile(name, text, mime){
  /* 第十一轮：设备端（HAP/ArkWeb）没有下载目录，Blob + <a download> 静默无效，
     以前只能退回「复制到剪贴板」。接上原生文件桥后优先选路径落盘。 */
  if(window.khFile && typeof window.khFile.saveText === 'function'){
    try{
      window.khFile.saveText(name, text).then(function(r){
        if(r && r.ok){ toast('已保存：' + (r.path || name)); return; }
        if(r && r.reason === '已取消') return;
        toast('保存失败：' + ((r && r.reason) || '未知原因'));
      });
      return true;
    }catch(e){}
  }
  try{
    var blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function(){ try{ URL.revokeObjectURL(url); a.remove(); }catch(e){} }, 300);
    return true;
  }catch(e){ return false; }
}
function issueFileName(ext){
  var d = new Date(), pad = function(n){ return String(n).padStart(2, '0'); };
  return 'honghub-diagnostic-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
    '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.' + ext;
}

/* ---------------- 远程收集 · 问题自动上报（1.7.0） ----------------
   默认端点由发版流水线写入 ISSUE_REMOTE_DEFAULT；用户可在问题中心改成自己的接口。
   只上报脱敏摘要 + 匿名设备 ID，本地完整记录始终保留，可随时暂停。 */
var ISSUE_REMOTE_KEY = 'kh_issue_remote_v1';
/* 1.7.212：随包出厂上报端点。
   1.7.211 之前客户版的默认值是空串（只有开发端走同源 /api/report），界面上只有一行
   灰字示例，客户装完永远是「尚未上报 · 今日 0/N」——用户实测的「上报也上报不了」就是这个，
   不是网络问题。出厂默认指向开发端公网（Tailscale funnel 的中枢 /api/report）；开发机关机时
   上报会失败并留一条失败记录，不影响采集与播放；用户可在问题中心改成自己的接口，留空即停。
   商店变体（KH_STORE）仍然只认手填，不接受任何预置端点。 */
var ISSUE_REMOTE_FALLBACK = 'https://desktop-cc04793.tailfd4f80.ts.net/api/report';
var ISSUE_REMOTE_DEFAULT = '/api/report';
window.KH_DESKTOP = true;
var ISSUE_REMOTE_LAST_TRY = 0;
/* 1.7.160：上报地址可用性判断。trycloudflare 是临时隧道，cloudflared 一重启就换域名，
   写进客户端等于永久失效。
   1.7.163：这条判断原来只对桌面端生效，开鸿设备上一条早先落库的 trycloudflare 地址
   会永久盖住新的默认地址（真机实测：HTTP 405 失败 21 次、累计上报 0 条，客户的反馈
   一条都收不到）。现在不分平台一律视为不可用，自动回落到当前中枢地址。 */
function issueUrlUsable(u){
  if(typeof u !== 'string' || !/^https?:\/\//i.test(u)) return false;
  if(/trycloudflare\.com/i.test(u)) return false;
  return true;
}
/* 中枢开了局域网口令后，上报同样要带口令头（以前只带 Content-Type，一开口令必 401）。
   口令统一读 kh_access_token，与 kh-core 的 khFetch 同源；本机回环模式为空，不影响使用。 */
function issueAccessToken(){
  /* 老引导页把口令 JSON.stringify 过，localStorage 里是带引号的字符串；
     不清洗会发出 "Q7YY-…"，中枢一律 401（2026-12-19 真机更新下载踩到）。 */
  function clean(v){
    var s = String(v || '').trim();
    while (s.length > 1 && ((s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') || (s.charAt(0) === "'" && s.charAt(s.length - 1) === "'"))) {
      s = s.slice(1, -1).trim();
    }
    return s;
  }
  try{ return clean(localStorage.getItem('kh_access_token')) || clean(window.KH_TOKEN_DEFAULT) || ''; }catch(e){ return clean(window.KH_TOKEN_DEFAULT) || ''; }
}
/* 1.7.161：默认上报地址解析。桌面客户版的页面本身就由本机内嵌中枢提供（同源），
   ISSUE_REMOTE_DEFAULT 写的是相对路径 /api/report，之前这里只认绝对 http(s) 地址，
   相对路径被当成「没有地址」→ 客户纯净版拿到空 url，「立即上报」提示「请先填写远程收集地址」，
   后台循环报 Failed to fetch。这里把相对默认地址补成同源绝对地址；非桌面端（开鸿 / 浏览器）维持原口径。 */
/* 1.7.163：HAP 端上报地址必须以「设备上真正能连到的中枢」为准。
   打包时注入的默认地址是构建机的 loopback（http://127.0.0.1:8787）——那在设备上指向设备自己，
   真机实测表现是 Failed to connect（24 次）、累计上报 0 条。设备上的中枢地址存在 khHub 里，
   这里优先用它；khHub 是 trycloudflare 临时隧道或 loopback 时视为无效。 */
function issueHubBase(){
  /* 中枢地址四个来源都认（与 kh-core 的 khHubBase 同口径）：
     运行时 KH_HUB（局域网发现/运维条写入）→ kh_hub_url（设置页）→ 存储层 khHub。
     只认 localStorage.khHub 的话，客户版首次装完走向导发现中枢，上报地址会解析成空。 */
  var cands = [];
  try{ if(window.KH_HUB) cands.push(String(window.KH_HUB)); }catch(e){}
  try{ if(typeof getStore === 'function') cands.push(String(getStore('kh_hub_url', '') || '')); }catch(e){}
  try{ cands.push(String(localStorage.getItem('kh_hub_url') || '')); }catch(e){}
  try{ cands.push(String(localStorage.getItem('khHub') || '')); }catch(e){}
  for(var i = 0; i < cands.length; i++){
    var h = String(cands[i] || '').trim().replace(/\/+$/, '');
    if(!/^https?:\/\//i.test(h)) continue;
    if(/trycloudflare\.com/i.test(h)) continue;
    if(/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(h)) continue;
    return h;
  }
  return '';
}
function issueDefaultUrl(){
  var fb = (typeof ISSUE_REMOTE_FALLBACK === 'string') ? ISSUE_REMOTE_FALLBACK : '';
  /* 商店变体：只认用户手填，任何预置端点都不给（上架审核口径） */
  if(window.KH_STORE) return '';
  if(window.KH_HARMONY){
    var hb = issueHubBase();
    if(hb) return hb + '/api/report';
    /* 开鸿同机跑不了中枢，出厂公网端点就是唯一能连通的那个（1.7.212） */
    return fb;
  }
  var d = (typeof ISSUE_REMOTE_DEFAULT === 'string') ? ISSUE_REMOTE_DEFAULT : '';
  if(/^https?:\/\//i.test(d)) return d;
  if(d.charAt(0) === '/'){
    if(window.KH_DESKTOP){
      try{ if(/^https?:$/i.test(location.protocol)) return String(location.origin).replace(/\/+$/, '') + d; }catch(e){}
    }
    return window.KH_UI_CLEAN ? fb : d;
  }
  /* d 为空：没中枢也没注入端点。客户版回落到出厂公网端点，开发端保持空（自己填） */
  return window.KH_UI_CLEAN ? fb : '';
}
function issueRemoteCfg(){
  var c = getStore(ISSUE_REMOTE_KEY, null);
  if(!c || typeof c !== 'object') c = {};
  return {
    /* 1.7.107：默认开启（含客户纯净版），用户点关闭后记 enabled=false 才停发。
       1.7.108 商店变体（KH_STORE）：默认关闭，用户主动点开（enabled===true）才发——
       上架审核口径，隐私政策同步声明。只外发脱敏摘要，不含账号、片源与完整 URL。 */
    enabled: window.KH_STORE ? (c.enabled === true && !window.KH_LIMITED) : (c.enabled !== false),
    /* url：用户手填的优先；否则用清单下发的（1.7.106：客户版也收）。开发端没人下发时回落同源
       /api/report；客户版不回落——空着比指向本机自己更清楚，点了开关会提示「请先填写远程收集地址」，
       不会白攒一堆「上次失败」。商店变体只认用户手填，不接受任何预置/下发地址。 */
    /* KH_REPORT_HUB：仅自测/开发构建由打包链注入的局域网中枢端点（如 http://192.168.1.100:8787/api/report），
       对外客户/私发/商店包不注入该旗标，回落下面的默认口径；商店变体一律只认手填、不接受预置端点。 */
    url: (issueUrlUsable(c.url)) ? c.url
       : (window.KH_STORE ? ''
          : (typeof window.KH_REPORT_HUB === 'string' && /^https?:\/\//i.test(window.KH_REPORT_HUB)) ? window.KH_REPORT_HUB
          : issueDefaultUrl()),
    lastAt: c.lastAt || 0, sent: c.sent || 0, fails: c.fails || 0,
    err: typeof c.err === 'string' ? c.err : ''
  };
}
function issueDeviceId(){
  var v = getStore('kh_issue_devid', '');
  if(!v || typeof v !== 'string'){
    v = 'kh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    setStore('kh_issue_devid', v);
  }
  /* 同步给主进程：崩溃上报复用同一 ID，才能把崩溃与页面错误串成一台设备 */
  if(!issueDeviceId._sent && window.khDeviceIdBridge && typeof window.khDeviceIdBridge.set === 'function'){
    try{ window.khDeviceIdBridge.set(v); issueDeviceId._sent = true; }catch(e){}
  }
  return v;
}
/* 消息里的完整 URL 只保留域名，避免把片源直链 / 带 token 的地址发到远端 */
function issueSanitize(t){
  return String(t || '').replace(/https?:\/\/[^\s'"<>]+/gi, function(m){
    try{ return new URL(m).hostname; }catch(e){ return '[url]'; }
  }).replace(/(\+?86)?1[3-9]\d{9}/g, '[phone]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[mail]')
    .slice(0, 240);
}
function issueRemoteIncrement(){
  var c = issueRemoteCfg(), list = issueList(), out = [];
  for(var i=0;i<list.length && i<80;i++){
    var it = list[i];
    if((it.ts || 0) < c.lastAt) continue;
    out.push({kind:it.kind, sev:it.sev, code:it.code || '', msg:issueSanitize(it.msg),
              n:it.n || 1, ts:it.ts, firstTs:it.firstTs || it.ts, lastTs:it.lastTs || it.ts,
              view:it.view || '', host:it.url ? hostOf(it.url) : '',
              ver:it.ver || issueVer(), plat:it.plat || issuePlat(),
              lv:it.lv || 0, live:!!it.live, buf:it.buf || 0});
  }
  return out;
}
function issueRemoteDone(at, n, via){
  var c = issueRemoteCfg();
  c.lastAt = at; c.sent = (c.sent || 0) + n; c.fails = 0; c.err = '';
  setStore(ISSUE_REMOTE_KEY, c);
  var d = issueDaily(); d.n = (d.n || 0) + n; setStore('kh_issue_daily_v1', d);
  setStore('kh_issue_pending_v1', null);
  window.KH_REMOTE_STATE = {ok:true, at:at, n:n, via:via || 'web'};
  if(typeof state !== 'undefined' && state && state.view === 'issues' && typeof render === 'function') render();
}
function issueRemoteFail(msg){
  var c = issueRemoteCfg();
  c.fails = (c.fails || 0) + 1; c.err = String(msg).slice(0, 120);
  setStore(ISSUE_REMOTE_KEY, c);
  /* 离线补发：记下待发水位，下次启动或恢复后重试 */
  setStore('kh_issue_pending_v1', {since: c.lastAt || 0, at: Date.now(), fails: c.fails});
  if(typeof state !== 'undefined' && state && state.view === 'issues' && typeof render === 'function') render();
}
window.__khRemoteState = function(txt){
  try{
    var r = (typeof txt === 'string') ? JSON.parse(txt) : txt;
    if(r && r.ok) issueRemoteDone(r.at || Date.now(),
      Number(window.KH_REMOTE_PENDING_N || r.n || 0), 'native');
    else issueRemoteFail((r && r.error) || '原生上报失败');
  }catch(e){ issueRemoteFail('上报状态解析失败'); }
};
function issueRemoteSend(manual){
  var c = issueRemoteCfg();
  if(!c.enabled){ if(manual) toast('远程收集已暂停'); return; }
  if(!c.url){ if(manual) toast('请先填写远程收集地址'); return; }
  var inc = issueRemoteIncrement();
  if(!inc.length && !manual) return;
  /* 每日上限只约束自动上报；手动立即上报始终放行 */
  if(!manual && inc.length){
    var dl = issueDaily();
    if((dl.n || 0) >= ISSUE_DAILY_MAX) return;
    if((dl.n || 0) + inc.length > ISSUE_DAILY_MAX) inc = inc.slice(0, ISSUE_DAILY_MAX - (dl.n || 0));
  }
  var st = srcHealthStat(), m = srcMeta(), at = Date.now();
  /* 1.7.163：把「编解码能力 + 硬件画像 + 是否安全模式」一并带上，
     这样面板侧不用再让客户手动截图问「你这台是什么机器」。字段都做长度收敛。 */
  var _hw = (function(){
    try{
      var d = window.KH_DEVICE || {};
      /* 1.7.164：HAP 侧优先用原生注入的真值（__KH_OS.cores/memGB/brand/model），
         navigator.deviceMemory 按规范封顶 8GB，会把 16GB 机器报成 8GB。 */
      var o = (window.__KH_OS && typeof window.__KH_OS === 'object') ? window.__KH_OS : {};
      var nc = Number(o.cores) || 0, nm = Number(o.memGB) || 0;
      return {
        cores: nc || navigator.hardwareConcurrency || 0,
        memGB: nm || (navigator.deviceMemory || 0) || 0,
        dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
        screen: (screen.width || 0) + 'x' + (screen.height || 0),
        platform: String(navigator.platform || '').slice(0, 32),
        arch: String(d.arch || d.cpuArch || o.abi || '').slice(0, 16),
        os: String(d.osName || d.os || o.distributionOSName || '').slice(0, 32),
        brand: String(o.brand || d.brand || d.manufacturer || '').slice(0, 32),
        model: String(o.model || d.model || '').slice(0, 48),
        /* 内部代号另存一份：型号名可能被厂商改成大白话，对账时还要能落到 productModel */
        modelRaw: String(o.productModel || '').slice(0, 48),
        /* 主板型号 + 序列号：客户报「我这台卡」时能精确落到是哪一台 */
        board: String(o.board || '').slice(0, 32),
        serial: String(o.serial || '').slice(0, 32),
        /* 1.7.206：显卡型号。以前完全不采，中枢分不出独显/核显，只能判「未知」走安全档——
           12 核 16GB 的开鸿机因此被压成 2 路并发。开鸿 ArkWeb 与 Electron 都能过 WebGL 取到真实 GPU 名，
           探一次就缓存，避免每轮上报都新建 context。取不到就留空，中枢仍按核数档位处理。 */
        gpu: (function(){
          try{
            if(typeof window.__KH_GPU_NAME === 'string') return window.__KH_GPU_NAME;
            var name = '';
            try{
              var cv = document.createElement('canvas');
              var gl = cv.getContext('webgl') || cv.getContext('experimental-webgl') || null;
              if(gl){
                try{
                  var ext = gl.getExtension('WEBGL_debug_renderer_info');
                  name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
                }catch(e0){}
                try{ var lc = gl.getExtension('WEBGL_lose_context'); if(lc) lc.loseContext(); }catch(e1){}
              }
            }catch(e2){}
            window.__KH_GPU_NAME = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 64);
            return window.__KH_GPU_NAME;
          }catch(e){ return ''; }
        })()
      };
    }catch(e){ return null; }
  })();
  var _codec = null;
  try{
    var _c = window.KH_CODEC_CAP
      || (typeof window.khCodecCap === 'function' ? (function(){ try { return window.khCodecCap(); } catch(e){ return null; } })() : null)
      || window.KH_CODEC || (window.KH_DEVICE && window.KH_DEVICE.codec) || null;
    if(_c && typeof _c === 'object'){
      _codec = {};
      for(var _k in _c){ if(Object.prototype.hasOwnProperty.call(_c,_k)) _codec[String(_k).slice(0,16)] = String(_c[_k]).slice(0,16); }
    }
  }catch(e){ _codec = null; }
  var body = JSON.stringify({
    schema:1, app:'HongHubMovie', deviceId:issueDeviceId(),
    version:(window.KH_DEVICE && window.KH_DEVICE.appVersion) || '?',
    device:issueDevice(), sentAt:at,
    edition:String(window.KH_EDITION || ''),
    customer:String(window.KH_EDITION_CUSTOMER || ''),
    safeMode:!!window.KH_SAFE_MODE,
    hw:_hw, codec:_codec,
    env:(function(){ try{ var e = window.KH_ENV_INFO || null; if(!e) return null;
      return { gpuCompat:!!e.gpuCompat, softGpu:!!e.softGpu, dataWritable:e.dataWritable !== false,
               port:e.port || 0, freeDiskMB:Number(e.diskFreeMB || 0) || 0 }; }catch(_e){ return null; } })(),
    summary:{total:issueTotalCount(), day:issueStats().day,
             channels:LIVE_CHANNELS.length, platforms:BUILTIN_SITES.length,
             manifest:m.v || 0, good:st.good, bad:st.bad},
    issues:inc
  });
  window.KH_REMOTE_PENDING_N = inc.length;
  if(manual) toast('正在上报 ' + inc.length + ' 条问题摘要…');
  /* 真机走原生 HTTP，避免 file:// 页面的 CORS / 混合内容限制；口令一并交给原生，否则中枢 401 */
  var _tk = issueAccessToken();
  if(window.KaihongBridge && typeof window.KaihongBridge.reportIssues === 'function'){
    try{ window.KaihongBridge.reportIssues(c.url, body, _tk); return; }
    catch(e){ issueRemoteFail('原生通道不可用，改用网页通道'); }
  }
  try{
    var ac = (typeof AbortController === 'function') ? new AbortController() : null;
    var tm = ac ? setTimeout(function(){ try{ ac.abort(); }catch(e){} }, 8000) : null;
    var hdr = {'Content-Type':'application/json'};
    if(_tk) hdr['X-KH-Access-Token'] = _tk;
    fetch(c.url, {method:'POST', cache:'no-store', signal: ac ? ac.signal : undefined,
      headers:hdr, body:body})
      .then(function(r){
        if(tm) clearTimeout(tm);
        if(!r.ok) throw new Error('HTTP ' + r.status);
        issueRemoteDone(at, inc.length, 'web');
      })
      .catch(function(e){
        if(tm) clearTimeout(tm);
        issueRemoteFail(e && e.message ? e.message : '网络不可达');
      });
  }catch(e){ issueRemoteFail(e && e.message ? e.message : '请求发起失败'); }
}
function issueRemoteMaybe(){
  var c = issueRemoteCfg(), now = Date.now();
  if(!c.enabled || !c.url) return;
  /* 失败退避：30s → 2m → 10m → 1h 封顶，成功清零；服务端临时故障不再持续打 */
  var wait = [30000, 120000, 600000, 3600000][Math.min(3, c.fails || 0)];
  if(now - ISSUE_REMOTE_LAST_TRY < wait) return;
  ISSUE_REMOTE_LAST_TRY = now;
  setTimeout(function(){ issueRemoteSend(false); }, 1500);
}

/* ---------------- 平台入口实时巡检 ---------------- */
/* no-cors 探测只能判断网络层可达（DNS / 连接 / 服务器响应），
   不能读取状态码（浏览器跨域限制）；结果仅作入口健康参考。 */
var PLAT_HEALTH = {};
var PLAT_PROBE_AT = 0;
/* 1.7.190f 平台入口失败计数（跨启动，成功一次清零）。
   单次 no-cors 探测失败多半是 DNS 抖动或首次 TLS 握手，直接报「不可达」会冤枉正常站点
   （实测猫眼被误报 3 次，而同一时刻从开发机 curl 是 200 / 0.54s）。 */
function khPlatFailStreak(name, bump){
  var book = {};
  try{ book = JSON.parse(localStorage.getItem('kh_plat_fail') || '{}') || {}; }catch(e){ book = {}; }
  if(bump === 'ok'){
    if(book[name]){ delete book[name]; try{ localStorage.setItem('kh_plat_fail', JSON.stringify(book)); }catch(e0){} }
    return 0;
  }
  if(bump === 'fail'){
    book[name] = (Number(book[name]) || 0) + 1;
    try{ localStorage.setItem('kh_plat_fail', JSON.stringify(book)); }catch(e1){}
    return book[name];
  }
  return Number(book[name]) || 0;
}
function probePlatforms(force){
  var now = Date.now();
  if(!force && now - PLAT_PROBE_AT < 300000) return;   // 结果缓存 5 分钟
  PLAT_PROBE_AT = now;
  /* 海外站(oversea)与只读项目页(project)本就预期受网络/地区限制，
     国内网络下 fetch 必然超时。对它们不做可达探测，也不发"不可达"告警，
     统一标记 limited（中性），避免把正常海外站误报成故障。 */
  var pending = 0;
  for(var i=0;i<BUILTIN_SITES.length;i++){
    var s0 = BUILTIN_SITES[i];
    if(!platDirect(s0)){ PLAT_HEALTH[s0.name] = 'limited'; continue; }
    pending++;
  }
  if(pending <= 0){ if(state.view === 'sites') render(); return; }
  function done(){ pending--; if(pending <= 0 && state.view === 'sites') render(); }
  for(var j=0;j<BUILTIN_SITES.length;j++){
    (function(s){
      if(!platDirect(s)) return;
      var key = s.name;
      PLAT_HEALTH[key] = 'ping';
      var ctl = ('AbortController' in window) ? new AbortController() : null;
      var timer = setTimeout(function(){ if(ctl) ctl.abort(); }, 9000);
      function platDown(){
        PLAT_HEALTH[key] = 'down'; khPlatHistAdd(key, false);
        /* 连续 2 轮都失败才记账；偶发一次只标红点，不进问题列表 */
        if(khPlatFailStreak(key, 'fail') >= 2) issuePush('平台', '入口探测不可达：' + key, {url:platOpenUrl(s)});
        done();
      }
      function platRetry(){
        var c2 = ('AbortController' in window) ? new AbortController() : null;
        var t2 = setTimeout(function(){ if(c2) c2.abort(); }, 6000);
        fetch(platOpenUrl(s), {mode:'no-cors', cache:'no-store', signal: c2 ? c2.signal : undefined})
          .then(function(){ clearTimeout(t2); khPlatFailStreak(key, 'ok'); PLAT_HEALTH[key] = 'ok'; khPlatHistAdd(key, true); done(); })
          .catch(function(){ clearTimeout(t2); platDown(); });
      }
      fetch(platOpenUrl(s), {mode:'no-cors', cache:'no-store', signal: ctl ? ctl.signal : undefined})
        .then(function(){ clearTimeout(timer); khPlatFailStreak(key, 'ok'); PLAT_HEALTH[key] = 'ok'; khPlatHistAdd(key, true); done(); })
        .catch(function(){ clearTimeout(timer); platRetry(); });
    })(BUILTIN_SITES[j]);
  }
}
function platHealthDot(name){
  var v = PLAT_HEALTH[name];
  if(v === 'ok') return '<span class="pdot ok" title="实时巡检：网络可达"></span>';
  if(v === 'down') return '<span class="pdot down" title="实时巡检：探测不可达，入口仍可尝试打开"></span>';
  if(v === 'ping') return '<span class="pdot ping" title="巡检中…"></span>';
  if(v === 'limited') return '<span class="pdot ping" title="海外站/只读页：受网络或地区限制，建议系统浏览器打开"></span>';
  return '';
}
function platHealthSummary(){
  var ok = 0, down = 0, limited = 0;
  for(var i=0;i<BUILTIN_SITES.length;i++){
    var v = PLAT_HEALTH[BUILTIN_SITES[i].name];
    if(v === 'ok') ok++; else if(v === 'down') down++; else if(v === 'limited') limited++;
  }
  if(!ok && !down && !limited) return '尚未巡检';
  return '实时巡检：' + ok + ' 可达' + (down ? ' / ' + down + ' 不可达' : '') +
    (limited ? ' / ' + limited + ' 海外站需浏览器' : '');
}

/* ---------------- 远程配置 · 实时同步 ---------------- */
/* 用户可配置自己的 JSON 数据源，应用拉取最新的网站 / 影视资源（直链片源）/
   直播频道清单并幂等合并进本地；开启自动同步后每 10 分钟刷新。
   接口需允许跨域（CORS）。应用不抓取、不缓存第三方版权内容。 */
function getRemoteCfg(){
  var v = getStore('kh_remote', null);
  if(!v || typeof v !== 'object') v = {};
  return {
    url: typeof v.url === 'string' ? v.url : '',
    auto: !!v.auto, last: v.last || 0, lastOk: v.lastOk || 0,
    added: v.added || 0, err: typeof v.err === 'string' ? v.err : ''
  };
}
function saveRemoteCfg(c){ setStore('kh_remote', c); }
function remoteStatusLine(c){
  if(c.err) return '<span class="syncstat err">最近同步失败：' + esc(String(c.err).slice(0, 60)) + '</span>';
  if(c.lastOk) return '<span class="syncstat ok">最近同步 ' + new Date(c.lastOk).toLocaleTimeString('zh-CN', {hour12:false}) + ' · 累计新增 ' + (c.added || 0) + ' 条</span>';
  return '<span class="syncstat">尚未同步</span>';
}
function remoteFetchAndApply(url, silent){
  var c = getRemoteCfg();
  c.url = url; c.err = '';
  var ctl = ('AbortController' in window) ? new AbortController() : null;
  var timer = setTimeout(function(){ if(ctl) ctl.abort(); }, 15000);
  fetch(url, {cache:'no-store', signal: ctl ? ctl.signal : undefined})
    .then(function(r){
      clearTimeout(timer);
      if(!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(data){ clearTimeout(timer); applyRemoteData(data, c, silent); })
    .catch(function(e){
      clearTimeout(timer);
      c.last = Date.now();
      c.err = '同步失败：' + (e && e.message ? e.message : '网络或 CORS 限制');
      saveRemoteCfg(c);
      if(!silent) toast(c.err);
      if(state.view === 'sites') render();
    });
}
function syncRemoteNow(){
  var input = document.getElementById('remoteUrl');
  var url = input ? input.value.trim() : getRemoteCfg().url;
  if(url && !/^https?:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
  if(!url){ toast('请先填写配置 JSON 的网址'); return; }
  if(input) input.value = url;
  toast('正在拉取远程配置…');
  remoteFetchAndApply(url, false);
}
/* ---------------- 中枢点播库 · 自动拉取（1.7.126） ----------------
   以前设备只能用「网站 → 远程配置」手填一个 JSON 地址，或到「资源」页粘贴备份，
   页面上摸不到入口就等于没有。这里直接找中枢要 /vod-config.json（公开、无需口令，
   CORS 对 HAP 的 origin 'null' 放行），拿到的 resources 段与 applyRemoteData 完全同构，
   合并逻辑一行不用改。拉不到就静默跳过，不影响本机已有片源。 */
/* ---------------- 状态栏片库计数（1.7.158） ----------------
   两个口径分开写清楚：「本机 X 部」是缓存里能点开的条数，「库总 Y 部」是中枢自报总数。
   以前只写本地条数，中枢 3154 / 本地 2786 时用户以为"资源没更新"。总数不明就只写本地。 */
function khLibCountText(){
  var local = 0;
  try{ local = (typeof allMovies === 'function') ? allMovies().length : 0; }catch(e){ local = 0; }
  var total = 0;
  try{ total = Number(window.__KH_LIB_TOTAL || 0); }catch(e){ total = 0; }
  if(!isFinite(local) || local < 0) local = 0;
  if(!isFinite(total) || total < local) total = 0;
  return total > local
    ? ('本机 ' + local + ' 部 · 库总 ' + total + ' 部')
    : (local + ' 部影视资源');
}
function khVodHubBase(){
  var b = '';
  try{ b = String(window.KH_HUB || ''); }catch(e){}
  if(!b){ try{ b = String(getStore('kh_hub_url', '') || ''); }catch(e){} }
  if(!b){ try{ b = String(localStorage.getItem('khHub') || ''); }catch(e){} }
  /* 1.7.137：三处都没填就回退同源。客户版自带中枢，自己就是源；
     以前这里返回空串，khVodPull 第一行就 return null，一次都不拉，
     新装机因此永远「资源 0 部」——而本机 /vod-config.json 明明有 176 条。 */
  if(!b){ try{ var o = String(location.origin || ''); if(/^https?:\/\//i.test(o)) b = o; }catch(e){} }
  return b.trim().replace(/^["'\s]+|["'\s]+$/g, '').replace(/\/+$/, '');
}
/* ---------------- 运行日志（1.7.145） ----------------
   设备端 app.log 之前只收 lifecycle 与 console.error，跑一小时才 1.8KB，客户出问题时拉回来等于空。
   这里统一一个入口：桌面走主进程 khDiag.log 写 userData/logs/app-*.log，
   HAP 走 __khLogToNative 写沙箱 diag/app.log，网页只落 console。
   只记「能定位问题」的几个点（启动 / 快照同步 / 点播入口 / 选集按需），不做逐帧噪音。 */
function khLog(level, tag, msg){
  var s = String(msg == null ? '' : msg).replace(/\s+/g, ' ').slice(0, 300);
  if(!s) return;
  var lv = String(level || 'INFO').toUpperCase();
  try{
    if(window.khDiag && typeof window.khDiag.log === 'function'){ window.khDiag.log(lv, '[' + String(tag || 'app') + '] ' + s); return; }
  }catch(e){}
  try{
    if(typeof window.__khLogToNative === 'function'){ window.__khLogToNative(lv, tag, s); return; }
  }catch(e){}
  try{ console.log('[' + lv + '] [' + String(tag || 'app') + '] ' + s); }catch(e){}
}

function khVodPull(silent){
  var base = khVodHubBase();
  if(!base) return Promise.resolve(null);
  var c = getRemoteCfg();
  var url = base + '/vod-config.json';
  var _t0 = Date.now();
  var selfOrigin = '';
  try{ var o0 = String(location.origin || ''); if(/^https?:\/\//i.test(o0)) selfOrigin = o0.replace(/\/+$/, ''); }catch(e){}
  /* 拉不到时再用同源兜一次：用户填过旧中枢地址（换了机器 / 旧云端 403）时，
     本机自带的库仍然能兜住，不至于整页 0 部。回退这次不改 c.url，避免把错地址写成"已生效"。 */
  function attempt(u, isFallback){
    return fetch(u, { cache: 'no-store' })
      .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function(d){
        if(!d || !Array.isArray(d.resources)) throw new Error('清单不含 resources');
        if(!d.resources.length) return d;
        if(!isFallback) c.url = u;
        /* 1.7.158：中枢「总片数」与「本机缓存的条数」常常不等（快照被上限截断、无源条目被过滤），
           以前只显示本地条数，看着像"资源没更新"。这里记住中枢总数，状态栏两个数都摆出来。 */
        try{
          var _total = Number(d.total || d.totalAll || 0);
          if(_total > 0) window.__KH_LIB_TOTAL = _total;
        }catch(e){}
        /* 1.7.192：中枢快照带上 channels 了（server /vod-config.json），这里必须原样透传，
           否则直播频道永远停在随包那 95 个。 */
        applyRemoteData({ resources: d.resources, channels: d.channels }, c, !!silent);
        khLog('INFO', 'sync', '快照 ' + d.resources.length + ' 条 · total=' + String(d.total || '?') + ' · v=' + String(d.v || d.snapshot || '?') +
          ' · ' + (Date.now() - _t0) + 'ms · ' + String(u).replace(/^https?:\/\//, ''));
        /* 拉完立刻把右上计数改对：否则新装机首启停在「0 影视资源」，要重启才看见 */
        try{
          if(typeof els !== 'undefined' && els && els.status){
            els.status.textContent = khLibCountText();
          }
        }catch(e){}
        return d;
      });
  }
  return attempt(url, false).catch(function(e){
    khLog('WARN', 'sync', '快照失败 ' + (e && e.message || e) + ' · ' + String(url).replace(/^https?:\/\//, ''));
    if(selfOrigin && selfOrigin !== base){
      return attempt(selfOrigin + '/vod-config.json', true).catch(function(){ return null; });
    }
    return null;
  });
}

/* 1.7.144：按需取分集。片库上千条后快照只带 epsN，点开某部时再向中枢要这一条的完整分集，
   拉到就挂到 m.eps 上（不回写本机缓存，避免缓存又被分集撑大）。 */
function khLoadItemEps(m, cb){
  var done = function(){ try{ if(cb) cb(); }catch(e){} };
  if(!m) return done();
  if(m.eps && m.eps.length > 1) return done();
  if(!(Number(m.epsN) > 1)) return done();
  var _t0 = Date.now();
  var KEEP = 2000;   /* 1.7.170：原来只留 300 集，长综艺/长篇剧（分集 500+）会被截断，选集翻不到头 */
  function absorb(list){
    var eps = [];
    for(var i=0;i<list.length && eps.length<KEEP;i++){
      var e = list[i], eus = [];
      var raw = Array.isArray(e && e.urls) ? e.urls : [];
      for(var j=0;j<raw.length && eus.length<3;j++){
        var u = normalizeResUrl(raw[j]);
        if(u && eus.indexOf(u) < 0) eus.push(u);
      }
      if(eus.length) eps.push({ name: String((e && e.name) || ('第' + (eps.length + 1) + '集')).slice(0, 20), no: Number(e && e.no) || 0, urls: eus });
    }
    /* 1.7.195：按集号排序（中枢已排过，这里再保险一次）。全部集号有效且不重复才动顺序，
       缺失/重复就保持服务端顺序，不做猜测。 */
    if(eps.length > 1){
      var _seen = {}, _okSort = true;
      for(var q=0;q<eps.length;q++){ if(!(eps[q].no > 0) || _seen[eps[q].no]){ _okSort = false; break; } _seen[eps[q].no] = 1; }
      if(_okSort) eps.sort(function(a,b){ return a.no - b.no; });
    }
    if(eps.length > 1){ m.eps = eps; m.epsN = eps.length; }
    khLog(eps.length > 1 ? 'INFO' : 'WARN', 'eps', String(m.title || m.id || '') + ' 分集 ' + eps.length +
      '/' + String(m.epsN || '?') + ' · ' + (Date.now() - _t0) + 'ms');
    done();
  }
  /* 1.7.170：包里自带的 seed/eps/<n>.json。开鸿端没有中枢、或中枢关机时，
     内置片库原来点开只能看第一集；现在直接读包内分集表，离线也有选集。
     1.7.200：分集表改成 200 部一块（b003.json），epsF 形如 "b003.json#123.json"，
     # 前是块文件、# 后是块内 key；老包（epsF 就是单个数组文件）仍然兼容。 */
  function fromSeed(){
    if(!m.epsF) return false;
    var spec = String(m.epsF), key = '';
    var hi = spec.indexOf('#');
    if(hi >= 0){ key = spec.slice(hi + 1); spec = spec.slice(0, hi); }
    if(!spec) return false;
    var u = '';
    try{ u = new URL('seed/eps/' + spec, location.href).href; }catch(e){ u = 'seed/eps/' + spec; }
    khSeedFetchText(u, { tries: 2, timeout: 12000 }, 'www/seed/eps/' + spec)
      .then(function(txt){
        var data = null;
        try{ data = JSON.parse(txt); }catch(e){ throw new Error('解析失败'); }
        var list = key ? (data && data[key]) : data;
        if(!Array.isArray(list) || list.length < 2) return done();
        absorb(list);
      })
      .catch(function(e){ khLog('WARN', 'eps', String(m.title || '') + ' 包内分集读取失败 ' + (e && e.message || e)); done(); });
    return true;
  }
  var base = khVodHubBase();
  if(!base){ if(fromSeed()) return; return done(); }
  var url = base + '/vod-item.json?id=' + encodeURIComponent(String(m.id || m.title || ''));
  fetch(url, { cache: 'no-store' })
    .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(d){
      if(!d || !Array.isArray(d.eps) || d.eps.length < 2){
        if(fromSeed()) return;
        return done();
      }
      absorb(d.eps);
    })
    .catch(function(e){
      khLog('WARN', 'eps', String(m.title || m.id || '') + ' 分集拉取失败 ' + (e && e.message || e));
      if(!fromSeed()) done();
    });
}

/* ---------------- 1.7.152 片库无上限 · 按需分页/搜索 ----------------
   片库不再整套塞进 localStorage：分类/搜索/「加载更多」都直接向中枢要一页（/vod-page.json），
   库多大都能一页页翻到头，设备端只留当前页；拉不到（离线）时页面自动退回本机缓存的老逻辑。 */
var KH_LIB_LIMIT = 120;
var KH_LIB = { key: '', loading: false, loaded: false, err: '', items: [], total: 0, next: 0, opt: null, local: false, retryAt: 0, tagCounts: [], catCounts: {}, totalAll: 0 };
/* 1.7.195 筛选项字典（中枢 /api/vod/filters 下发）：分类条数、年份桶条数、排序项。
   以前年份 chips 硬编码在客户端，库内年份分布一变就出现「点进去 0 部」，
   字典跟数据走才不会错。拉取失败时前端自动退回原来的三档硬编码。 */
var KH_VOD_FILTERS = { at: 0, data: null };
function khVodFiltersFetch(){
  if(Date.now() - (KH_VOD_FILTERS.at || 0) < 300000) return;
  var base = khVodHubBase();
  if(!base) return;
  KH_VOD_FILTERS.at = Date.now();
  fetch(base + '/api/vod/filters', { cache: 'no-store' })
    .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function(d){
      if(d && d.ok){ KH_VOD_FILTERS.data = d; try{ if(typeof render === 'function') render(); }catch(e){} }
    })
    .catch(function(e){
      KH_VOD_FILTERS.at = 0;   /* 失败不占节流位，下次进分类页再试 */
      try{ khLog('WARN', 'filters', '筛选项字典拉取失败 ' + ((e && e.message) || e)); }catch(e2){}
    });
}
var KH_SRCH = { key: '', loading: false, loaded: false, err: '', items: [], total: 0, next: 0, local: false, retryAt: 0 };
var KH_LIB_BYID = {};   /* 当页条目登记表：findMovie 找不到本地缓存时来这里找，播放/选集才拿得到 */
function khLibAvailable(){ try{ return !!khVodHubBase() || khSeedCapable(); }catch(e){ return false; } }
/* 1.7.161 内置片库：HAP 里带 www/seed/vod.jsonl（出厂种子库），
   中枢连不上时照样能翻分类、能搜、能播；能连中枢就优先用中枢（更全、更新）。
   桌面端自带中枢，本段永远走不到，留着只为双端代码一致。 */
var KH_SEED = { loading: false, loaded: false, items: null, err: '', _p: null, syncing: false,
  /* 1.7.201：分块读取的现场数据，诊断页与上报都读它 */
  chunks: 0, okChunks: 0, failChunks: 0, firstOkMs: 0, retryAt: 0, src: '',
  /* 1.7.212：腿②（原生 readRaw）成功次数，用来分辨「fetch 挂了但原生兜住了」和「两条腿都断」 */
  nativeHits: 0 };
/* 1.7.161 在线自更新：包内 seed 是出货快照，新片进不来。
   这里把中枢最新的 /vod-seed.jsonl（同格式裁剪）拉到 localStorage 覆盖，
   以后翻库/搜索优先用这份更新的；6 小时同步一次，拉不到就继续用旧的，不影响使用。 */
var KH_SEED_CACHE_KEY = 'kh_seed_remote_v1';
var KH_SEED_SYNC_AT_KEY = 'kh_seed_sync_at';
/* 1.7.203：在线片库缓存的格式版本。
   客户从老版本覆盖安装上来时，沙箱里的 localStorage 会原样留着老包写的那份缓存，
   而这份缓存优先级高于包内 seed —— 结果是装着新包、片库却还是老内容（甚至空）。
   写缓存时带上这个版本号，版本对不上或压根没有这个字段（老包写的）就整份作废，
   强制回落到包内分块 seed。以后 seed 结构再变，把它 +1 即可。 */
var KH_SEED_CACHE_VER = 2;
var KH_SEED_TTL = 6 * 3600 * 1000;
function khSeedCapable(){
  try{ return /ArkWeb|OpenHarmony|Kaihong/i.test(navigator.userAgent || ''); }catch(e){ return false; }
}
function khSeedUrl(){
  try{ return new URL('seed/vod.jsonl', location.href).href; }catch(e){ return 'seed/vod.jsonl'; }
}
/* 1.7.201：片库分块。索引只有 1KB 左右，读完就知道有几块，再按块并发取。
   为什么要改：真机实测 8.59MB 的单体 vod.jsonl 读不回来（同目录 1.2MB 的 eps 块都正常），
   首屏直接「共 0 部」；而旧代码一旦失败就把 loaded 钉成 true，整个会话不再重试。 */
function khSeedIndexUrl(){
  try{ return new URL('seed/vod-index.json', location.href).href; }catch(e){ return 'seed/vod-index.json'; }
}
function khSeedChunkUrl(n){
  try{ return new URL('seed/vod/' + n, location.href).href; }catch(e){ return 'seed/vod/' + n; }
}
/* 1.7.212：包内文件的两条读取腿。
   腿① fetch：桌面端与部分开鸿版本可用；
   腿② 原生 KHHap.readRaw：走资源管理器读 rawfile，绕开 ArkWeb 对 resource:// 的
        fetch 限制。1.7.211 在联想开鸿上腿①整体失败（诊断里是 E-SEED Failed to fetch、
        片库 0 部，而打包与门禁都是好的），腿②是兜住这种情况的那条路。
   rel 是 rawfile 根相对路径，如 'www/seed/vod/b000.jsonl'。 */
function khNativeReadRaw(rel){
  try{
    if(window.KHHap && typeof window.KHHap.readRaw === 'function'){
      var t = window.KHHap.readRaw(String(rel || ''));
      if(typeof t === 'string' && t){
        KH_SEED.nativeHits = (Number(KH_SEED.nativeHits) || 0) + 1;
        return t;
      }
    }
  }catch(e){}
  return '';
}
/* 等原生桥（KHHap.readRaw）就绪；没有就回 false，让上层如实报失败 */
function khWaitRawBridge(){
  if(window.KHHap && typeof window.KHHap.readRaw === 'function') return Promise.resolve(true);
  return new Promise(function(res){
    var t0 = Date.now();
    (function tick(){
      if(window.KHHap && typeof window.KHHap.readRaw === 'function') return res(true);
      if(Date.now() - t0 > 1500) return res(false);
      setTimeout(tick, 150);
    })();
  });
}
/* 带超时与重试的文本读取：rawfile 读取偶发慢，不能一次失败就整库放弃。
   rel 给了就先试 fetch，失败再走原生读——两条腿都断才算真失败。 */
function khSeedFetchText(u, opt, rel){
  opt = opt || {};
  var tries = Math.max(1, Number(opt.tries) || 1);
  var timeout = Math.max(1000, Number(opt.timeout) || 12000);
  function once(){
    return new Promise(function(resolve, reject){
      var done = false;
      var timer = setTimeout(function(){ if(!done){ done = true; reject(new Error('超时 ' + timeout + 'ms')); } }, timeout);
      fetch(u, { cache: 'force-cache' }).then(function(r){
        if(!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).then(function(t){
        if(done) return;
        done = true; clearTimeout(timer); resolve(t);
      }).catch(function(e){
        if(done) return;
        done = true; clearTimeout(timer); reject(e);
      });
    });
  }
  var p = once();
  for(var i = 1; i < tries; i++){ p = p.catch(function(){ return once(); }); }
  if(!rel) return p;
  return p.catch(function(e){
    /* 原生代理可能比页面脚本晚就绪（Web 组件先加载、代理后注册），
       给它最多 1.5 秒，别因时序差把整库判死 */
    return khWaitRawBridge().then(function(){
      var t = khNativeReadRaw(rel);
      if(t) return t;
      throw e;
    });
  });
}
/* 读分块片库：先索引 → 并发 3 块 → 部分失败不整体失败。
   索引本身读不到时退回单体 vod.jsonl（兼容 1.7.200 及更早的包）。 */
function khSeedReadChunks(){
  var _t0 = Date.now();
  return khSeedFetchText(khSeedIndexUrl(), { tries: 2, timeout: 8000 }, 'www/seed/vod-index.json').then(function(txt){
    var idx = null;
    try{ idx = JSON.parse(txt); }catch(e){ throw new Error('索引解析失败'); }
    var chunks = (idx && Array.isArray(idx.chunks)) ? idx.chunks : [];
    if(!chunks.length) throw new Error('索引里没有分块');
    KH_SEED.chunks = chunks.length; KH_SEED.src = 'chunk';
    var parts = new Array(chunks.length);
    return new Promise(function(resolve, reject){
      var next = 0, inflight = 0, finished = 0;
      function pump(){
        while(inflight < 3 && next < chunks.length){
          (function(i){
            inflight++;
            khSeedFetchText(khSeedChunkUrl(chunks[i].name), { tries: 3, timeout: 15000 },
              'www/seed/vod/' + chunks[i].name)
              .then(function(t){
                parts[i] = t; KH_SEED.okChunks++;
                if(!KH_SEED.firstOkMs) KH_SEED.firstOkMs = Date.now() - _t0;
              })
              .catch(function(){ KH_SEED.failChunks++; parts[i] = ''; })
              .then(function(){
                inflight--; finished++;
                if(finished >= chunks.length) finish(); else pump();
              });
          })(next++);
        }
      }
      function finish(){
        var joined = parts.join('\n');
        if(!joined.replace(/\s/g, '')){ reject(new Error('全部 ' + chunks.length + ' 块都读不到')); return; }
        if(KH_SEED.failChunks){
          khLog('WARN', 'seed', '内置片库 ' + KH_SEED.okChunks + '/' + KH_SEED.chunks + ' 块可用，' +
            KH_SEED.failChunks + ' 块读取失败');
        }
        resolve(joined);
      }
      if(!chunks.length){ reject(new Error('索引里没有分块')); return; }
      pump();
    });
  }).catch(function(e){
    khLog('WARN', 'seed', '分块索引不可用（' + ((e && e.message) || e) + '），回退单体 vod.jsonl');
    KH_SEED.src = 'single';
    return khSeedFetchText(khSeedUrl(), { tries: 2, timeout: 25000 }, 'www/seed/vod.jsonl');
  });
}
/* 内置库读不到要留痕：过去这类失败只在内存里躺一个 KH_SEED.err，一刷新就没了，
   客户侧表现为「共 0 部」但中枢收不到任何记录。 */
function khSeedReportFail(msg){
  try{
    issuePush('资源', '内置片库读取失败：' + String(msg || '未知').slice(0, 120) +
      '（' + (KH_SEED.src || '?') + ' ' + KH_SEED.okChunks + '/' + KH_SEED.chunks + ' 块）',
      { code: 'E-SEED' });
  }catch(e){}
}
function khSeedCached(){
  try{
    var raw = localStorage.getItem(KH_SEED_CACHE_KEY);
    if(!raw) return null;
    var o = JSON.parse(raw);
    if(!o || typeof o.text !== 'string' || o.text.length < 1000) return null;
    /* 1.7.203：格式版本对不上就当场作废（老包写的缓存没有 v 字段，命中这条）。
       不清掉的话它会被当成"比包内 seed 更新"，新包装完还是显示旧内容。 */
    if(Number(o.v) !== KH_SEED_CACHE_VER){
      khLog('INFO', 'seed', '在线片库缓存版本不符（' + o.v + '≠' + KH_SEED_CACHE_VER + '），作废并回退包内 seed');
      try{ localStorage.removeItem(KH_SEED_CACHE_KEY); }catch(e){}
      return null;
    }
    return o;
  }catch(e){ return null; }
}
/* 把一份 JSONL 解析成片库条目（包内 seed 与在线更新共用同一套） */
function khSeedParse(txt){
  var out = [], lines = String(txt).split('\n');
  for(var i=0;i<lines.length;i++){
    var ln = lines[i].trim();
    if(!ln) continue;
    var rec = null;
    try{ rec = JSON.parse(ln); }catch(e){ continue; }
    if(!rec || rec.enabled === false) continue;
    var u = (typeof rec.urls === 'string' && rec.urls) ? rec.urls
          : (Array.isArray(rec.urls) ? rec.urls[0] : (rec.url || ''));
    if(!u) continue;
    var it = {
      id: rec.id || '', title: rec.title,
      subtitle: rec.subtitle || '', category: rec.category || '',
      urls: [u], format: rec.format || '', cover: rec.cover || '',
      rating: rec.rating, year: khSeedYear(rec.subtitle),
      addedAt: Number(rec.addedAt) || 0
    };
    /* 1.7.170：带集数。epsN = 集数（列表直接显示），epsF = 分集文件名（点开按需取） */
    var en = Number(rec.epsN) || 0;
    if(en > 1) it.epsN = en;
    if(rec.epsF) it.epsF = String(rec.epsF);
    out.push(it);
  }
  return out;
}
function khSeedYear(sub){
  var m = /(19|20)\d{2}/.exec(String(sub || ''));
  return m ? m[0] : '';
}
function khSeedEnsure(force){
  if(force){
    KH_SEED.loaded = false; KH_SEED._p = null; KH_SEED.err = ''; KH_SEED.retryAt = 0;
    KH_SEED.chunks = 0; KH_SEED.okChunks = 0; KH_SEED.failChunks = 0; KH_SEED.firstOkMs = 0;
    /* 1.7.212：重试要把腿②的计数一起清，诊断里才看得出这次走的是哪条路 */
    KH_SEED.nativeHits = 0;
  }
  if(KH_SEED.loaded && KH_SEED.items && KH_SEED.items.length) return Promise.resolve(KH_SEED.items);
  if(KH_SEED._p) return KH_SEED._p;
  /* 失败后 15 秒内不再重打：片库页每个分类切换都会调到这里，
     不加限流会把 21 个块重复读几十遍。 */
  if(KH_SEED.retryAt && Date.now() < KH_SEED.retryAt) return Promise.resolve(KH_SEED.items || []);
  KH_SEED.loading = true;
  var _t0 = Date.now();
  var cached = khSeedCached();
  var srcP = cached ? Promise.resolve(cached.text) : khSeedReadChunks();
  KH_SEED._p = srcP.then(function(txt){
    var out = khSeedParse(txt);
    /* 在线更新的缓存也可能坏（条数够但字段全废），解析出 0 条就别认它 */
    if(cached && !out.length){
      khLog('WARN', 'seed', '在线更新的片库解析出 0 条，丢弃缓存回退包内 seed');
      try{ localStorage.removeItem(KH_SEED_CACHE_KEY); }catch(e){}
      KH_SEED._p = null; KH_SEED.loading = false;
      return khSeedEnsure(true);
    }
    if(!out.length) throw new Error('解析后 0 条（' + KH_SEED.src + '）');
    KH_SEED.items = out; KH_SEED.loaded = true; KH_SEED.loading = false; KH_SEED.err = '';
    KH_SEED.retryAt = 0;
    khLog('INFO', 'seed', '内置片库就绪 ' + out.length + ' 条 · ' +
      (KH_SEED.src === 'chunk' ? (KH_SEED.okChunks + '/' + KH_SEED.chunks + ' 块') : '单体文件') +
      ' · 首块 ' + (KH_SEED.firstOkMs || (Date.now() - _t0)) + 'ms' +
      (cached ? '（在线更新）' : ''));
    return out;
  }).catch(function(e){
    KH_SEED.loading = false;
    /* 关键：失败不能写成 loaded=true，否则整个会话再也不重试，客户只能重装 */
    KH_SEED.loaded = false;
    KH_SEED.err = String((e && e.message) || e) +
      (KH_SEED.nativeHits ? '［原生读成功 ' + KH_SEED.nativeHits + ' 次］' : '［原生读未生效］');
    KH_SEED.retryAt = Date.now() + 15000;
    if(!KH_SEED.items || !KH_SEED.items.length) KH_SEED.items = [];
    khLog('WARN', 'seed', '内置片库读取失败 ' + KH_SEED.err);
    khSeedReportFail(KH_SEED.err);
    return KH_SEED.items;
  });
  return KH_SEED._p;
}
/* 从当前中枢（局域网或公网，自动探测到的那个）拉最新片库覆盖本地缓存。
   force=true 忽略 6 小时间隔。返回 Promise<boolean>：是否真的更新了。 */
function khSeedSync(force){
  if(KH_SEED.syncing) return Promise.resolve(false);
  var base = '';
  try{ base = khVodHubBase(); }catch(e){ base = ''; }
  if(!base) return Promise.resolve(false);
  var last = 0;
  try{ last = Number(localStorage.getItem(KH_SEED_SYNC_AT_KEY) || 0) || 0; }catch(e){}
  if(!force && Date.now() - last < KH_SEED_TTL) return Promise.resolve(false);
  KH_SEED.syncing = true;
  return fetch(base + '/vod-seed.jsonl', { cache: 'no-store' })
    .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
    .then(function(txt){
      if(!txt || txt.length < 1000) throw new Error('返回内容过短');
      var n = 0, ls = String(txt).split('\n');
      for(var i=0;i<ls.length;i++) if(ls[i].trim()) n++;
      if(n < 100) throw new Error('条数异常 ' + n);
      try{ localStorage.setItem(KH_SEED_CACHE_KEY, JSON.stringify({ v: KH_SEED_CACHE_VER, at: Date.now(), count: n, text: txt })); }
      catch(e){ throw new Error('本地存储写入失败（配额可能不足）'); }
      /* 内存里的旧解析作废，下次取片重新解析 */
      KH_SEED.loaded = false; KH_SEED._p = null; KH_SEED.items = null; KH_SEED.err = '';
      khLog('INFO', 'seed', '内置片库已更新 ' + n + ' 条');
      /* 当前正显示兜底列表就立刻重取：能连上中枢时这次会拿到实时分页数据 */
      try{
        if(KH_LIB.key && !KH_LIB.loading){ KH_LIB.retryAt = 0; khLibFetch(false, KH_LIB.key); }
      }catch(e){}
      return n;
    })
    .catch(function(e){
      khLog('WARN', 'seed', '片库在线更新失败 ' + (e && e.message || e));
      return 0;
    })
    .then(function(n){
      KH_SEED.syncing = false;
      try{ localStorage.setItem(KH_SEED_SYNC_AT_KEY, String(Date.now())); }catch(e){}
      return n > 0;
    });
}
/* 1.7.199 同步进度条：客户在首页能直接看见「库还在长」。
   以前采集在后台跑，客户只感觉「新片怎么还没来」，没有任何可见进度。
   数据来自中枢 /api/vod/collect/status（本轮采集）+ /api/vod/refill/status（下架补源剩余）；
   运行中 5 秒刷新、空闲 60 秒；纯开鸿离线（没中枢）直接不出条。 */
var KH_SYNC = { st: null, refill: 0, at: 0 };
var KH_SYNC_TIMER = 0;
function khSyncFmt(ms){
  var s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  var m = Math.floor(s / 60); s = s % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}
function khSyncPoll(force){
  try{
    if(!khLibAvailable()) return;
    if(KH_SYNC_TIMER && !force) return;
    var b = '';
    try{ b = khVodHubBase() || ''; }catch(e){ b = ''; }
    if(!b) return;
    var p1 = fetch(b + '/api/vod/collect/status', { cache:'no-store' }).then(function(r){ return r.json(); }).catch(function(){ return null; });
    var p2 = fetch(b + '/api/vod/refill/status', { cache:'no-store' }).then(function(r){ return r.json(); }).catch(function(){ return null; });
    Promise.all([p1, p2]).then(function(a){
      var st = a[0], rf = a[1], got = false;
      if(st && st.ok !== false){ KH_SYNC.st = st; got = true; }
      if(rf && rf.ok !== false) KH_SYNC.refill = Number(rf.remaining) || 0;
      KH_SYNC.at = Date.now();
      var running = !!(KH_SYNC.st && KH_SYNC.st.running);
      KH_SYNC_TIMER = setTimeout(function(){ KH_SYNC_TIMER = 0; khSyncPoll(true); }, running ? 5000 : 60000);
      if(got && typeof render === 'function' && typeof state !== 'undefined' && state && state.view === 'home'){ try{ render(); }catch(e){} }
    }).catch(function(){});
  }catch(e){}
}
function khSyncBarHtml(){
  var st = KH_SYNC.st;
  if(!st) return '';
  var running = !!st.running;
  var fresh = !!st.finishedAt && (Date.now() - Number(st.finishedAt) < 10 * 60 * 1000);
  if(!running && !fresh) return '';
  var txt;
  if(running){
    var total = Number(st.sitesTotal) || 0, done = Number(st.sitesDone) || 0;
    txt = '⟳ 正在补片库' + (st.stage ? (' · ' + esc(String(st.stage))) : '') +
      (total ? (' · 站点 ' + done + '/' + total) : '') +
      ' · 已入库 ' + (Number(st.added) || 0) + ' 部' +
      ' · 已跑 ' + khSyncFmt(st.elapsedMs);
    if(Number(st.probeTotal)) txt += ' · 探活 ' + (Number(st.probeDone) || 0) + '/' + (Number(st.probeTotal) || 0);
  } else {
    txt = '✔ 刚补完一轮 · 新增 ' + (Number(st.added) || 0) + ' 部' +
      (KH_SYNC.refill ? (' · 下架补源还剩 ' + KH_SYNC.refill + ' 条') : '');
  }
  return '<div class="section-head" style="margin:2px 0 6px"><h2 style="font-size:13px;color:#9AC1FF;font-weight:600">' +
    txt + '</h2><span>' + (running ? '每 5 秒刷新' : '已自动刷新片库') + '</span></div>';
}
function khSeedPage(opt){
  opt = opt || {};
  return khSeedEnsure().then(function(all){
    var cat = (opt.cat && opt.cat !== '全部') ? opt.cat : '';
    var year = (opt.year && opt.year !== '全部') ? String(opt.year) : '';
    var q = opt.q ? String(opt.q).toLowerCase() : '';
    var list = (all || []).filter(function(r){
      if(cat && r.category !== cat) return false;
      if(year && r.year !== year) return false;
      if(q && (String(r.title||'') + ' ' + String(r.subtitle||'')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    if(opt.sort === 'rating') list.sort(function(a,b){ return (Number(b.rating)||0) - (Number(a.rating)||0); });
    else if(opt.sort === 'new' || opt.sort === 'time') list.sort(function(a,b){ return (b.addedAt||0) - (a.addedAt||0); });
    var off = Math.max(0, Number(opt.offset) || 0);
    var lim = Math.max(1, Number(opt.limit) || KH_LIB_LIMIT);
    return { resources: list.slice(off, off + lim), total: list.length, local: true };
  });
}
function khHubResToItem(r, srcUrl){
  if(!r || typeof r.title !== 'string' || !r.title.trim()) return null;
  var urls = [];
  var raw = (r.urls && Array.isArray(r.urls)) ? r.urls : (r.url ? [r.url] : []);
  for(var m=0;m<raw.length && m<3;m++){
    var ru = normalizeResUrl(raw[m]);
    if(ru && urls.indexOf(ru) < 0) urls.push(ru);
  }
  if(!urls.length) return null;
  var eps = [];
  if(Array.isArray(r.eps)){
    for(var ei=0; ei<r.eps.length && eps.length<300; ei++){
      var ep = r.eps[ei];
      if(!ep || typeof ep !== 'object') continue;
      var eus = [];
      var eraw = Array.isArray(ep.urls) ? ep.urls : [];
      for(var ej=0; ej<eraw.length && eus.length<3; ej++){
        var eu = normalizeResUrl(eraw[ej]);
        if(eu && eus.indexOf(eu) < 0) eus.push(eu);
      }
      if(eus.length) eps.push({ name: String(ep.name || ('第' + (eps.length + 1) + '集')).slice(0, 20), urls: eus });
    }
  }
  var epsN = Number(r.epsN) || 0;
  var item = makeRes(r.title, (typeof r.subtitle === 'string' && r.subtitle) ? r.subtitle : '远程同步资源', r.category, urls, undefined, eps);
  if(typeof r.format === 'string' && r.format){ item.format = r.format.slice(0, 12); if(typeof r.formatLabel === 'string') item.formatLabel = r.formatLabel.slice(0, 16); }
  if(eps.length > 1) epsN = eps.length;
  if(epsN > 1) item.epsN = epsN;
  item.desc = epsN > 1
    ? ('中枢片库实时分发的片源，共 ' + epsN + ' 集' + (urls.length > 1 ? ' · 每集 ' + urls.length + ' 路' : '') + '；来源 ' + hostOf(srcUrl || ''))
    : ('中枢片库实时分发的片源，共 ' + urls.length + ' 路，可自动切换；来源 ' + hostOf(srcUrl || ''));
  item.origin = 'hub';
  /* 1.7.158：中枢片不是「用户自建直链」，别沿用 makeRes 的 own/tags/cast 默认值。
     数据里确实没有标签就留空数组，让分类页不渲染伪标签维度（此前恒为「自建」，点了也不过滤）。 */
  item.own = false;
  item.tags = (Array.isArray(r.tags) && r.tags.length)
    ? r.tags.slice(0, 4).map(function(t){ return String(t).slice(0, 12); })
    : [];
  item.cast = (typeof r.cast === 'string' && r.cast) ? r.cast.slice(0, 60) : '';
  if (typeof r.director === 'string' && r.director) item.director = r.director.slice(0, 60);
  if (typeof r.cover === 'string' && /^https?:\/\//i.test(r.cover)) item.cover = r.cover.slice(0, 400);
  var rr = Number(r.rating);
  if (isFinite(rr) && rr > 0) item.rating = Math.min(10, Math.round(rr * 10) / 10);
  return item;
}
function khVodPageFetch(opt){
  var base = khVodHubBase();
  opt = opt || {};
  if(!base) return khSeedPage(opt);   /* 1.7.161：没有中枢就用内置片库 */
  var qs = 'offset=' + Math.max(0, Number(opt.offset) || 0) + '&limit=' + (Number(opt.limit) || KH_LIB_LIMIT);
  if(opt.cat && opt.cat !== '全部') qs += '&cat=' + encodeURIComponent(opt.cat);
  if(opt.year && opt.year !== '全部') qs += '&year=' + encodeURIComponent(opt.year);
  /* 1.7.164：二级分类（站点原生分类名，如「动作片」）由中枢侧过滤，翻页也能跨全库 */
  if(opt.tag && opt.tag !== '全部') qs += '&tag=' + encodeURIComponent(opt.tag);
  if(opt.q) qs += '&q=' + encodeURIComponent(opt.q) + '&merge=1';
  if(opt.sort) qs += '&sort=' + encodeURIComponent(opt.sort);
  /* 1.7.165：搜索时同名跨站并成一张卡（线路并集），避免搜一部片出来十几条重复。
     只对搜索生效：首页/分类保持原条目，收藏与历史的 id 不受影响。 */
  if(opt.merge) qs += '&merge=1';
  return fetch(base + '/vod-page.json?' + qs, { cache: 'no-store' })
    .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .catch(function(){ return khSeedPage(opt); });   /* 中枢不通也退回内置片库 */
}
function khLibEnsure(key, opt){
  /* 1.7.165：带搜索词时默认开同名合并（只影响搜索列表，首页/分类不动）。 */
  if(opt && opt.q && !opt.merge) opt.merge = true;
  /* 1.7.161：同一个 key 正常不重拉（切分类才刷新）。但若当前列表是「内置片库兜底」
     （KH_LIB.local）——说明当时中枢不通——就限流重试：每 30 秒最多一次，通了立刻换回
     实时数据。以前中枢抖一下就永久显示旧片单，客户以为片库不更新。 */
  if(KH_LIB.key === key){
    if(!KH_LIB.local) return;
    var now = Date.now();
    if(KH_LIB.loading) return;
    if(now - (KH_LIB.retryAt || 0) < 30000) return;
    KH_LIB.retryAt = now;
    KH_LIB.loading = true;
    khLibFetch(false, key);
    return;
  }
  KH_LIB.key = key; KH_LIB.loading = true; KH_LIB.loaded = false; KH_LIB.err = '';
  KH_LIB.items = []; KH_LIB.total = 0; KH_LIB.next = 0; KH_LIB.opt = opt || {};
  KH_LIB.tagCounts = [];   /* 1.7.164：换大类/年份就清掉旧的二级分类清单，避免显示上一个分类的长尾 */
  KH_LIB.local = false; KH_LIB.retryAt = 0;
  khLibFetch(false, key);
}
function khLibFetch(append, keyAt){
  var opt = {}; for(var k in KH_LIB.opt) opt[k] = KH_LIB.opt[k];
  opt.offset = append ? (KH_LIB.next || KH_LIB.items.length) : 0;
  opt.limit = KH_LIB_LIMIT;
  var base = khVodHubBase();
  khVodPageFetch(opt).then(function(d){
    if(KH_LIB.key !== keyAt) return;
    var arr = Array.isArray(d && d.resources) ? d.resources : [];
    var items = [];
    for(var i=0;i<arr.length;i++){ var it = khHubResToItem(arr[i], base); if(it){ KH_LIB_BYID[it.id] = it; items.push(it); } }
    var src = append ? KH_LIB.items.concat(items) : items;
    var seen = {}, merged = [];
    for(var j=0;j<src.length;j++){ if(seen[src[j].id]) continue; seen[src[j].id] = 1; merged.push(src[j]); }
    KH_LIB.items = merged;
    KH_LIB.total = Number(d && d.total) || merged.length;
    /* 1.7.164：中枢给的全库二级分类统计（按当前大类/年份算），分类页据此出 chips，
       不再只能从已加载的那一页里凑标签。 */
    KH_LIB.tagCounts = Array.isArray(d && d.tagCounts) ? d.tagCounts : (KH_LIB.tagCounts || []);
    /* 1.7.195：分类条数直接显示在分类 chips 上（以前只有选中后才知道有多少部）。
       catCounts 是全库分布，与当前年份/搜索无关，正好当"这个分类有多少片"用。 */
    KH_LIB.catCounts = (d && d.catCounts && typeof d.catCounts === 'object') ? d.catCounts : (KH_LIB.catCounts || {});
    KH_LIB.totalAll = Number(d && d.totalAll) || KH_LIB.totalAll || 0;
    KH_LIB.next = opt.offset + arr.length;
    KH_LIB.loaded = true; KH_LIB.loading = false; KH_LIB.err = '';
    /* 1.7.161：记住这份数据是不是内置片库兜底。兜底就置 local，让 khLibEnsure 限流重试中枢，
       中枢恢复后自动切回实时片单，不会一直停在旧快照上。 */
    KH_LIB.local = !!(d && d.local);
    if(!KH_LIB.local) KH_LIB.retryAt = 0;
    /* 1.7.195：顺手拉一次筛选项字典（5 分钟节流），分类页的年份/排序就不会写死 */
    try{ khVodFiltersFetch(); }catch(eF){}
    try{ if(typeof render === 'function') render(); }catch(e){}
  }).catch(function(e){
    if(KH_LIB.key !== keyAt) return;
    KH_LIB.loading = false;
    if(!append) KH_LIB.err = String((e && e.message) || e);
    try{ if(typeof render === 'function') render(); }catch(e2){}
  });
}
function khLibMore(){
  if(!KH_LIB.opt || !KH_LIB.loaded || KH_LIB.loading) return false;
  if(KH_LIB.items.length >= KH_LIB.total) return false;
  KH_LIB.loading = true;
  var keyAt = KH_LIB.key;
  khLibFetch(true, keyAt);
  return true;
}
function khSearchEnsure(kw){
  var key = String(kw || '').trim();
  if(!key){ KH_SRCH.key = ''; KH_SRCH.loaded = false; KH_SRCH.items = []; KH_SRCH.total = 0; return; }
  /* 1.7.161：与片库同一套自愈——搜索结果是内置片库兜底时，限流重试中枢（30 秒一次）。 */
  if(KH_SRCH.key === key){
    if(!KH_SRCH.local) return;
    if(KH_SRCH.loading) return;
    var now = Date.now();
    if(now - (KH_SRCH.retryAt || 0) < 30000) return;
    KH_SRCH.retryAt = now;
    KH_SRCH.loading = true;
    khSearchFetch(false, key);
    return;
  }
  KH_SRCH.key = key; KH_SRCH.loading = true; KH_SRCH.loaded = false; KH_SRCH.err = '';
  KH_SRCH.items = []; KH_SRCH.total = 0; KH_SRCH.next = 0;
  KH_SRCH.local = false; KH_SRCH.retryAt = 0;
  khSearchFetch(false, key);
}
function khSearchFetch(append, keyAt){
  var offset = append ? (KH_SRCH.next || KH_SRCH.items.length) : 0;
  var base = khVodHubBase();
  khVodPageFetch({ offset: offset, limit: KH_LIB_LIMIT, q: keyAt }).then(function(d){
    if(KH_SRCH.key !== keyAt) return;
    var arr = Array.isArray(d && d.resources) ? d.resources : [];
    var items = [];
    for(var i=0;i<arr.length;i++){ var it = khHubResToItem(arr[i], base); if(it){ KH_LIB_BYID[it.id] = it; items.push(it); } }
    var src = append ? KH_SRCH.items.concat(items) : items;
    var seen = {}, merged = [];
    for(var j=0;j<src.length;j++){ if(seen[src[j].id]) continue; seen[src[j].id] = 1; merged.push(src[j]); }
    KH_SRCH.items = merged;
    KH_SRCH.total = Number(d && d.total) || merged.length;
    KH_SRCH.next = offset + arr.length;
    KH_SRCH.loaded = true; KH_SRCH.loading = false;
    KH_SRCH.local = !!(d && d.local);
    if(!KH_SRCH.local) KH_SRCH.retryAt = 0;
    try{ if(typeof render === 'function') render(); }catch(e){}
  }).catch(function(e){
    if(KH_SRCH.key !== keyAt) return;
    KH_SRCH.loading = false; KH_SRCH.err = String((e && e.message) || e);
    try{ if(typeof render === 'function') render(); }catch(e2){}
  });
}
function khSearchMore(){
  if(!KH_SRCH.key || !KH_SRCH.loaded || KH_SRCH.loading) return false;
  if(KH_SRCH.items.length >= KH_SRCH.total) return false;
  KH_SRCH.loading = true;
  var keyAt = KH_SRCH.key;
  khSearchFetch(true, keyAt);
  return true;
}

function applyRemoteData(data, c, silent){  if(!data || typeof data !== 'object'){ c.err = '配置格式错误：根节点应为 JSON 对象'; saveRemoteCfg(c); toast(c.err); return; }
  var added = 0;
  /* 1. 网站 */
  var sites = Array.isArray(data.sites) ? data.sites : [];
  var slist = getSites();
  for(var i=0;i<sites.length && slist.length < 50;i++){
    var s = sites[i];
    if(!s || typeof s.name !== 'string' || !s.name.trim()) continue;
    var u = normalizeSiteUrl(String(s.url || ''));
    if(!u) continue;
    var dup = false;
    for(var j=0;j<slist.length;j++) if(slist[j].url === u){ dup = true; break; }
    if(!dup) for(var b=0;b<BUILTIN_SITES.length;b++) if(BUILTIN_SITES[b].url === u){ dup = true; break; }
    if(dup) continue;
    slist.push({name:String(s.name).trim().slice(0,20), url:u, color:'#3B456B', tag:String(s.name).trim().slice(0,1)});
    added++;
  }
  setStore('kh_sites', slist.slice(0,50));
  /* 2. 影视资源（直链片源） */
  var res = Array.isArray(data.resources) ? data.resources : [];
  var rlist = getRes();
  var hubIds = {};      /* 1.7.130：本次远端下发的 id 白名单 */
  var hubItems = [];
  for(var k=0;k<res.length;k++){
    var r = res[k];
    if(hubItems.length >= RES_MAX) break;
    if(!r || typeof r.title !== 'string' || !r.title.trim()) continue;
    var urls = [];
    var raw = (r.urls && Array.isArray(r.urls)) ? r.urls : (r.url ? [r.url] : []);
    for(var m=0;m<raw.length && m<3;m++){
      var ru = normalizeResUrl(raw[m]);
      if(ru && urls.indexOf(ru) < 0) urls.push(ru);
    }
    if(!urls.length) continue;
    /* 1.7.126 分集：中枢下发的 eps（[{name,urls}]）原样落到资源上，播放页右栏据此出「选集」 */
    var eps = [];
    if(Array.isArray(r.eps)){
      for(var ei=0; ei<r.eps.length && eps.length<300; ei++){
        var ep = r.eps[ei];
        if(!ep || typeof ep !== 'object') continue;
        var eus = [];
        var eraw = Array.isArray(ep.urls) ? ep.urls : [];
        for(var ej=0; ej<eraw.length && eus.length<3; ej++){
          var eu = normalizeResUrl(eraw[ej]);
          if(eu && eus.indexOf(eu) < 0) eus.push(eu);
        }
        if(!eus.length) continue;
        eps.push({ name: String(ep.name || ('第' + (eps.length + 1) + '集')).slice(0, 20), urls: eus });
      }
    }
    /* 1.7.144：快照只带 epsN（集数），分集数组在点开时按需取 */
    var epsN = Number(r.epsN) || 0;
    var item = makeRes(r.title, (typeof r.subtitle === 'string' && r.subtitle) ? r.subtitle : '远程同步资源', r.category, urls, undefined, eps);
    if(typeof r.format === 'string' && r.format){ item.format = r.format.slice(0, 12); if(typeof r.formatLabel === 'string') item.formatLabel = r.formatLabel.slice(0, 16); }
    if(eps.length > 1) epsN = eps.length;
    if(epsN > 1) item.epsN = epsN;
    item.desc = epsN > 1
      ? ('远程配置实时同步的片源，共 ' + epsN + ' 集' + (urls.length > 1 ? ' · 每集 ' + urls.length + ' 路' : '') + '；来源 ' + hostOf(c.url))
      : ('远程配置实时同步的片源，共 ' + urls.length + ' 路，可自动切换；来源 ' + hostOf(c.url));
    item.origin = 'hub';
    /* 1.7.158：中枢下发的是采集片库，不是「用户自建直链」。别沿用 makeRes 的 own/tags/cast
       默认值——此前 3154 条全被标成「自建」，分类页标签筛选只剩一个值、点了也不过滤。 */
    item.own = false;
    item.tags = (Array.isArray(r.tags) && r.tags.length)
      ? r.tags.slice(0, 4).map(function(t){ return String(t).slice(0, 12); })
      : [];
    item.cast = (typeof r.cast === 'string' && r.cast) ? r.cast.slice(0, 60) : '';
  if (typeof r.director === 'string' && r.director) item.director = r.director.slice(0, 60);
    /* 1.7.198：入库时间（中枢 addedAt），首页「最新上线」按它排序；webplay 用于卡片标「首播解析」 */
    if (typeof r.addedAt === 'string' && r.addedAt) item.addedAt = r.addedAt.slice(0, 24);
    if (r.webplay === true) item.webplay = true;
    /* 1.7.141：中枢下发带封面/评分就直接用，卡片不再只能显示渐变占位 */
    if (typeof r.cover === 'string' && /^https?:\/\//i.test(r.cover)) item.cover = r.cover.slice(0, 400);
    var rr = Number(r.rating);
    if (isFinite(rr) && rr > 0) item.rating = Math.min(10, Math.round(rr * 10) / 10);
    hubIds[item.id] = 1;
    hubItems.push(item);
  }
  /* 以远端为准：以前同步进来、本次远端已不再下发的条目一并剔除（本机文件夹资源不受影响） */
  var pruned = 0;
  rlist = rlist.filter(function(x){
    var fromHub = (x.origin === 'hub') || (String(x.desc || '').indexOf('远程配置实时同步的片源') === 0);
    if(fromHub && !hubIds[x.id]){ pruned++; return false; }
    return true;
  });
  for(var h=0; h<hubItems.length && rlist.length < RES_MAX; h++){
    var hi = hubItems[h], at = -1;
    for(var q=0;q<rlist.length;q++) if(rlist[q].id === hi.id){ at = q; break; }
    if(at >= 0) rlist[at] = hi;   // 幂等：同片名+主源覆盖更新
    else { rlist.unshift(hi); added++; }
  }
  khSaveResList(rlist);
  if(pruned){
    c.lastPruned = pruned;
    if(!silent) toast('已按云端清单清理 ' + pruned + ' 条已下线条目');
  }
  /* 3. 直播频道 */
  var chs = Array.isArray(data.channels) ? data.channels : [];
  var clist = getLive();
  /* 1.7.192：远程直播清单上限与「自建 50 条」解耦。原来这里用 50，而设备端随包已带 95 个台，
     clist.length < 50 一上来就为假，中枢送来的 468 个台一条也进不来（首页永远 95 直播频道）。 */
  for(var n=0;n<chs.length && clist.length < 800;n++){
    var ch = chs[n];
    if(!ch || typeof ch.name !== 'string' || !ch.name.trim()) continue;
    var cu = normalizeStreamUrl(String(ch.url || ''));
    if(!cu) continue;
    var dupc = false;
    for(var w=0;w<clist.length;w++) if(clist[w].url === cu){ dupc = true; break; }
    if(dupc) continue;
    clist.unshift({name:String(ch.name).trim().slice(0,20), url:cu,
      group:(typeof ch.group === 'string' && ch.group.trim()) ? ch.group.trim().slice(0,12) : '远程同步'});
    added++;
  }
  setStore('kh_live', clist.slice(0, 800));
  c.last = Date.now(); c.lastOk = c.last; c.added = (c.added || 0) + added; c.err = '';
  saveRemoteCfg(c);
  if(!silent) toast('远程同步完成：本次新增 ' + added + ' 条（网站 / 资源 / 频道）');
  render();
}
/* 自动同步心跳：每分钟检查一次，距上次同步 ≥10 分钟且开关开启时静默拉取 */
setInterval(function(){
  var c = getRemoteCfg();
  if(!c.auto || !c.url) return;
  if(Date.now() - (c.last || 0) < 600000) return;
  remoteFetchAndApply(c.url, true);
}, 60000);

/* ---------------- 影视仓 · 多仓管理 ---------------- */
/* 说明：影视仓 = 你自己提供的一份 JSON 配置地址，里面列出一批影视站点。
   支持三种写法：本应用简化格式 sites[{name,url}]；TVBox / CatVod 标准格式
   sites[{key,name,api,type,ext}]（从 api 的域名推出可打开的站点地址）；
   以及整段内容被 base64 编码过的仓（不少仓地址返回的是编码串）。
   纪律：应用不内置任何仓地址、不代抓第三方内容，仓内容由用户自行提供与负责。
   每个仓的站点单独存（不写进 kh_sites），删除仓可连站点一起清干净，不污染自建站点。 */
var WH_KEY = 'kh_wh';              // {list:[{id,name,url,enabled,last,lastOk,n,err,kind,subs,lives}]}
var WH_SITES_KEY = 'kh_wh_sites';  // {whId: [{name,url,cat,wh,whName,api,type,ext,header}]}
var WH_LIVES_KEY = 'kh_wh_lives';  // {whId: [{name,url,group}]}  仓自带的直播源
var WH_PARSES_KEY = 'kh_wh_parses';// {whId: [{name,type,url,ext}]} 仓自带的解析接口
/* 1.7.85 容量提升：仓 12→30、同时启用 6→12、单仓站点 300→1000。
   搜索仍只扫启用仓；单仓展示仍分页，避免一次渲染上千行卡顿。 */
var WH_MAX = 30;                   // 最多存 30 个仓（其中同时启用最多 WH_MAX_ON 个）
var WH_MAX_ON = 12;                // 同时启用的仓上限：启用的仓才参与搜索与刷新
var WH_MAX_SITES = 1000;           // 单仓最多落 1000 条站点
var WH_SHOW_SITES = 40;            // 面板里每仓先显示 40 条，其余可展开

function whCleanOne(w, i) {
  if (!w || typeof w !== 'object') return null;
  var url = String(w.url || '').trim();
  return {
    id: String(w.id || ('wh' + i + '_' + Date.now().toString(36))),
    name: String(w.name || ('影视仓' + (i + 1))).trim().slice(0, 12),
    url: /^https?:\/\//i.test(url) ? url.slice(0, 400) : '',
    enabled: w.enabled !== false,
    last: Number(w.last || 0), lastOk: Number(w.lastOk || 0),
    n: Number(w.n || 0),
    kind: String(w.kind || '').slice(0, 12),
    subs: Number(w.subs || 0),
    lives: Number(w.lives || 0),
    err: typeof w.err === 'string' ? w.err.slice(0, 80) : ''
  };
}
function getWhList() {
  if(window.KH_STORE) return [];   /* 商店变体：无影视仓 */
  var v = getStore(WH_KEY, null);
  var list = (v && Array.isArray(v.list)) ? v.list : [];
  var out = [];
  for (var i = 0; i < list.length; i++) { var c = whCleanOne(list[i], i); if (c) out.push(c); }
  /* 旧版「远程配置」只有单源，首次进入自动迁成第一个仓，用户已填的地址不丢 */
  if (!out.length && typeof getRemoteCfg === 'function') {
    var rc = getRemoteCfg();
    if (rc && rc.url) {
      out = [whCleanOne({ id: 'wh_migrated', name: '我的配置', url: rc.url, enabled: true,
        last: rc.last, lastOk: rc.lastOk, n: rc.added, err: rc.err }, 0)];
      saveWhList(out);
    }
  }
  return out;
}
function saveWhList(list) { setStore(WH_KEY, { list: (list || []).slice(0, WH_MAX) }); }
function getWh(id) {
  var list = getWhList();
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}
function whSitesMap() {
  var v = getStore(WH_SITES_KEY, null);
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
function saveWhSitesMap(m) { setStore(WH_SITES_KEY, m || {}); }
function whSiteCount(id) {
  var m = whSitesMap(), arr = m[id];
  return Array.isArray(arr) ? arr.length : 0;
}
function whTotalSites() {
  var list = getWhList(), m = whSitesMap(), n = 0;
  for (var i = 0; i < list.length; i++) if (list[i].enabled) {
    var a = m[list[i].id];
    n += Array.isArray(a) ? a.length : 0;
  }
  return n;
}
/* 启用仓的站点摊平（供站点视图展示与搜索命中）；带上接口信息与站点自带头/扩展，
   否则跨仓搜片能搜到、点进去却拉不出线路。 */
function whAllSites() {
  var list = getWhList(), m = whSitesMap(), out = [];
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    if (!w.enabled) continue;
    var a = m[w.id];
    if (!Array.isArray(a)) continue;
    for (var j = 0; j < a.length; j++) {
      var s = a[j];
      if (!s || !s.url) continue;
      out.push({ name: s.name, url: s.url, cat: s.cat || '影视仓', tag: s.tag || String(s.name || '?').slice(0, 1),
        color: s.color || '#3B456B', wh: w.id, whName: w.name, from: 'wh',
        api: s.api || '', type: Number(s.type || 0) || 0, ext: s.ext || '', header: s.header || '' });
    }
  }
  return out;
}
/* 站点地址推断：优先 url / website，其次从 api 的 origin 推（TVBox 仓只有 api 字段） */
function whSiteUrlOf(s) {
  if (!s || typeof s !== 'object') return '';
  var cands = [s.url, s.website, s.site, s.home, s.api];
  for (var i = 0; i < cands.length; i++) {
    var v = cands[i];
    if (typeof v !== 'string') continue;
    v = v.trim();
    if (!v) continue;
    if (/^https?:\/\//i.test(v)) {
      try {
        var u = new URL(v);
        return u.origin && u.origin !== 'null' ? u.origin : '';
      } catch (e) { /* 非法 URL 跳过 */ }
    }
  }
  return '';
}
/* 解析一份仓数据 → 站点列表（幂等去重，按 url 判重）
   1.7.81：保留 ext（接口扩展参数）/ header（站点自带请求头）/ 分组 / jar 标记。
   没有 ext 与 header 时大量 TVBox 站点会「在列表里但取不到片」。 */
function normalizeWarehouse(data, wh) {
  var raw = [];
  if (data && Array.isArray(data.sites)) raw = data.sites;
  else if (data && Array.isArray(data.list)) raw = data.list;
  else if (data && Array.isArray(data.data)) raw = data.data;
  var out = [], seen = {};
  for (var i = 0; i < raw.length && out.length < WH_MAX_SITES; i++) {
    var s = raw[i];
    if (!s || typeof s !== 'object') continue;
    var name = String(s.name || s.title || s.key || '').trim();
    if (!name) continue;
    var u = whSiteUrlOf(s);
    if (!u || seen[u]) continue;
    seen[u] = 1;
    var ext = '';
    if (s.ext != null) {
      ext = (typeof s.ext === 'string') ? s.ext.trim() : (function () { try { return JSON.stringify(s.ext); } catch (e) { return ''; } })();
      ext = String(ext || '').slice(0, 2000);
    }
    var hd = '';
    if (s.header && typeof s.header === 'object') { try { hd = JSON.stringify(s.header); } catch (e) { hd = ''; } }
    else if (typeof s.header === 'string') hd = s.header.trim();
    hd = String(hd || '').slice(0, 600);
    var grp = String(s['class'] || s.group || s.cat || s.category || '').trim().slice(0, 8);
    out.push({
      name: name.slice(0, 20),
      url: u.slice(0, 300),
      tag: name.slice(0, 1),
      color: '#3B456B',
      cat: grp || '影视仓',
      /* 保留接口地址与类型：type≥1 的站点交给解析器取片单，不再只当网站入口 */
      api: (typeof s.api === 'string' && /^https?:\/\//i.test(s.api.trim())) ? s.api.trim().slice(0, 400) : '',
      type: Number(s.type || 0) || 0,
      ext: ext,
      header: hd,
      /* jar：该站依赖 Java 爬虫包，桌面端没有运行环境，能识别但播不了，界面上要如实标出来 */
      jar: (typeof s.jar === 'string' && s.jar.trim()) ? 1 : 0,
      wh: wh.id, whName: wh.name
    });
  }
  return out;
}
/* 仓形态判定：多仓索引 / 普通站点仓 / 依赖 jar 的爬虫仓 */
function warehouseKind(data) {
  if (!data || typeof data !== 'object') return 'unknown';
  if (Array.isArray(data.urls) && data.urls.length) return 'multi';
  if (Array.isArray(data.sites) || Array.isArray(data.list) || Array.isArray(data.data)) {
    var arr = data.sites || data.list || data.data;
    var jar = 0, api = 0;
    for (var i = 0; i < arr.length; i++) {
      var s = arr[i];
      if (!s || typeof s !== 'object') continue;
      if (typeof s.jar === 'string' && s.jar.trim()) jar++;
      if (typeof s.api === 'string' && s.api.trim()) api++;
    }
    if (jar && jar === arr.length) return 'jar';
    return 'sites';
  }
  if (Array.isArray(data.lives)) return 'lives';
  return 'unknown';
}
/* 多仓索引展开：urls:[{name,url}] → 子仓清单（最多 12 个，且每个子仓独立去重） */
function warehouseSubs(data) {
  var out = [];
  var raw = (data && Array.isArray(data.urls)) ? data.urls : [];
  for (var i = 0; i < raw.length && out.length < 12; i++) {
    var u = raw[i];
    var url = (typeof u === 'string') ? u : String((u && (u.url || u.api)) || '');
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ name: String((u && (u.name || u.title)) || ('子仓' + (i + 1))).trim().slice(0, 12), url: url.trim().slice(0, 400) });
  }
  return out;
}
/* 仓自带直播源：TVBox 的 lives:[{name,url}]，url 常是 "频道名,#genre#\n名,地址" 的 txt */
function normalizeLives(data, wh) {
  var out = [], raw = (data && Array.isArray(data.lives)) ? data.lives : [];
  for (var i = 0; i < raw.length && out.length < 20; i++) {
    var l = raw[i];
    if (!l || typeof l !== 'object') continue;
    var url = String(l.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ name: String(l.name || ('直播源' + (i + 1))).trim().slice(0, 20), url: url.slice(0, 400), group: String(l.group || '').slice(0, 12), wh: wh.id, whName: wh.name });
  }
  return out;
}
/* 仓自带解析接口：TVBox 的 parses:[{name,type,url}]，type=1 需要加前缀拼接播放地址 */
function normalizeParses(data, wh) {
  var out = [], raw = (data && Array.isArray(data.parses)) ? data.parses : [];
  for (var i = 0; i < raw.length && out.length < 20; i++) {
    var p = raw[i];
    if (!p || typeof p !== 'object') continue;
    var url = String(p.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ name: String(p.name || ('解析' + (i + 1))).trim().slice(0, 20), type: Number(p.type || 0) || 0, url: url.slice(0, 400), ext: String(p.ext || '').slice(0, 200), wh: wh.id, whName: wh.name });
  }
  return out;
}
/* 1.7.85 解析兼容：字节 → 文本，UTF-8 严格失败退 GB18030（国内大量仓配置是 GBK），
   再退宽松 UTF-8。桌面端由主进程桥拿到二进制后走这里，网页端 fetch 的 arrayBuffer 也走这里。 */
function khDecodeWarehouse(buf) {
  try {
    if (!buf) return '';
    var u8 = (buf instanceof ArrayBuffer) ? new Uint8Array(buf)
      : (ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null);
    if (!u8) return String(buf);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch (e) { /* 不是合法 UTF-8 */ }
    try { return new TextDecoder('gb18030', { fatal: false }).decode(u8); } catch (e2) { /* 环境不支持 GB18030 */ }
    return new TextDecoder('utf-8').decode(u8);
  } catch (e3) { return ''; }
}
/* 1.7.85 字节流拉取仓配置：优先主进程桥（无跨域 + 拿二进制智能解码），
   失败退回渲染层 fetch + arrayBuffer。返回 Promise<string>。 */
function khFetchWarehouseText(url, signal) {
  /* 桌面端：主进程桥要二进制，按 GB18030/UTF-8 智能解码 */
  if (typeof window !== 'undefined' && window.khHttp && typeof window.khHttp.get === 'function') {
    return window.khHttp.get({ url: url, timeout: 20000, binary: true })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && (r.reason || ('HTTP ' + r.status))) || '请求失败');
        if (r.base64 != null) {
          try { return khDecodeWarehouse(Uint8Array.from(atob(r.base64), function (c) { return c.charCodeAt(0); })); }
          catch (e) { /* base64 异常退回 text */ }
        }
        return String(r.text || '');
      });
  }
  /* 网页 / HAP：直连 fetch，用 arrayBuffer 智能解码 */
  if (typeof fetch !== 'function') return Promise.reject(new Error('当前环境不支持网络请求'));
  return fetch(url, { cache: 'no-store', signal: signal || undefined })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
    .then(function (buf) { return khDecodeWarehouse(buf); });
}
/* 清洗仓文本：去 BOM / 去控制字符 / 去行首 // 注释 / 去围栏标记 / 截取 JSON 主体。
   1.7.85：不少仓配置带「//说明」抬头或前后杂文本，过去 JSON.parse 直接失败。 */
function khCleanWarehouseText(txt) {
  var t = String(txt == null ? '' : txt);
  t = t.replace(/^\uFEFF/, '');                       // BOM
  t = t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''); // 控制字符
  /* 去掉每行行首的 // 注释，保留行内 http:// 中的 // */
  t = t.split(/\r?\n/).filter(function (line) { return !/^\s*\/\//.test(line); }).join('\n');
  t = t.replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, ''); // Markdown 代码围栏
  t = t.trim();
  /* 前后有杂文本时，截取第一个 { 或 [ 到最后一个 } 或 ] 的 JSON 主体 */
  var first = -1;
  for (var i = 0; i < t.length; i++) { if (t.charAt(i) === '{' || t.charAt(i) === '[') { first = i; break; } }
  if (first > 0) {
    var last = -1;
    for (var j = t.length - 1; j >= first; j--) { if (t.charAt(j) === '}' || t.charAt(j) === ']') { last = j; break; } }
    if (last > first) t = t.slice(first, last + 1);
  }
  return t.trim();
}
/* 文本 → 仓数据：先按 JSON 解，失败再试 base64（不少仓地址返回编码串） */
function parseWarehouseText(txt) {
  var t = khCleanWarehouseText(txt);
  if (!t) throw new Error('内容为空');
  try { return JSON.parse(t); } catch (e) { /* 继续试 base64 */ }
  var cleaned = t.replace(/\s+/g, '');
  try {
    var dec = atob(cleaned);
    try { return JSON.parse(dec); } catch (e2) { return JSON.parse(decodeURIComponent(escape(dec))); }
  } catch (e3) { /* 落到统一报错 */ }
  throw new Error('既不是合法 JSON，也不是 base64 编码的配置');
}
/* 拉一个子仓（多仓索引里的地址），失败如实记账不影响其它子仓 */
function whFetchOneSub(sub) {
  var ctl = ('AbortController' in window) ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 15000);
  return khFetchWarehouseText(sub.url, ctl ? ctl.signal : undefined)
    .then(function (t) { clearTimeout(timer);
      var d = parseWarehouseText(t);
      if (warehouseKind(d) === 'jar') throw new Error('子仓依赖 jar 爬虫，已跳过');
      var st = normalizeWarehouse(d, { id: 'sub', name: sub.name });
      if (!st.length) throw new Error('子仓里没有可用站点');
      return { name: sub.name, sites: st, lives: normalizeLives(d, { id: 'sub', name: sub.name }) };
    }, function (e) { clearTimeout(timer); throw e; });
}
/* 多仓展开：最多 3 路并发，避免把对方站点打炸 */
function whFetchSubs(subs) {
  var groups = [], errs = [], cursor = 0;
  function next() {
    if (cursor >= subs.length) return Promise.resolve();
    var sub = subs[cursor++];
    return whFetchOneSub(sub).then(function (g) { groups.push(g); }, function (e) {
      errs.push({ name: sub.name, reason: String((e && e.message) || e).slice(0, 50) });
    }).then(next);
  }
  var w = [];
  for (var i = 0; i < Math.min(3, subs.length); i++) w.push(next());
  return Promise.all(w).then(function () { return { groups: groups, errs: errs }; });
}

/* 拉取并落地：支持普通站点仓 / 多仓索引 / 自带直播源与解析接口；
   成功记 lastOk 与条数，失败记 err（不覆盖已有站点） */
function whFetchApply(wh, silent) {
  if (!wh || !wh.url) { if (!silent) toast('这个仓还没填地址'); return; }
  var list = getWhList();
  var target = null;
  for (var i = 0; i < list.length; i++) if (list[i].id === wh.id) target = list[i];
  if (!target) return;
  var ctl = ('AbortController' in window) ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 15000);
  if (!silent) toast('正在拉取「' + target.name + '」…');
  khFetchWarehouseText(target.url, ctl ? ctl.signal : undefined)
    .then(function (txt) { clearTimeout(timer);
      var data = parseWarehouseText(txt);
      var kind = warehouseKind(data);
      /* jar 仓：能认出来就要说清楚，不能导成 0 站点让用户以为地址错了 */
      if (kind === 'jar') throw new Error('该仓依赖 jar 爬虫包（spider），本程序无法运行，请换普通接口仓');
      var sites = normalizeWarehouse(data, target);
      var lives = normalizeLives(data, target);
      var parses = normalizeParses(data, target);
      var subs = (kind === 'multi') ? warehouseSubs(data) : [];
      if (!sites.length && !lives.length && !subs.length) {
        throw new Error('仓里没有解析到可用站点（需含 sites[]，且每条有 name 与 api/url）');
      }
      var expand = subs.length ? whFetchSubs(subs) : Promise.resolve({ groups: [], errs: [] });
      return expand.then(function (ex) {
        if (ex.groups.length) {
          var seen = {}, merged = [];
          for (var g = 0; g < ex.groups.length; g++) {
            var arr = ex.groups[g].sites;
            for (var k = 0; k < arr.length; k++) {
              var it = arr[k];
              if (!it || !it.url || seen[it.url]) continue;
              seen[it.url] = 1;
              merged.push(it);
            }
            if (ex.groups[g].lives && ex.groups[g].lives.length) lives = lives.concat(ex.groups[g].lives);
          }
          sites = sites.concat(merged).slice(0, WH_MAX_SITES);
        }
        var m = whSitesMap();
        m[target.id] = sites;
        saveWhSitesMap(m);
        var lm = getStore(WH_LIVES_KEY, null);
        if (!lm || typeof lm !== 'object' || Array.isArray(lm)) lm = {};
        lm[target.id] = lives.slice(0, 60);
        setStore(WH_LIVES_KEY, lm);
        var pm = getStore(WH_PARSES_KEY, null);
        if (!pm || typeof pm !== 'object' || Array.isArray(pm)) pm = {};
        pm[target.id] = parses.slice(0, 20);
        setStore(WH_PARSES_KEY, pm);
        target.last = Date.now(); target.lastOk = target.last; target.n = sites.length; target.err = '';
        target.kind = kind; target.subs = subs.length; target.lives = lives.length;
        saveWhList(replaceWhIn(getWhList(), target));
        if (!silent) {
          var msg = '「' + target.name + '」已更新：' + sites.length + ' 个站点';
          if (subs.length) msg += ' · 展开 ' + ex.groups.length + '/' + subs.length + ' 个子仓';
          if (lives.length) msg += ' · ' + lives.length + ' 个直播源';
          if (parses.length) msg += ' · ' + parses.length + ' 条解析';
          if (ex.errs.length) msg += '（' + ex.errs.length + ' 个子仓失败）';
          toast(msg);
        }
        if (typeof state !== 'undefined' && state && state.view === 'sites') render();
      });
    })
    .catch(function (e) {
      clearTimeout(timer);
      target.last = Date.now();
      target.err = (e && e.message ? e.message : '网络不可达').slice(0, 80);
      saveWhList(replaceWhIn(getWhList(), target));
      if (!silent) toast('「' + target.name + '」拉取失败：' + target.err);
      if (typeof state !== 'undefined' && state && state.view === 'sites') render();
    });
}
function replaceWhIn(list, wh) {
  for (var i = 0; i < list.length; i++) if (list[i].id === wh.id) { list[i] = wh; break; }
  return list;
}
function whEnabledCount() {
  var list = getWhList(), n = 0;
  for (var i = 0; i < list.length; i++) if (list[i].enabled) n++;
  return n;
}
function whAdd(name, url) {
  var list = getWhList();
  if (list.length >= WH_MAX) { toast('最多存 ' + WH_MAX + ' 个影视仓，先删掉一个再添加'); return false; }
  url = String(url || '').trim();
  if (!/^https?:\/\//i.test(url)) { toast('仓地址需以 http(s):// 开头'); return false; }
  for (var i = 0; i < list.length; i++) if (list[i].url === url) { toast('这个仓地址已经加过了'); return false; }
  var wh = whCleanOne({ id: 'wh' + Date.now().toString(36), name: name || ('影视仓' + (list.length + 1)), url: url }, list.length);
  /* 同时启用的仓才参与搜索与刷新，上限 6：超了就存成停用，不让搜索被拖死 */
  if (whEnabledCount() >= WH_MAX_ON) {
    wh.enabled = false;
    toast('已添加「' + wh.name + '」。同时启用上限 ' + WH_MAX_ON + ' 个，这个先存为停用，需要时再打开');
  } else {
    toast('已添加「' + wh.name + '」，正在拉取…');
  }
  list.push(wh);
  saveWhList(list);
  if (wh.enabled) whFetchApply(wh, false);
  return true;
}
function whRemove(id) {
  var list = getWhList(), out = [];
  for (var i = 0; i < list.length; i++) if (list[i].id !== id) out.push(list[i]);
  saveWhList(out);
  var m = whSitesMap();
  delete m[id];
  saveWhSitesMap(m);
}
/* 粘贴导入：内容写进指定仓（无指定则建一个「粘贴导入」仓） */
function whImportText(id, text) {
  var target = id ? getWh(id) : null;
  var created = false;
  if (!target) {
    var list = getWhList();
    if (list.length >= WH_MAX) { toast('最多存 ' + WH_MAX + ' 个影视仓，先删掉一个'); return; }
    target = whCleanOne({ id: 'wh' + Date.now().toString(36), name: '粘贴导入', url: '' }, list.length);
    target.enabled = whEnabledCount() < WH_MAX_ON;
    list.push(target);
    saveWhList(list);
    created = true;
  }
  var data;
  try { data = parseWarehouseText(text); }
  catch (e) { toast('导入失败：' + (e && e.message ? e.message : '格式错误')); if (created) whRemove(target.id); return; }
  var kind = warehouseKind(data);
  if (kind === 'jar') { toast('导入失败：该仓依赖 jar 爬虫包（spider），本程序无法运行'); if (created) whRemove(target.id); return; }
  if (kind === 'multi') {
    toast('这是个多仓索引，请直接填仓地址让它自动展开（粘贴只能存单仓站点）');
    if (created) whRemove(target.id);
    return;
  }
  var sites = normalizeWarehouse(data, target);
  var lives = normalizeLives(data, target);
  if (!sites.length && !lives.length) { toast('导入失败：没有解析到可用站点'); if (created) whRemove(target.id); return; }
  var m = whSitesMap();
  m[target.id] = sites;
  saveWhSitesMap(m);
  var lm = getStore(WH_LIVES_KEY, null);
  if (!lm || typeof lm !== 'object' || Array.isArray(lm)) lm = {};
  lm[target.id] = lives.slice(0, 60);
  setStore(WH_LIVES_KEY, lm);
  var pm = getStore(WH_PARSES_KEY, null);
  if (!pm || typeof pm !== 'object' || Array.isArray(pm)) pm = {};
  pm[target.id] = normalizeParses(data, target).slice(0, 20);
  setStore(WH_PARSES_KEY, pm);
  target.n = sites.length; target.lives = lives.length; target.kind = kind;
  target.lastOk = Date.now(); target.last = target.lastOk; target.err = '';
  saveWhList(replaceWhIn(getWhList(), target));
  toast('已导入「' + target.name + '」：' + sites.length + ' 个站点' + (lives.length ? ' · ' + lives.length + ' 个直播源' : ''));
}
/* 仓地址健康检查：只探不存，告诉用户这个地址值不值得留 */
function whProbe(url, done) {
  url = String(url || '').trim();
  if (!/^https?:\/\//i.test(url)) { done({ ok: false, reason: '地址不是 http(s)' }); return; }
  var t0 = Date.now();
  var ctl = ('AbortController' in window) ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 15000);
  khFetchWarehouseText(url, ctl ? ctl.signal : undefined)
    .then(function (txt) { clearTimeout(timer);
      var data = parseWarehouseText(txt);
      var kind = warehouseKind(data);
      var subs = (kind === 'multi') ? warehouseSubs(data) : [];
      var sites = normalizeWarehouse(data, { id: 'probe', name: 'probe' });
      var api = 0;
      for (var i = 0; i < sites.length; i++) if (sites[i].api) api++;
      var lives = normalizeLives(data, { id: 'probe', name: 'probe' });
      done({
        ok: true, kind: kind, sites: sites.length, api: api, subs: subs.length,
        lives: lives.length, parses: normalizeParses(data, { id: 'probe', name: 'probe' }).length,
        ms: Date.now() - t0, size: String(txt || '').length
      });
    })
    .catch(function (e) {
      clearTimeout(timer);
      done({ ok: false, reason: String((e && e.message) || e || '网络不可达').slice(0, 60), ms: Date.now() - t0 });
    });
}
/* 定时刷新：默认 30 分钟一次，遍历启用且有地址的仓，静默执行 */
function whAutoTick() {
  var list = getWhList();
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    if (!w.enabled || !w.url) continue;
    if (Date.now() - (w.last || 0) < 1800000) continue;
    whFetchApply(w, true);
  }
}
setInterval(function () { try { whAutoTick(); } catch (e) { } }, 60000);

/* ---------------- 内置种子：客户首次打开自动导入网站 + 影视仓 ----------------
   纪律说明：这是对「用户提供、自行负责」配置的一次性本机导入，不是应用代抓第三方内容。
   写入本机 localStorage（kh_sites / kh_wh / kh_wh_sites），只做一次（版本标记 kh_seed_v）；
   用户随后删除不会被重新灌回。内置仓 url 留空 → whAutoTick 按 !url 跳过，不会被远程覆盖。 */
var SEED_VER_KEY = 'kh_seed_v';
var SEED_VER = 5;   /* 5：内置影视仓从 9 站扩到中枢实测在线的 36 站（开鸿端不连中枢时只能吃这份常量）；
                      4：剔除实测无效站（量子/影视天涯/影视极速/创享系 404），只留能出片单的 9 站
                      常量由 scripts/sync-kh-source-seed.js 从 server/data/vod-sources.json 生成，勿手改 */
var SEED_WH_ID = 'wh_builtin_seed';
var SEED_WH_NAME = '内置资源仓';
/* 内置网站（来自用户提供清单；zhaoju4 已在 BUILTIN_SITES，按 url 去重自动跳过） */
var SEED_SITES = [
  {name:'电影天堂',   url:'https://www.afhgrj.com/y/2/', color:'#3B456B', tag:'电', cat:'影视'},
  {name:'金牌影院',   url:'https://sizhengxt.com/',      color:'#3B456B', tag:'金', cat:'影视'},
  {name:'电影天堂2',  url:'https://www.tfznaz.com/',     color:'#3B456B', tag:'电', cat:'影视'},
  {name:'找剧AI',     url:'https://zhaoju4.com/',        color:'#7C5CFF', tag:'找', cat:'影视'},
  {name:'电影天堂3',  url:'https://www.jianwuye5.com/',  color:'#3B456B', tag:'电', cat:'影视'},
  {name:'茶杯狐',     url:'https://m.irrmj.cc/',         color:'#3B456B', tag:'茶', cat:'影视'}
];
/* 内置影视仓接口（2026-12-14 逐条 HTTP 实测后重建：只留能返回片单的站）
   实测无效已剔除：量子资源 lzizy1（超时）、影视天涯 tyyszy（请求失败）、
   影视极速 jszyapi（超时）、创享影视 ys.cxkjg.cn 及其 9 个 source 变体（全部 404）、
   光速资源(切)（与光速资源同接口、仅多斜杠） */
var SEED_WH_APIS = [
  ['巨量资源','https://api.juliang.live/api/provide/vod'],
  ['光速资源','https://api.guangsuapi.com/api.php/provide/vod/from/gsm3u8'],
  ['虎牙采集','https://www.huyaapi.com/api.php/provide/vod/from/hym3u8'],
  ['淘片·采集','https://taopianapi.com/cjapi/mc/vod/json.html'],
  ['火狐采集','https://hhzyapi.com/api.php/provide/vod/'],
  ['金鹰采集','https://jyzyapi.com/api.php/provide/vod/'],
  ['非凡2','https://api.ffzyapi.com/api.php/provide/vod/'],
  ['无尽资源','https://api.wujinapi.me/api.php/provide/vod/'],
  ['360资源','https://360zy.com/api.php/provide/vod/'],
  ['最大资源','https://api.zuidapi.com/api.php/provide/vod/'],
  ['非凡直连','http://ffzy.tv/api.php/provide/vod/'],
  ['建安资源','http://154.219.117.232:9981/jacloudapi.php/provide/vod'],
  ['360资源站(备)','https://360zyzz.com/api.php/provide/vod'],
  ['好看资源采集官网','http://hkzyw.com/api.php/provide/vod/'],
  ['新芒果资源网','https://api.changzhang.tv/api.php/provide/vod/'],
  ['天涯影视资源网','https://ty.tyyszy5.com/api.php/provide/vod/'],
  ['无水印资源网','https://api.wsyzy.net/api.php/provide/vod/from/wsym3u8/'],
  ['牛牛资源网','https://api.niuniuzy.me/api.php/provide/vod/from/nnm3u8/'],
  ['大众资源站','https://cdn.dzzyapi.com/api.php/provide/vod/'],
  ['金鹰备用线','https://jinyingzy.com/provide/vod/from/jinyingm3u8/'],
  ['无尽备用线','https://api.wujinapi.com/api.php/provide/vod/'],
  ['玉兔资源','https://apiyutu.com/api.php/provide/vod/'],
  ['量子 | 采集','https://lzzyapi.com/api.php/provide/vod/'],
  ['速播 | 采集','https://subocj.com/api.php/provide/vod/'],
  ['暴风 | 采集','https://apibfzy.com/api.php/provide/vod/'],
  ['极速 | 采集','https://jszyapicj.com/api.php/provide/vod/'],
  ['鸭鸭 | 采集','https://cj.yayazy.net/api.php/provide/vod/'],
  ['百度 | 采集','https://api.apibdzy.com/api.php/provide/vod/'],
  ['OK资源┃刺桐','https://api.okzyw.net/api.php/provide/vod/?ac=list'],
  ['U酷资源┃刺桐','https://api.ukuapi88.com/api.php/provide/vod/'],
  ['天涯资源┃刺桐','https://tyyszyapi.com/api.php/provide/vod/'],
  ['闪电资源┃刺桐','http://sdzyapi.com/api.php/provide/vod/'],
  ['爱奇艺资源┃刺桐','https://iqiyizyapi.com/api.php/provide/vod/'],
  ['艾旦 | 采集','https://www.lovedan.net/api.php/provide/vod/'],
  ['魔都 | 采集','https://caiji.moduapi.cc/api.php/provide/vod/'],
  ['红牛 | 采集','https://www.hongniuzy2.com/api.php/provide/vod/']
];
function khSeedBuiltin(){
  if(window.KH_STORE) return;   /* 商店变体：不灌任何内置网站/影视仓种子 */
  try{
    if(Number(getStore(SEED_VER_KEY, 0)) >= SEED_VER) return;
    /* 1) 网站：并入自建站点，按 url 去重，跳过预置里已有的（如找剧AI） */
    var sites = getSites(), known = {};
    for(var b=0;b<BUILTIN_SITES.length;b++) known[BUILTIN_SITES[b].url] = 1;
    for(var i=0;i<sites.length;i++) known[sites[i].url] = 1;
    var add = 0;
    for(var j=0;j<SEED_SITES.length && sites.length<50;j++){
      var s = SEED_SITES[j];
      if(known[s.url]) continue;
      known[s.url] = 1;
      sites.push({name:s.name, url:s.url, color:s.color, tag:s.tag, cat:s.cat});
      add++;
    }
    setStore('kh_sites', sites);
    /* 2) 影视仓接口：整成一个内置仓，站点结构与 normalizeWarehouse 一致 */
    var list = getWhList(), hasAt = -1;
    for(var k=0;k<list.length;k++) if(list[k].id === SEED_WH_ID){ hasAt = k; break; }
    var rows = [], seen = {};
    for(var m=0;m<SEED_WH_APIS.length;m++){
      var a = SEED_WH_APIS[m], api = String(a[1]||'').trim(), uu = '';
      try{ var u = new URL(api); uu = u.origin; }catch(e){}
      if(!uu) continue;
      /* 按完整 api 去重 */
      var dk = api.replace(/\/+$/, '');
      if(seen[dk]) continue;
      seen[dk] = 1;
      rows.push({ name:String(a[0]).slice(0,20), url:uu, tag:String(a[0]).slice(0,1),
        color:'#3B456B', cat:'采集', api:api, type:1, ext:'', header:'', jar:0,
        wh:SEED_WH_ID, whName:SEED_WH_NAME });
    }
    if(hasAt < 0){
      list.push({ id:SEED_WH_ID, name:SEED_WH_NAME, url:'', enabled:true, kind:'builtin',
                  last:Date.now(), lastOk:Date.now(), n:rows.length, subs:0, lives:0, err:'' });
    } else {
      /* 已装机：SEED_VER 提升时同步替换站点表，把已下线的无效站清掉 */
      list[hasAt].n = rows.length;
      list[hasAt].err = '';
    }
    saveWhList(list);
    var map = whSitesMap(); map[SEED_WH_ID] = rows; saveWhSitesMap(map);
    setStore(SEED_VER_KEY, SEED_VER);
  }catch(e){ /* 种子失败不影响启动，用户仍可手动导入 */ }
}

/* ---------------- 场景预设 · 一键切换 ---------------- */
/* 场景 = 一批配置键的推荐取值。切换时只写该档明确列出的键，其余键保持原值，
   避免「点一下省电把用户辛苦调的字号也改了」。用户手改后不埋点，
   靠运行时把当前值与档位期望值比对，得出「已微调 N 项」。 */
var SCENE_KEY = 'kh_scene';
var SCENES = [
  { id: 'eco',  name: '省电',  icon: '🔋', hint: '低配机 · 少占资源',
    keys: { kh_motion: 0, kh_font_scale: 100, kh_senior: false, kh_night: false, kh_sleep_min: 30, kh_loudness_eq: false } },
  { id: 'film', name: '长片',  icon: '🎬', hint: '电影长剧 · 连贯不熄屏',
    keys: { kh_motion: 1, kh_font_scale: 100, kh_senior: false, kh_night: false, kh_sleep_min: 0, kh_loudness_eq: true } },
  { id: 'live', name: '直播',  icon: '📺', hint: '球赛新闻 · 追台更激进',
    keys: { kh_motion: 1, kh_font_scale: 100, kh_senior: false, kh_night: true, kh_sleep_min: 60, kh_loudness_eq: false } },
  { id: 'elder',name: '长辈',  icon: '👴', hint: '大字号 · 大按钮',
    keys: { kh_motion: 0, kh_font_scale: 150, kh_senior: true, kh_night: false, kh_sleep_min: 30, kh_loudness_eq: false } }
];
function sceneById(id){
  for (var i = 0; i < SCENES.length; i++) if (SCENES[i].id === id) return SCENES[i];
  return null;
}
function getScene(){
  var v = getStore(SCENE_KEY, null);
  if (!v || typeof v !== 'object') return { id: '', at: 0 };
  var s = sceneById(v.id);
  return { id: s ? s.id : '', at: Number(v.at || 0) };
}
function saveScene(id){ setStore(SCENE_KEY, { id: id || '', at: id ? Date.now() : 0 }); }
/* 当前值与档位期望值不一致的键，即「已微调」 */
function sceneTuned(id){
  var s = sceneById(id), out = [];
  if (!s) return out;
  for (var k in s.keys) {
    if (!Object.prototype.hasOwnProperty.call(s.keys, k)) continue;
    var want = s.keys[k];
    var cur = getStore(k, null);
    var same = (typeof want === 'boolean') ? (!!cur === want) : (Number(cur) === Number(want));
    if (cur === null || cur === undefined || !same) out.push(k);
  }
  return out;
}
function applyScene(id){
  var s = sceneById(id);
  if (!s) return false;
  /* 儿童模式优先：开着儿童锁时只允许省电/长辈两档 */
  var kid = getStore('kh_kid', null);
  if (kid && kid.on && id !== 'eco' && id !== 'elder') {
    toast('儿童模式开着，只能切到「省电」或「长辈」档');
    return false;
  }
  for (var k in s.keys) {
    if (!Object.prototype.hasOwnProperty.call(s.keys, k)) continue;
    setStore(k, s.keys[k]);
  }
  setStore('kh_font_scale', s.keys.kh_font_scale);   // 字号立即生效依赖 render，下面统一刷
  saveScene(id);
  if (typeof applyMotionPref === 'function') applyMotionPref();
  if (typeof applyFontScale === 'function') applyFontScale();
  toast('已切到「' + s.name + '」档');
  return true;
}
/* 字号档（100–150%）统一消费方：切场景/改设置后立即套到 body，无需重开 */
function applyFontScale(v){
  var fs = Number(v === undefined || v === null ? getStore('kh_font_scale', 100) : v) || 100;
  if (fs < 80) fs = 80;
  if (fs > 200) fs = 200;
  try { document.body.style.zoom = fs === 100 ? '' : String(fs / 100); } catch (e) { }
  try { document.documentElement.setAttribute('data-font-scale', String(fs)); } catch (e) { }
  return fs;
}
/* 动效总开关的消费方：给 body 加 class，CSS 里关掉过渡与动画 */
function applyMotionPref(){
  try {
    var off = !Number(getStore('kh_motion', 1));
    document.body.classList.toggle('no-motion', off);
  } catch (e) { }
}

var CATEGORIES = ['全部','电影','动画','短剧','剧集','纪录片','综艺'];
/* 1.7.102：默认不再有预置推荐分组（原两段指向已移除的样片 id）。
   分组只来自「推荐位」的云端/本机配置，且 id 必须命中自有片源才渲染。 */
var SECTIONS = [];

/* 1.7.103 播放诊断探针用的三条公开测试流。
   只在「问题中心 → 播放诊断」里手动跑，不参与片单 / 推荐 / 搜索 / 计数，也不算内置片源。
   三条分别覆盖：H.264+mp4（最常见）、HLS 分片、VP9+webm（用来区分「是不是只缺 H.264 解码器」）。 */
var DIAG_STREAMS = [
  {id:"mp4_h264", label:"H.264 / mp4（约 1 MB 短样）", url:"https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4", note:"最常见编码，桌面端与多数设备应可解"},
  {id:"hls_h264", label:"HLS / m3u8（分片）", url:"https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8", note:"测分片链路与网络，需要浏览器支持 MSE"},
  {id:"webm_vp9", label:"VP9 / webm（约 1 MB）", url:"https://test-videos.co.uk/vids/bigbuckbunny/webm/vp9/360/Big_Buck_Bunny_360_10s_1MB.webm", note:"这条能播而 H.264 不能，说明缺的是 H.264 解码器"}
];
/* 首页分组：内置片单为基线；云端推荐位启用时覆盖首段标题与条目。
   云端条目 id 必须能在本机片单中命中才渲染，未命中的云端条目不展示（不凭空造片）。 */
function getSections(){
  var base = SECTIONS.slice();
  var promo = null;
  try { promo = getStore('kh_promo', null); } catch(e) { promo = null; }
  if(!promo || !promo.enabled || !Array.isArray(promo.items) || !promo.items.length) return base;
  var known = {}; allMovies().forEach(function(m){ known[m.id] = true; });
  var ids = promo.items.map(function(it){ return it && it.id; }).filter(function(id){ return id && known[id]; });
  if(!ids.length) return base;
  var head = {title: promo.title || '今日推荐', sub: promo.subtitle || '云端推荐位', ids: ids};
  return [head].concat(base.slice(1));
}

/* ---------------- 电视直播：频道 / EPG / 自建源 ---------------- */
/* 说明：全部预置频道均直连公开网络直播源（iptv-org 社区收录的免费频道 / 公开测试流），
   点开即从网络主源起播，卡住自动切换备用源，不再默认播放本地画面；
   节目单为目录参考数据。需要接入有授权的指定信号时用「添加直播频道」或 M3U 导入。 */
var EPG_NEWS = ['晨间新闻','午间快报','时事观察','焦点访谈','晚间新闻','夜线追踪','深度报道','一周纵览'];
var EPG_FILM = ['经典影院','佳片有约','黄金剧场','午夜场','动画乐园','周末影院','首映时刻','片场纪实'];
var EPG_DOC  = ['自然密码','寰宇地理','人文地图','科学探秘','赛事直播','赛场瞬间','音乐现场','幕后故事'];
/* 每个频道 3 路网络直播源：主源 → 备源 → 备用源 3，全部为浏览器实测可播的公开直播流 */
var LIVE_STATUS = {"v017":false,"v035":false,"v041":false,"v043":false,"cn001":true,"cn002":true,"cn003":true,"cn004":true,"cn005":true,"cn006":true,"cn008":true,"cn009":true,"cn010":true,"cn011":true,"cn012":true,"cn013":true,"cn014":true,"cn015":true,"cn016":true,"cn017":true,"cn019":true,"cn020":true,"cn021":true,"cn028":true,"cn037":true,"cn040":true,"cn044":true,"cn045":true,"cn046":true,"cn050":true,"cn051":true,"x003":true,"x013":true,"x019":true,"x020":true,"x022":true,"x023":true,"cn064":true,"x006":true,"x007":true,"x008":false,"x010":true,"x012":true,"x029":false,"x030":true,"x004":true,"x031":true,"x015":true,"x021":true,"x025":true,"x027":true,"x011":true,"x032":true,"x017":true,"x001":true,"x033":true,"cn091":false,"cn096":true,"x034":true,"x002":true,"x016":true,"x028":true,"net003":true,"x009":false,"x014":true,"x035":true,"x036":true,"x037":true,"x038":true,"x039":true,"x040":true,"x041":true,"x018":true,"x042":true,"x043":true,"x044":true,"x045":true,"x024":true,"cn101":true,"cn102":true,"cn103":false,"cn104":false,"cn105":true,"cn106":true,"cn107":true,"cn108":false,"cn109":true,"cn110":true,"cn111":false,"cn112":true,"cn113":true,"cn114":true,"cn115":false,"cn116":true,"cn117":true,"cn118":true,"cn119":true,"cn120":true,"cn121":true};
/* 1.7.176d：内置直播源全部收敛为「官方域名/编号核对过身份且实测可播」的频道；
   旧内置表里 CCTV-4 测试卡、广东卫视抖音视频、五星体育=土耳其 aspor、MTV 中文=旁遮普台等串台源全部清除。 */
var LIVE_CHANNELS = [
 {id:"v1099",no:99,name:"山西卫视",group:"卫视频道",logo:"山",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://119.39.9.8:9901/tsfile/live/0118_1.m3u8"}]},
  {id:"v001",no:1,name:"CCTV-1 综合",group:"央视频道",logo:"综",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-1-HQ/G_CCTV-1-HQ.m3u8"}],},
  {id:"v002",no:2,name:"CCTV-2 财经",group:"央视频道",logo:"财",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-2-HQ/G_CCTV-2-HQ.m3u8"}],},
  {id:"v003",no:3,name:"CCTV-3 综艺",group:"央视频道",logo:"综",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-3-HQ/G_CCTV-3-HQ.m3u8"}],},
  {id:"v004",no:4,name:"CCTV-4 中文国际",group:"央视频道",logo:"中",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-4-HQ/G_CCTV-4-HQ.m3u8"}],},
  {id:"v005",no:5,name:"CCTV-5 体育",group:"央视频道",logo:"体",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-5-HQ/G_CCTV-5-HQ.m3u8"}],},
  {id:"v006",no:6,name:"CCTV-5+ 体育赛事",group:"央视频道",logo:"体",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-5PLUS/G_CCTV-5PLUS.m3u8"}],},
  {id:"v007",no:7,name:"CCTV-6 电影",group:"央视频道",logo:"电",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-6-HQ/G_CCTV-6-HQ.m3u8"}],},
  {id:"v008",no:8,name:"CCTV-7 国防军事",group:"央视频道",logo:"国",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-7-HQ/G_CCTV-7-HQ.m3u8"}],},
  {id:"v009",no:9,name:"CCTV-8 电视剧",group:"央视频道",logo:"剧",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-8-HQ/G_CCTV-8-HQ.m3u8"}],},
  {id:"v010",no:10,name:"CCTV-9 纪录",group:"央视频道",logo:"纪",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-9-HQ//G_CCTV-9-HQ.m3u8"}],},
  {id:"v011",no:11,name:"CCTV-10 科教",group:"央视频道",logo:"科",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-10-HQ/G_CCTV-10-HQ.m3u8"}],},
  {id:"v012",no:12,name:"CCTV-11 戏曲",group:"央视频道",logo:"戏",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-11-HQ/G_CCTV-11-HQ.m3u8"}],},
  {id:"v013",no:13,name:"CCTV-12 社会与法",group:"央视频道",logo:"法",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-12-HQ/G_CCTV-12-HQ.m3u8"}],},
  {id:"v014",no:14,name:"CCTV-13 新闻",group:"央视频道",logo:"新",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-13-HQ/G_CCTV-13-HQ.m3u8"}],},
  {id:"v015",no:15,name:"CCTV-14 少儿",group:"央视频道",logo:"少",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-14-HQ/G_CCTV-14-HQ.m3u8"}],},
  {id:"v016",no:16,name:"CCTV-15 音乐",group:"央视频道",logo:"音",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-15-HQ/G_CCTV-15-HQ.m3u8"}],},
  {id:"v017",no:17,name:"CCTV-16 奥林匹克",group:"央视频道",logo:"奥",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://hlslive1-txy-w4.live.cntv.cn/live/hls_cdrm/enc1/av1/cctv16/main.m3u8?b=200-2100"}]},
  {id:"v018",no:18,name:"CCTV-17 农业农村",group:"央视频道",logo:"农",color:"#C0392B",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CCTV-17-HQ/G_CCTV-17-HQ.m3u8"}],},
  {id:"v019",no:19,name:"湖南卫视",group:"卫视频道",logo:"湖",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HUNAN-HQ/G_HUNAN-HQ.m3u8"}]},
  {id:"v020",no:20,name:"东方卫视",group:"卫视频道",logo:"东",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://bp-resource-dfl.bestv.cn/148/3/video.m3u8"},{label:"备用线路 1",url:"http://bp-resource-dfl.bestv.cn/155/3/video.m3u8"}]},
  {id:"v021",no:21,name:"浙江卫视",group:"卫视频道",logo:"浙",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://ali-m-l.cztv.com/channels/lantian/channel001/1080p.m3u8"}]},
  {id:"v022",no:22,name:"黑龙江卫视",group:"卫视频道",logo:"黑",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://idclive.hljtv.com:4430/live/hljws_own.m3u8"}]},
  {id:"v023",no:23,name:"河北卫视",group:"卫视频道",logo:"河",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://event.pull.hebtv.com/live/live101.m3u8"}]},
  {id:"v024",no:24,name:"吉林卫视",group:"卫视频道",logo:"吉",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://221.7.175.154:8445/tsfile/live/1014_1.m3u8?key=txiptv&playlive=1&authid=0"}]},
  {id:"v025",no:25,name:"内蒙古卫视",group:"卫视频道",logo:"内",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://play1-qk.nmtv.cn/live/1769652018126032.m3u8"}]},
  {id:"v026",no:26,name:"甘肃卫视",group:"卫视频道",logo:"甘",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_GANSU-HQ/G_GANSU-HQ.m3u8"}]},
  {id:"v027",no:27,name:"广西卫视",group:"卫视频道",logo:"广",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://hlscdn.liangtv.cn/live/0c4ef3a44b934cacb8b47121dfada66c/d7e04258157b480dae53883cc6f8123b.m3u8"}]},
  {id:"v028",no:28,name:"江西卫视",group:"卫视频道",logo:"江",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_JIANGXI-HQ/G_JIANGXI-HQ.m3u8"}]},
  {id:"v029",no:29,name:"西藏卫视",group:"卫视频道",logo:"西",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://live.vtibet.cn/live/ZYWS20261016.stream.m3u8"}]},
  {id:"v030",no:30,name:"海南卫视",group:"卫视频道",logo:"海",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://livelyws1.chinamcache.com/lyws/newlive_zb03.m3u8?auth_key=1767148001-0-0-0650c6542c331540df214a79a09a2356"}]},
  {id:"v033",no:31,name:"赤峰综合新闻",group:"新闻资讯",logo:"赤",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://play1-qk.nmtv.cn/live/1735546697341033.m3u8"}]},
  {id:"v034",no:32,name:"楚雄新闻",group:"新闻资讯",logo:"楚",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://hwapi.yntv.net/ew265l/848y54.m3u8"}]},
  {id:"v035",no:33,name:"哈尔滨综合新闻",group:"新闻资讯",logo:"哈",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://stream.hrbtv.net/xwzh/playlist.m3u8?_upt=ef41dd531755913594"}]},
  {id:"v036",no:34,name:"荆门综合新闻",group:"新闻资讯",logo:"荆",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://stream.jmtv.com.cn/xwzh/sd/live.m3u8?_upt=341f4b8e1791883036"}]},
  {id:"v037",no:35,name:"福州新闻综合",group:"新闻资讯",logo:"F",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://live.zohi.tv/video/s10001-fztv-1/index.m3u8"}]},
  {id:"v038",no:36,name:"上虞新闻综合",group:"新闻资讯",logo:"上",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXshangyu1/720p.m3u8"}]},
  {id:"v039",no:37,name:"余姚新闻综合",group:"新闻资讯",logo:"余",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXyuyao1/720p.m3u8"}]},
  {id:"v040",no:38,name:"浙江新闻",group:"新闻资讯",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel007/1080p.m3u8"}]},
  {id:"v041",no:39,name:"湘潭新闻综合",group:"新闻资讯",logo:"湘",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://live.hnxttv.com:9601/live/xwzh/800K/tzwj_video.m3u8"}]},
  {id:"v042",no:40,name:"萧山新闻综合",group:"新闻资讯",logo:"萧",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXxiaoshan1/720p.m3u8"}]},
  {id:"v043",no:41,name:"哈尔滨影视",group:"影视剧场",logo:"哈",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://stream.hrbtv.net/yspd/playlist.m3u8"}]},
  {id:"v044",no:42,name:"新昌休闲影视",group:"影视剧场",logo:"新",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXxinchang2/720p.m3u8"}]},
  {id:"v045",no:43,name:"绍兴影视",group:"影视剧场",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://live.shaoxing.com.cn/video/s10001-sxtv3/index.m3u8"}]},
  {id:"v046",no:44,name:"福州少儿",group:"少儿动画",logo:"F",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://live.zohi.tv/video/s10001-fztv-4/index.m3u8"}]},
  {id:"v047",no:45,name:"之江纪录",group:"纪录科教",logo:"之",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel012/1080p.m3u8"}]},
  {id:"v048",no:46,name:"宜昌三峡旅游生活",group:"财经生活",logo:"宜",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://liveplay.ycrmt.cn/sxgd/lysh.m3u8"}]},
  {id:"v049",no:47,name:"福州生活",group:"财经生活",logo:"F",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://live.zohi.tv/video/s10001-fztv-3/index.m3u8"}]},
  {id:"v050",no:48,name:"萧山生活",group:"财经生活",logo:"蕭",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXxiaoshan2/720p.m3u8"}]},
  {id:"v051",no:49,name:"广州广播电视台",group:"网络直播",logo:"广",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://tencentplaybusiness.gztv.com/live/zonghes.m3u8"}]},
  {id:"v052",no:50,name:"青岛二套",group:"网络直播",logo:"青",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://video10.qtv.com.cn/drm/qtv2at/manifest.m3u8"}]},
  {id:"v053",no:51,name:"青岛五套",group:"网络直播",logo:"青",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://video10.qtv.com.cn/drm/qtv5at/manifest.m3u8"}]},
  {id:"v054",no:52,name:"宜昌三峡综合",group:"网络直播",logo:"宜",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://liveplay.ycrmt.cn/sxgd/zhpd.m3u8"}]},
  {id:"v055",no:53,name:"上虞新商都",group:"网络直播",logo:"上",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXshangyu3/720p.m3u8"}]},
  {id:"v056",no:54,name:"上虞经济文化",group:"网络直播",logo:"上",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXshangyu2/720p.m3u8"}]},
  {id:"v057",no:55,name:"余姚姚江文化",group:"网络直播",logo:"余",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXyuyao3/720p.m3u8"},{label:"备用线路 1",url:"https://l.cztvcloud.com/channels/lantian/SXyuyao2/720p.m3u8"}]},
  {id:"v058",no:56,name:"嵊州综合",group:"网络直播",logo:"嵊",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXshengzhou1/720p.m3u8"}]},
  {id:"v059",no:57,name:"新昌新闻综合",group:"网络直播",logo:"新",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://l.cztvcloud.com/channels/lantian/SXxinchang1/720p.m3u8"}]},
  {id:"v060",no:58,name:"绍兴综合",group:"网络直播",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"http://live.shaoxing.com.cn/video/s10001-sxtv1/index.m3u8"}]},
  {id:"v061",no:59,name:"浙江国际",group:"网络直播",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel010/1080p.m3u8"}]},
  {id:"v062",no:60,name:"浙江教科",group:"网络直播",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel004/1080p.m3u8"}]},
  {id:"v063",no:61,name:"浙江民生",group:"网络直播",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel006/1080p.m3u8"}]},
  {id:"v064",no:62,name:"浙江经济",group:"网络直播",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel003/1080p.m3u8"}]},
  {id:"v065",no:63,name:"浙江钱江",group:"网络直播",logo:"浙",color:"#3D7EAA",epg:EPG_DOC,net:true,sources:[{label:"直播主源",url:"https://ali-m-l.cztv.com/channels/lantian/channel002/1080p.m3u8"}]},
  {id:"iq24581",no:64,name:"山东卫视",group:"卫视频道",logo:"卫",color:"#1F618D",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/21/cb1628e9b65a4cfd985b1760809696ee/playlist.m3u8?k=cffcedcc7f2162bdb83cef58221fecec&t=1797830334"}]},
  {id:"iq24584",no:65,name:"山东齐鲁",group:"网络直播",logo:"齐",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/291/5de861e29cdd4f9589327c8dd783172a/playlist.m3u8?k=a2e233c7873913df4138817e54af43a5&t=1797830334"}]},
  {id:"iq24602",no:66,name:"山东新闻",group:"新闻资讯",logo:"新",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://streamlive302.iqilu.com/21/ae3cd441fafb45f29168af2a3bf8e116/playlist.m3u8?n=b200d57a7a34c6773dd1c606e7f88c60&m=1797830335"}]},
  {id:"iq24587",no:67,name:"山东体育休闲",group:"体育竞技",logo:"体",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/291/d9c0aba79a944b41a7f4f1ac422d9808/playlist.m3u8?k=225f6a5657ac04071fa27b5bc9c40589&t=1797830336"}]},
  {id:"iq24596",no:68,name:"山东生活",group:"财经生活",logo:"生",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/291/6e9efb8f95a543db8246f1cf06ba960b/playlist.m3u8?k=e1cac8a7695069ae6b9d65ab25a839aa&t=1797830336"}]},
  {id:"iq24593",no:69,name:"山东综艺",group:"影视剧场",logo:"综",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/291/dad8e4743fcf48ed925d01e64868cc7c/playlist.m3u8?k=bf870b3099196ae93266e98e490e7c4f&t=1797830337"}]},
  {id:"iq24599",no:70,name:"山东农科",group:"纪录科教",logo:"农",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/291/9664dd18b42b4b129a71fbfb68a80e3b/playlist.m3u8?k=61733533a5594c0f9f1dd19fad95f74f&t=1797830338"}]},
  {id:"iq24590",no:71,name:"山东文旅",group:"影视剧场",logo:"文",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/291/71637943d1f841c78edd6abfa120bee2/playlist.m3u8?k=6bf04cbbe4a33fec248f38b52fc95573&t=1797830338"}]},
  {id:"iq24605",no:72,name:"山东少儿",group:"少儿动画",logo:"少",color:"#3D7EAA",epg:EPG_NEWS,net:true,iqilu:1,sources:[{label:"官方直播源",url:"https://tstreamlive302.iqilu.com/21/990de3c3748848848daf5a96743f9c57/playlist.m3u8?k=7993b09f4e41d72c3a6217e4db5a3aef&t=1797830339"}]},
  {id:"v1001",no:73,name:"北京卫视",group:"卫视频道",logo:"北",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_BEIJING-HQ/G_BEIJING-HQ.m3u8"}]},
  {id:"v1002",no:74,name:"天津卫视",group:"卫视频道",logo:"天",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_TIANJIN-HQ/G_TIANJIN-HQ.m3u8"}]},
  {id:"v1003",no:75,name:"重庆卫视",group:"卫视频道",logo:"重",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_CHONGQING-HQ/G_CHONGQING-HQ.m3u8"}]},
  {id:"v1004",no:76,name:"江苏卫视",group:"卫视频道",logo:"江",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_JIANGSU-HQ/G_JIANGSU-HQ.m3u8"},{label:"备用线路 1",url:"http://8.138.7.223/tv/jsws4k.php"}]},
  {id:"v1005",no:77,name:"安徽卫视",group:"卫视频道",logo:"安",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_ANHUI-HQ/G_ANHUI-HQ.m3u8"}]},
  {id:"v1006",no:78,name:"东南卫视",group:"卫视频道",logo:"东",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_DONGNAN-HQ/G_DONGNAN-HQ.m3u8"}]},
  {id:"v1007",no:79,name:"河南卫视",group:"卫视频道",logo:"河",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HENAN-HQ/G_HENAN-HQ.m3u8"}]},
  {id:"v1008",no:80,name:"湖北卫视",group:"卫视频道",logo:"湖",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_HUBEI-HQ/G_HUBEI-HQ.m3u8"}]},
  {id:"v1009",no:81,name:"广东卫视",group:"卫视频道",logo:"广",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_GUANGDONG-HQ/G_GUANGDONG-HQ.m3u8"}]},
  {id:"v1010",no:82,name:"深圳卫视",group:"卫视频道",logo:"深",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_SHENZHEN-HQ/G_SHENZHEN-HQ.m3u8"}]},
  {id:"v1011",no:83,name:"四川卫视",group:"卫视频道",logo:"四",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_SICHUAN-HQ/G_SICHUAN-HQ.m3u8"}]},
  {id:"v1012",no:84,name:"云南卫视",group:"卫视频道",logo:"云",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_YUNNAN-HQ/G_YUNNAN-HQ.m3u8"}]},
  {id:"v1013",no:85,name:"贵州卫视",group:"卫视频道",logo:"贵",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://qnhi-hls.gzstv.com/livegztv-hi/CH01_hd.m3u8"},{label:"备用线路 1",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_GUIZHOU-HQ/G_GUIZHOU-HQ.m3u8"}]},
  {id:"v1014",no:86,name:"辽宁卫视",group:"卫视频道",logo:"辽",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_LIAONING-HQ/G_LIAONING-HQ.m3u8"}]},
  {id:"v1015",no:87,name:"陕西卫视",group:"卫视频道",logo:"陕",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_SHANXI-HQ/G_SHANXI-HQ.m3u8"}]},
  {id:"v1016",no:88,name:"宁夏卫视",group:"卫视频道",logo:"宁",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_NINGXIA/G_NINGXIA.m3u8"}]},
  {id:"v1017",no:89,name:"青海卫视",group:"卫视频道",logo:"青",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_QINGHAI/G_QINGHAI.m3u8"}]},
  {id:"v1018",no:90,name:"新疆卫视",group:"卫视频道",logo:"新",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_XINJIANG/G_XINJIANG.m3u8"}]},
  {id:"v1019",no:91,name:"厦门卫视",group:"卫视频道",logo:"厦",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_XIAMEN/G_XIAMEN.m3u8"}]},
  {id:"v1020",no:92,name:"兵团卫视",group:"卫视频道",logo:"兵",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"http://shangyan-livod-cdn.cmsrict.com/gitv_live/G_BINGTUAN/G_BINGTUAN.m3u8"}]},
  {id:"v1021",no:93,name:"三沙卫视",group:"卫视频道",logo:"三",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://livessws.hnntv.cn/live/ssws_260111hnntv.m3u8"}]},
  {id:"v1022",no:94,name:"延边卫视",group:"卫视频道",logo:"延",color:"#1F618D",epg:EPG_NEWS,net:true,sources:[{label:"官方直播源",url:"https://stream2.jlntv.cn/jlyb/sd/live.m3u8"}]},
];var LIVE_MISSING = ["ABN 中国", "CCTV+ 1", "CGTN Spanish", "CGTN 商业", "CGTN 法语", "CGTN 纪录", "CGTN 阿语", "KIX 频道", "中国旅游", "兴隆综合", "发现中国", "天使卫视", "宠物俱乐部", "港台电视 31", "潮州公共频道", "美善人生台", "荣昌综合", "靖江新闻綜合"];
/* 仓自带直播源：lives 的 url 通常是「频道名,地址」的 txt 清单，拉下来解析并入 LIVE_CHANNELS */
var WH_LIVE_CH_CACHE = 'kh_wh_live_channels';
function khWhLiveMerge(list) {
  for (var i = LIVE_CHANNELS.length - 1; i >= 0; i--) {
    if (LIVE_CHANNELS[i] && LIVE_CHANNELS[i].whLive) LIVE_CHANNELS.splice(i, 1);
  }
  if (!Array.isArray(list) || !list.length) return 0;
  var n = 0;
  for (var j = 0; j < list.length && n < 200; j++) {
    var c = list[j];
    if (!c || !/^https?:\/\//i.test(String(c.url || ''))) continue;
    var nm = String(c.name || ('仓直播' + (n + 1))).trim().slice(0, 24);
    LIVE_CHANNELS.push({
      id: 'whlv' + (n + 1), no: LIVE_CHANNELS.length + 1, name: nm,
      group: String(c.group || '仓直播').trim().slice(0, 18),
      logo: nm.slice(0, 1), color: '#25A36F', epg: '仓直播', net: true,
      whLive: 1, whName: String(c.whName || ''),
      sources: [{ label: '仓直播源', url: String(c.url).slice(0, 500) }]
    });
    n++;
  }
  return n;
}
function parseLiveTxt(txt, whInfo) {
  var out = [], group = '仓直播';
  var lines = String(txt || '').split(/\r?\n/);
  for (var i = 0; i < lines.length && out.length < 120; i++) {
    var line = lines[i].trim();
    if (!line || line.charAt(0) === '#') continue;
    if (/,#genre#$/i.test(line)) { group = line.split(',')[0].trim().slice(0, 16) || group; continue; }
    var m = line.match(/^([^,]+),(\s*https?:\/\/.+)$/i);
    if (!m) continue;
    out.push({ name: m[1].trim().slice(0, 24), url: m[2].trim().slice(0, 500), group: (whInfo.whName ? whInfo.whName + ' · ' : '') + group, whName: whInfo.whName || '' });
  }
  return out;
}
/* 1.7.166 社区直播源 iptv.clbug.com 接入：
   源站 19 个分类共 400+ 条，30% 已死，中枢 /api/live/clbug 会先探活再返回。
   这里只做「并进现有直播面板」：同名频道并成备用线路，新频道按源站分组追加，
   这样切台、收藏、EPG 那套逻辑一行都不用改。 */
var CLBUG_CACHE = 'kh_live_all_v1';
var CLBUG_TTL = 30 * 60 * 1000;   /* 1.7.176b：与中枢探活缓存同频；6 小时会把已换掉的死源继续留在客户端 */
function khClbugKey(n) { return String(n || '').replace(/[\s·\-—_()（）]/g, '').toLowerCase(); }
/* 源站写「CCTV13」，本地叫「CCTV-13 新闻」；只做全等匹配会多出一堆重复频道。
   名字规范化后互相包含（≥3 字）就算同一个台。 */
function khClbugSame(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  var s = a.length > b.length ? b : a, l = a.length > b.length ? a : b;
  return s.length >= 3 && l.indexOf(s) === 0;
}
function khClbugFind(map, key) {
  if (map[key]) return map[key];
  for (var k in map) {
    if (Object.prototype.hasOwnProperty.call(map, k) && khClbugSame(k, key)) return map[k];
  }
  return null;
}
function khCleanLiveUrl(u) {
  var t = String(u || '').trim();
  if (!t) return '';
  var h = t.indexOf('#http');
  if (h >= 0) t = (h === 0) ? t.slice(1) : (t.slice(0, h).indexOf('.m3u8') >= 0 ? t.slice(0, h) : t.slice(h + 1));
  var d = t.indexOf('$');
  if (d > 0) t = t.slice(0, d);
  if (t.indexOf('//') === 0) t = 'https:' + t;
  if (!/^https?:\/\//i.test(t)) return '';
  if (!/\.m3u8(\?|$)/i.test(t) && !/\.mp4(\?|$)/i.test(t)) return '';
  return t;
}
function khLiveCctvNum(s) { var m = String(s || '').match(/CCTV[-_ ]?(\d{1,2})/i); return m ? m[1] : ''; }
function khLiveUrlMatches(name, url) {
  var want = khLiveCctvNum(name); if (!want) return true;
  var got = khLiveCctvNum(String(url || '').replace(/cctv[_-]?(\d{1,2})/ig, 'cctv-$1'));
  return !got || got === want;
}
/* 1.7.204：直播数据源里混着三类脏条目，统一合并在入口清掉 —— 中枢 /api/live/all 与随包
   kh-live-seed.json 都走这里，一处生效双端一致：
   ① m3u 注释/广告行被当频道名：公众号【xx】、qq群【xxx】、szyyds.cn、更新于、26年6月26日
   ② 点播回放混进直播：世界杯…全场回放（xx解说）、名字带 02:35 时长的节目名、超长节目名
   ③ 画质与备注后缀粘在名字上：(600p)、[Not 24/7]
   实测不清理时桌面端会到 590 个频道，其中「影视剧场」210 个里大半是回放节目，客户点开
   直播看到的是录像，体验直接崩。 */
function khLiveNameClean(s) {
  return String(s || '')
    .replace(/\[\s*(Not\s*24\/?7|Geo-?blocked|Multi-?subs?(itles)?|720p|1080p|576p|480p|4K)\s*\]/gi, '')
    .replace(/\((?:480|576|600|720|1080|2160)p\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
function khLiveNameBad(s) {
  var t = String(s || '').trim();
  if (t.length < 2) return true;
  if (/公众号|qq\s*群|QQ\s*群|微信群|加群|交流群|永不失联|更新于|更新时间|请关注|扫码|备用站/i.test(t)) return true;
  if (/^https?:\/\//i.test(t)) return true;
  if (/\.(com|cn|net|cc|top|xyz|org|vip|me)\b/i.test(t)) return true;
  if (/^[\d\s\-_.·|,#]+$/.test(t)) return true;
  if (/Mozilla|AppleWebKit|Gecko|Chrome\/\d|like Gecko|Windows NT/i.test(t)) return true;
  if (/回放|录像|重播|集锦|纯享|花絮|预告|精彩片段|赛事回顾|录播|超清回看|完整版/i.test(t)) return true;
  if (t.length > 20) return true;          /* 直播频道名一般很短，超长多是节目名 */
  if (/\d{2}:\d{2}/.test(t)) return true;  /* 名字里带时长，基本是回放 */
  return false;
}
/* 分组口径归一：数据源里分组名有中英/近义多种写法，统一落到渲染层认识的几个组 */
function khLiveGroupOf(g) {
  var s = String(g || '').trim();
  var ok = { '央视频道': 1, '卫视频道': 1, '中国港澳台地区': 1, '体育竞技': 1, '新闻资讯': 1, '影视剧场': 1, '少儿动画': 1, '纪录科教': 1, '音乐娱乐': 1, '财经生活': 1, '网络直播': 1 };
  if (ok[s]) return s;
  if (/央视|cctv/i.test(s)) return '央视频道';
  if (/卫视/.test(s)) return '卫视频道';
  if (/港澳|台湾|香港|澳门/.test(s)) return '中国港澳台地区';
  if (/体育/.test(s)) return '体育竞技';
  if (/新闻/.test(s)) return '新闻资讯';
  if (/影视|剧场|电影/.test(s)) return '影视剧场';
  if (/少儿|动画|卡通/.test(s)) return '少儿动画';
  if (/纪录|科教|纪实/.test(s)) return '纪录科教';
  if (/音乐|娱乐/.test(s)) return '音乐娱乐';
  if (/财经|生活/.test(s)) return '财经生活';
  return '网络直播';
}
function khClbugMerge(list) {
  var i, n = 0;
  for (i = LIVE_CHANNELS.length - 1; i >= 0; i--) {
    if (LIVE_CHANNELS[i] && LIVE_CHANNELS[i].clbug) LIVE_CHANNELS.splice(i, 1);
  }
  if (!Array.isArray(list) || !list.length) return 0;
  var map = {};
  for (i = 0; i < LIVE_CHANNELS.length; i++) {
    var k = khClbugKey(LIVE_CHANNELS[i].name);
    if (k && !map[k]) map[k] = LIVE_CHANNELS[i];
  }
  for (var j = 0; j < list.length; j++) {
    var c = list[j];
    if (!c || !Array.isArray(c.urls) || !c.urls.length) continue;
    var cname = khLiveNameClean(c.name);
    if (khLiveNameBad(cname)) continue;
    var cu = [];
    for (var cq = 0; cq < c.urls.length; cq++) {
      var cu1 = khCleanLiveUrl(c.urls[cq]);
      if (cu1 && !khLiveUrlMatches(cname, cu1)) continue;
      if (cu1 && cu.indexOf(cu1) < 0) cu.push(cu1);
    }
    if (!cu.length) continue;
    var hit = khClbugFind(map, khClbugKey(cname));
    if (hit) {
      hit.sources = hit.sources || [];
      /* 1.7.176b：内置源是写死的旧地址，多数已死/极慢；中枢探活后的源必须排在前面试播，
         旧逻辑追加在后面，客户端会先在死源上逐个等超时，表现就是「所有直播都打不开」。 */
      var lead = [];
      for (var u = 0; u < cu.length && lead.length < 5; u++) {
        if (!khLiveUrlMatches(hit.name, cu[u])) continue;
        var dup0 = false;
        for (var s0 = 0; s0 < hit.sources.length; s0++) if (hit.sources[s0].url === cu[u]) { dup0 = true; break; }
        for (var l0 = 0; l0 < lead.length; l0++) if (lead[l0].url === cu[u]) { dup0 = true; break; }
        if (!dup0) lead.push({ label: '实时源 ' + (lead.length + 1), url: cu[u], live: 1, third: 1 });
      }
      /* 1.7.176d：内置表已逐台核对过身份的频道（id 以 v 开头），保留官方源排第一；
         第三方清单只做兜底追加，避免旧清单的串台地址盖掉正确官方源。 */
      if (/^v\d+$/.test(String(hit.id || ''))) hit.sources = hit.sources.concat(lead).slice(0, 5);
      else if (lead.length) hit.sources = lead.concat(hit.sources).slice(0, 5);
      continue;
    }
    var grp = khLiveGroupOf(c.group);
    LIVE_CHANNELS.push({
      id: 'cb' + (j + 1), no: LIVE_CHANNELS.length + 1,
      name: cname.slice(0, 24), group: grp,
      logo: cname.slice(0, 1), color: '#B45309',
      epg: 'CLBUG', net: true, clbug: 1,
      sources: cu.slice(0, 3).map(function (x, k) { return { label: 'CLBUG 源' + (k + 1), url: x, third: 1 }; })
    });
    map[khClbugKey(cname)] = LIVE_CHANNELS[LIVE_CHANNELS.length - 1];
    n++;
  }
  return n;
}
function khSyncClbug(done) {
  var c = null;
  try { c = getStore(CLBUG_CACHE, null); } catch (e) {}
  if (c && Array.isArray(c.list) && c.list.length) { try { khClbugMerge(c.list); } catch (e) {} }
  if (c && c.at && Date.now() - c.at < CLBUG_TTL) { if (done) done(0); return; }
  var base = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
  if (!base || typeof fetch !== 'function') { if (done) done(0); return; }
  fetch(base + '/api/live/all').then(function (r) { return r.json(); }).then(function (j) {
    if (!j || !j.ok || !Array.isArray(j.channels) || !j.channels.length) { if (done) done(0); return; }
    try { setStore(CLBUG_CACHE, { at: Date.now(), list: j.channels }); } catch (e) {}
    var n = 0;
    try { n = khClbugMerge(j.channels); } catch (e) {}
    if (done) done(n);
  }).catch(function () { if (done) done(0); });
}
function khSyncWhLives(done) {
  var cache = getStore(WH_LIVE_CH_CACHE, null);
  khWhLiveMerge(cache || []);
  var lm = getStore(WH_LIVES_KEY, null) || {}, jobs = [];
  for (var k in lm) {
    if (!Object.prototype.hasOwnProperty.call(lm, k) || !Array.isArray(lm[k])) continue;
    for (var i = 0; i < lm[k].length && i < 20; i++) jobs.push(lm[k][i]);
  }
  if (!jobs.length) { if (done) done(0); return; }
  var idx = 0, res = [], busy = 0;
  function next() {
    while (busy < 3 && idx < jobs.length) {
      (function (job) {
        busy++;
        var p = (typeof window !== 'undefined' && window.KH_SRC && KH_SRC.getText)
          ? KH_SRC.getText(job.url).then(function (t) { return parseLiveTxt(t, job); }).catch(function () { return []; })
          : Promise.resolve([]);
        p.then(function (list) {
          for (var q = 0; q < list.length; q++) res.push(list[q]);
          busy--;
          next();
        });
      })(jobs[idx++]);
    }
    if (idx >= jobs.length && busy === 0) {
      setStore(WH_LIVE_CH_CACHE, res);
      var n = khWhLiveMerge(res);
      if (done) done(n);
    }
  }
  next();
}
/* 1.7.202：这两个函数以前直接读 LIVE_CHANNELS[i].sources.length。
   一旦有频道缺 sources（中枢同步回来的频道、用户配置残缺、商店变体清空后的残留），
   就会抛 TypeError 把整个直播页渲染打断成空白 —— 客户看到的就是「直播没有内容」。
   现在逐条防御：缺字段按 0 计，宁可少算一条线路，也不能让整页白掉。 */
function khSrcCount(){ var n=0; for(var i=0;i<LIVE_CHANNELS.length;i++){ var c=LIVE_CHANNELS[i]; n += (c && c.sources && c.sources.length) ? c.sources.length : 0; } return n; }
function khMultiCount(){ var n=0; for(var i=0;i<LIVE_CHANNELS.length;i++){ var c=LIVE_CHANNELS[i]; if(c && c.sources && c.sources.length>1) n++; } return n; }
function khLiveGroups(){ var out=[], seen={}; for(var i=0;i<LIVE_CHANNELS.length;i++){ var g=LIVE_CHANNELS[i].group; if(!seen[g]){ seen[g]=1; out.push(g); } } return out; }
var LIVE_GROUPS = ["全部", "央视频道", "卫视频道", "中国港澳台地区", "体育竞技", "新闻资讯", "影视剧场", "少儿动画", "纪录科教", "音乐娱乐", "财经生活", "网络直播", "我添加的", "已收藏"];

function epgFor(ch, d){
  /* 1.7.166 有央视真实节目单时用真实当前/下一档；没拉到或非央视台继续用内置参考表 */
  try {
    var real = khEpgReal(ch);
    if (real && real.now) {
      return { now: real.now, next: real.next || '—', pct: typeof real.pct === 'number' ? real.pct : 0, real: true };
    }
  } catch (e) {}
  var pool = ch.epg && ch.epg.length ? ch.epg : EPG_NEWS;
  var mins = d.getHours() * 60 + d.getMinutes();
  var slot = Math.floor(mins / 30);
  var i = ((slot + ch.no * 3) % pool.length + pool.length) % pool.length;
  return {now:pool[i], next:pool[(i + 1) % pool.length], pct:((mins % 30) / 30) * 100};
}
/* 真实 EPG：内存 + 当天 localStorage。只存当前/下一档，避免几十个台把存储撑大。 */
var KH_EPG_MEM = null, KH_EPG_PENDING = {};
function khEpgDay() { var d = new Date(); return d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0'); }
function khEpgStore() {
  if (KH_EPG_MEM) return KH_EPG_MEM;
  try {
    var s = getStore('kh_epg_v1', null);
    if (s && s.date === khEpgDay() && s.items) { KH_EPG_MEM = s.items; return KH_EPG_MEM; }
  } catch (e) {}
  KH_EPG_MEM = {};
  return KH_EPG_MEM;
}
function khEpgKey(name) { return String(name || '').replace(/[\s·\-—_()（）]/g, '').toLowerCase(); }
function khEpgCctvId(name) {
  var s = String(name || '').toUpperCase();
  if (!/CCTV|中央/.test(s)) return '';
  if (/5\s*\+/.test(s)) return 'cctv5plus';
  var m = s.match(/(\d{1,2})/);
  if (!m) return '';
  var n = Number(m[1]);
  return (n >= 1 && n <= 17) ? ('cctv' + n) : '';
}
function khEpgReal(ch) {
  if (!ch || !ch.name) return null;
  var it = khEpgStore()[khEpgKey(ch.name)];
  if (!it || !it.now) return null;
  /* 缓存的是拉取时刻的时间戳，跨档后即使没刷新也别继续显示旧档：超过 90 分钟视为过期 */
  if (it.at && Date.now() - it.at > 90 * 60 * 1000) return null;
  return it;
}
function khEnsureEpg(ch) {
  if (!ch || !ch.name) return;
  /* 央视走 c=，卫视/其它台直接传名字，由中枢决定有没有适配器；不支持会快速返回 */
  var cctv = khEpgCctvId(ch.name);
  var key = khEpgKey(ch.name);
  var cached = khEpgStore()[key];
  if (cached && cached.now && Date.now() - cached.at < 10 * 60 * 1000) return;
  if (KH_EPG_PENDING[key]) return;
  var base = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
  if (!base || typeof fetch !== 'function') return;
  KH_EPG_PENDING[key] = 1;
  var qs = cctv ? ('c=' + encodeURIComponent(cctv)) : ('name=' + encodeURIComponent(ch.name));
  fetch(base + '/api/epg?' + qs).then(function (r) { return r.json(); }).then(function (j) {
    delete KH_EPG_PENDING[key];
    if (!j || !j.ok || !j.now) return;
    var items = khEpgStore();
    items[key] = {
      at: Date.now(),
      now: j.now.title, next: j.next ? j.next.title : '',
      pct: j.now.pct || 0, channel: j.channel || ''
    };
    try { setStore('kh_epg_v1', { date: khEpgDay(), items: items }); } catch (e) {}
    /* 正在看这个台：直接刷新播放条；频道列表下次打开时自然读到缓存 */
    try {
      if (state.movie && state.movie.live && state.movie.channel &&
          khEpgKey(state.movie.channel.name) === key && typeof updateLiveBar === 'function') {
        updateLiveBar(state.movie.channel);
      }
    } catch (e) {}
  }).catch(function () { delete KH_EPG_PENDING[key]; });
}
function getLive(){
  var v = getStore('kh_live', []);
  if(!Array.isArray(v)){ setStore('kh_live', []); return []; }
  var out = [];
  for(var i=0;i<v.length;i++){
    var s = v[i];
    if(s && typeof s.name === 'string' && typeof s.url === 'string' && /^https?:\/\//i.test(s.url)){
      out.push({name:s.name.slice(0,20), url:s.url, group:typeof s.group === 'string' ? s.group.slice(0,12) : '我添加的'});
    }
  }
  return out;
}
function getLiveFav(){ return strArray('kh_livefav'); }
function normalizeStreamUrl(raw){
  var u = String(raw || '').trim();
  if(!u) return '';
  if(!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try{
    var p = new URL(u);
    if(p.protocol !== 'http:' && p.protocol !== 'https:') return '';
    if(!p.hostname) return '';
    return p.href;
  }catch(e){ return ''; }
}

/* ---------------- 直播源自动检测 · 自动优化 · 云端自动更新 ----------------
   1) 每次播放都是一次真机体检：失败自动降权、成功自动提权（kh_src_health_v1）；
   2) 起播按健康分排序，已知坏源排到最后，不再从死链开始（rankSources）；
   3) 源清单可由云端下发覆盖内置 LIVE_CHANNELS，启动 + 每 10 分钟自动刷新，
      修源后无需重装 HAP；离线时回落到上次成功覆盖 + 随包基线。            */
var SRC_HEALTH_KEY = 'kh_src_health_v1';
var SRC_OVERRIDE_KEY = 'kh_src_override_v1';
var SRC_META_KEY = 'kh_src_meta_v1';

function srcHealth(){
  var h = getStore(SRC_HEALTH_KEY, {});
  return (h && typeof h === 'object') ? h : {};
}
function markSrc(url, ok){
  if(!url || typeof url !== 'string') return;
  var h = srcHealth();
  var r = h[url] || {ok:0, fail:0};
  var now = Date.now();
  if(ok){
    r.ok = Math.min(999, (r.ok || 0) + 1); r.fail = 0; r.ban = 0; r.last = now;
  } else {
    r.fail = Math.min(999, (r.fail || 0) + 1);
    issuePush('源', '片源加载失败（连续 ' + r.fail + ' 次）：' + String(url).slice(0, 90), {url:url});
    if(r.fail >= 2) r.ban = now;          // 连败 2 次进入 30 分钟降权冷却
    r.last = now;
  }
  h[url] = r;
  var keys = Object.keys(h);
  if(keys.length > 400){
    keys.sort(function(a,b){ return (h[a].last || 0) - (h[b].last || 0); });
    for(var i=0;i<keys.length-300;i++) delete h[keys[i]];
  }
  setStore(SRC_HEALTH_KEY, h);
}
function srcHealthStat(){
  var h = srcHealth(), now = Date.now();
  var hub = hubHealth(), hubAt = Number(hub.at) || 0;
  var hubLive = hubAt && (now - hubAt) < 6 * 3600000;   // 中枢报告 6 小时内有效
  var urls = {}, k;
  for(k in h){ if(Object.prototype.hasOwnProperty.call(h,k)) urls[k] = 1; }
  if(hubLive){ for(k in hub.urls){ if(Object.prototype.hasOwnProperty.call(hub.urls,k)) urls[k] = 1; } }
  var good = 0, bad = 0, unknown = 0;
  for(k in urls){
    if(!Object.prototype.hasOwnProperty.call(urls,k)) continue;
    var r = h[k] || {};
    var banned = r.ban && (now - r.ban) < 1800000;
    var hr = hubLive ? hub.urls[k] : null;
    if(banned){ bad++; continue; }
    if(hr && hr.ok){ good++; continue; }                 // 中枢实测能播，比本地"没播过"可信
    if(r.ok > 0){ good++; continue; }
    if(hr && !hr.ok){ bad++; continue; }                 // 刚测过播不了
    unknown++;
  }
  return {good:good, bad:bad, unknown:unknown, hubAt:hubAt, hubLive:!!hubLive};
}
function rankSources(ch){
  var srcs = (ch && ch.sources) ? ch.sources.slice() : [];
  var iqFresh = '';
  if(ch && ch.iqilu){
    try{ var iqC = getStore('kh_iqilu_live', {}) || {}; var iqR = iqC[ch.name]; if(iqR && iqR.url && (Date.now() - Number(iqR.at || 0)) < 20 * 60 * 1000) iqFresh = iqR.url; }catch(eIQ){}
  }
  if(srcs.length < 2) return srcs;
  var h = srcHealth(), now = Date.now(), arr = [];
  var hub = hubHealth(), hubLive = hub.at && (now - Number(hub.at)) < 6 * 3600000;
  for(var i=0;i<srcs.length;i++){
    var r = h[srcs[i].url] || {};
    var banned = r.ban && (now - r.ban) < 1800000;
    var sc = banned ? -1000 : (r.ok || 0) * 10 - (r.fail || 0) * 3;
    if (srcs[i].third) sc -= 200;  /* 第三方聚合源只做兜底，不能压过内置官方源，避免串台/4:2:2 */
    if(iqFresh && srcs[i].url === iqFresh) sc += 500;
    /* 中枢刚测过的结果参与排序：能播 +8，播不了 -60（不足以压过"本地多次成功"，
       但足以把冷启动时的死链排到最后，避免从 0 路开始一条条试）。 */
    if(hubLive){
      var hr = hub.urls[srcs[i].url];
      if(hr){ sc += hr.ok ? 8 : -60; if(hr.ok && hr.ms) sc += Math.max(-3, (3000 - Math.min(3000, hr.ms)) / 1000); }
    }
    arr.push({s:srcs[i], i:i, sc:sc, tier:(banned || srcs[i].third) ? 1 : 0});
  }
  /* 1.7.187：内置/官方源（非 third、未禁用）永远先于第三方兜底源尝试。
     只看分数时，历史播过多次的第三方源会靠 ok*10 把 -200 惩罚抵消，冷启动又顶到第 0 路；
     分档后 third 源只在内置源不可用（禁用）或不存在时才排前面。 */
  arr.sort(function(a,b){ return (a.tier - b.tier) || (b.sc - a.sc) || (a.i - b.i); });
  var out = [];
  for(var j=0;j<arr.length;j++) out.push(arr[j].s);
  return out;
}
/* ---------------- 1.7.169 直播冷启动竞速 ----------------
   rankSources 只会用「本地播过的记录」和「中枢 6 小时内的实测」排序；
   客户新装设备/刚换网络时两边都空，这时固定从第 0 路起，撞上死链要等看门狗
   十几秒才换源（客户体验就是"点了没反应"）。
   这里补一次实时竞速：3 路源同时探首字节，谁先响应谁先播；结果缓存 5 分钟。
   只在"确实没有可用记录"时才探，避免每次切台都多发 3 个请求。 */
var KH_LIVE_RANK_CACHE = {};
function khLiveRank(ch, cb){
  if(!ch || !ch.sources || ch.sources.length < 2){ cb(null); return; }
  var hit = KH_LIVE_RANK_CACHE[ch.id];
  if(hit && (Date.now() - hit.at) < 300000){ cb(hit.order && hit.order.length ? hit.order : null); return; }
  var h = srcHealth(), now = Date.now(), hub = hubHealth();
  var hubLive = hub.at && (now - hub.at) < 6 * 3600000;
  var need = false;
  for(var i = 0; i < ch.sources.length; i++){
    var u0 = ch.sources[i].url;
    var r0 = h[u0] || {};
    var hubOk = hubLive && hub.urls[u0] && hub.urls[u0].ok;
    if(!(r0.ok > 0) && !hubOk){ need = true; break; }
  }
  if(!need){ cb(null); return; }
  /* 1.7.188：冷启动竞速只允许内置/官方源（非 third）参与，避免更快的旧第三方线把官方源顶回第 2 路。 */
  var pool = ch.sources.filter(function(s){ return s && !s.third; });
  if(!pool.length) pool = ch.sources;
  var list = pool.slice(0, 3).map(function(s){ return s.url; });
  var left = list.length, done = false, score = [];
  function finish(){
    if(done) return;
    done = true;
    score.sort(function(a, b){ return (a.ok === b.ok) ? (a.ms - b.ms) : (a.ok ? -1 : 1); });
    var order = [];
    for(var j = 0; j < score.length; j++){ if(score[j].ok) order.push(score[j].u); }
    KH_LIVE_RANK_CACHE[ch.id] = { at: Date.now(), order: order };
    cb(order.length ? order : null);
  }
  list.forEach(function(u){
    var ctl = null, to = null, t0 = Date.now();
    var stop = function(ok){
      if(done) return;
      score.push({ u: u, ok: ok, ms: Date.now() - t0 });
      if(--left <= 0) finish();
    };
    try{
      ctl = new AbortController();
      to = setTimeout(function(){ try{ ctl.abort(); }catch(e){} stop(false); }, 1600);
      fetch(u, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }).then(function(){
        clearTimeout(to); stop(true);
      }).catch(function(){ clearTimeout(to); stop(false); });
    }catch(e){ stop(false); }
  });
  setTimeout(finish, 1700);
}

function srcMeta(){
  var m = getStore(SRC_META_KEY, {});
  return (m && typeof m === 'object') ? m : {};
}
/* ---------------- 中枢实探测结果（kh_src_hub_v1）----------------
   设备自己只能记"播过没有"，冷启动时永远是 0 路。中枢按当前清单真探测后
   把每条线路的 ok/ms/why 下发，设备只管消费；报告超过 6 小时就当没有。 */
var HUB_HEALTH_KEY = 'kh_src_hub_v1';
function hubHealth(){
  var h = getStore(HUB_HEALTH_KEY, {});
  if(!h || typeof h !== 'object' || !h.urls || typeof h.urls !== 'object') return {urls:{}, at:0};
  return h;
}
function applyHubHealth(d){
  if(!d || typeof d !== 'object' || !d.urls || typeof d.urls !== 'object') return 0;
  var at = Number(d.atMs) || 0;
  if(!at){ at = Date.parse(d.at) || 0; }
  if(!at) return 0;
  var urls = {}, n = 0;
  for(var k in d.urls){
    if(!Object.prototype.hasOwnProperty.call(d.urls, k)) continue;
    if(!/^https?:\/\//i.test(k)) continue;
    var r = d.urls[k] || {};
    urls[k] = {ok:!!r.ok, ms:Number(r.ms) || 0, why:String(r.why || '').slice(0, 24), at:at};
    n++;
  }
  if(!n) return 0;
  setStore(HUB_HEALTH_KEY, {at:at, tookMs:Number(d.tookMs) || 0, totals:d.totals || null, urls:urls});
  return n;
}
window.__khApplyHubHealth = function(txt){
  try{
    var d = (typeof txt === 'string') ? JSON.parse(txt) : txt;
    var n = applyHubHealth(d);
    try{ console.log('[源健康] 应用中枢报告 ' + n + ' 条 · ' + (d.at || '')); }catch(e0){}
    if(n > 0 && typeof render === 'function'){ try{ render(); }catch(e){} }
    return String(n);
  }catch(e){ return '0'; }
};
function sourceStatusLine(){
  var m = srcMeta(), st = srcHealthStat();
  var v = m.v ? ('v' + m.v) : '随包基线';
  var t = m.appliedAt ? new Date(m.appliedAt).toLocaleTimeString('zh-CN', {hour12:false}) : '尚未联网更新';
  var hubTxt = st.hubLive
    ? ('中枢实测 ' + new Date(st.hubAt).toLocaleTimeString('zh-CN', {hour12:false}))
    : '中枢未测';
  return '源清单 ' + v + ' · ' + t + ' · 实测可用 ' + st.good + ' 路 / 自动降权 ' + st.bad + ' 路 · ' + hubTxt;
}
/* 只替换已存在频道的 sources，不新增/删除频道：避免缺 epg/color 等渲染字段 */
var SITES_CLOUD_KEY = 'kh_sites_cloud_v1';
/* 云端清单可同时下发内置平台、检索模板与红果直达地址；本地持久化，重启后仍生效。
   校验字段与 URL 协议，避免坏数据把页面打崩。 */
function applySiteData(data, from){
  if(window.KH_STORE) return 0;   /* 商店变体：不接受任何平台清单（含云端下发） */
  if(!data || !Array.isArray(data.sites) || !data.sites.length) return 0;
  var out = [];
  for(var i=0;i<data.sites.length && i<240;i++){
    var x = data.sites[i];
    if(!x || typeof x.name !== 'string' || typeof x.url !== 'string') continue;
    if(!/^https?:\/\//i.test(x.url)) continue;
    var row = {
      name: x.name.slice(0,24), url: x.url.slice(0,512),
      color: (typeof x.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(x.color)) ? x.color : '#3B456B',
      tag: (typeof x.tag === 'string' && x.tag) ? x.tag.slice(0,2) : x.name.slice(0,1),
      cat: (typeof x.cat === 'string' && x.cat) ? x.cat.slice(0,20) : '综合视频'
    };
    if(typeof x.mobile === 'string' && /^https?:\/\//i.test(x.mobile)) row.mobile = x.mobile.slice(0,512);
    if(typeof x.mode === 'string' && PLAT_MODE[x.mode]) row.mode = x.mode;
    out.push(row);
  }
  if(!out.length) return 0;
  BUILTIN_SITES = out;
  if(data.searchTpl && typeof data.searchTpl === 'object' && !Array.isArray(data.searchTpl)){
    SEARCH_TPL = data.searchTpl;
  }
  if(data.quick && typeof data.quick === 'object' && !Array.isArray(data.quick)){
    window.KH_QUICK = data.quick;
  }
  /* 远程收集端点可随云端清单热更新下发。1.7.107 起默认开启外发（仅脱敏摘要），
     用户在问题中心点关闭即停发；没有下发地址时 url 为空、不会盲发。
     1.7.106：客户纯净版也接受清单下发的地址（此前被 KH_UI_CLEAN 挡掉，客户手上连地址都没有，
     只能口头抄一段 URL，实际等于收不到）。注意这里只写「地址」，外发开关仍由
     issueRemoteCfg().enabled 决定，客户版默认 false —— 客户点一下才真的发。 */
  if(issueUrlUsable(data.remoteUrl)){
    ISSUE_REMOTE_DEFAULT = data.remoteUrl.slice(0, 300);
  }
  setStore(SITES_CLOUD_KEY, {v:Number(data.v||0), sites:out,
    searchTpl:data.searchTpl || null, quick:data.quick || null});
  try{ console.log('[自动更新] 平台清单已应用：' + out.length + ' 个 · 来源 ' + (from || '-')); }catch(e){}
  if(typeof state !== 'undefined' && state && !state.movie) render();
  return out.length;
}
function applySourceData(data, from){
  if(window.KH_STORE) return 0;   /* 商店变体：不接受直播/源清单下发 */
  if(!data || typeof data !== 'object' || !Array.isArray(data.channels)) return 0;
  var v = Number(data.v || 0);
  if(!isFinite(v) || v < 0) return 0;
  var cur = srcMeta();
  if(v && cur.v && v <= cur.v && from !== 'local'){
    try{ console.log('[自动更新] 已是最新源清单 v' + cur.v + '（云端 v' + v + '）'); }catch(e){}
    return -1;   // 幂等：不回退旧版
  }
  var map = {};
  for(var i=0;i<LIVE_CHANNELS.length;i++) map[LIVE_CHANNELS[i].id] = i;
  var hit = 0;
  for(var j=0;j<data.channels.length;j++){
    var c = data.channels[j];
    if(!c || typeof c.id !== 'string' || !Array.isArray(c.sources) || !c.sources.length) continue;
    var at = map[c.id];
    if(at === undefined) continue;
    var ss = [];
    for(var k=0;k<c.sources.length && k<6;k++){
      var so = c.sources[k];
      if(so && typeof so.url === 'string' && /^https?:\/\//i.test(so.url)){
        ss.push({label: (typeof so.label === 'string' && so.label) ? so.label.slice(0,24) : ('线路 ' + (k+1)), url:so.url});
      }
    }
    if(!ss.length) continue;
    LIVE_CHANNELS[at].sources = ss;
    hit++;
  }
  var siteHit = applySiteData(data, from);
  if(!hit && !siteHit) return 0;
  setStore(SRC_META_KEY, {v:v, updatedAt:data.updatedAt || '', appliedAt:Date.now(), from:from || '', count:hit});
  setStore(SRC_OVERRIDE_KEY, {v:v, updatedAt:data.updatedAt || '', channels:data.channels});
  try{ console.log('[自动更新] ' + hit + ' 个频道已应用 ' + (v ? 'v'+v : '基线') + ' · 来源 ' + (from || '-')); }catch(e){}
  if(typeof state !== 'undefined' && state && !state.movie) render();
  return hit;
}
function readEmbeddedSources(){
  try{
    var el = document.getElementById('kh-sources');
    if(!el) return;
    var txt = (el.textContent || '').trim();
    if(!txt) return;
    var d = JSON.parse(txt), cur = srcMeta();
    if(!cur.v || (d.v && d.v > cur.v)) applySourceData(d, 'package');
  }catch(e){}
}
/* 原生桥注入入口：云端清单以 JSON 字符串传入，避免脚本转义问题 */
window.__khApplySources = function(txt){
  try{
    var d = (typeof txt === 'string') ? JSON.parse(txt) : txt;
    /* 1.7.160：内容和上一次完全一样就直接返回 —— 不重复应用、不弹「已同步云端清单」。
       这条挂在 visibilitychange 链路上，客户每切一次窗口回来都会走到这里，
       原来必弹一次提示，看起来就像「老是自己在刷新」。 */
    var _sig = null;
    try{ _sig = JSON.stringify(d); }catch(eS){}
    if(_sig && _sig === window.__khSrcSig) return '0';
    window.__khSrcSig = _sig;
    var n = applySourceData(d, 'cloud');
    /* 云端清单里 channels 与 sites 是一起下发的。过去这里只应用 channels，
       平台清单永远停在包内 29 个（服务端已到 144 个），属于热更新断链。 */
    var sn = 0;
    try{ if(d && typeof d === 'object' && Array.isArray(d.sites) && d.sites.length) sn = applySiteData(d, 'cloud'); }catch(e2){}
    if(n > 0 || sn > 0){
      toast('已同步云端清单：' + (n > 0 ? n + ' 个频道' : '') +
        (n > 0 && sn > 0 ? ' · ' : '') + (sn > 0 ? sn + ' 个平台' : ''));
    }
    return String(n);
  }catch(e){
    try{ console.log('[自动更新] 配置解析失败 ' + (e && e.message ? e.message : '')); }catch(e2){}
    return '0';
  }
};
function requestSourceUpdate(){
  try{
    if(window.KaihongBridge && typeof window.KaihongBridge.refreshSources === 'function'){
      window.KaihongBridge.refreshSources();
    } else {
      readEmbeddedSources();
      /* 1.7.191：开鸿真机没有 refreshSources 桥，旧逻辑一律弹「当前为浏览器预览」，
         装在真机上看着像没装好（1.7.190 真机实测复现）。这里按环境说人话：
         真机/桌面端说的是「随包清单 + 中枢自动同步」，只有裸浏览器才提浏览器预览。 */
      if(window.KH_HARMONY || window.KH_DESKTOP || window.KH_DEVICE){
        toast('已检查随包源清单（联网清单由中枢自动同步）');
      } else {
        toast('已检查随包源清单（当前为浏览器预览）');
      }
    }
  }catch(e){ issuePush('清单', '云端清单检查异常：' + (e && e.message ? e.message : '未知错误')); }
}


/* ---------------- 设备自适应 · 版本自动跟进 ----------------
   原生侧注入设备指纹（机型/ABI/开鸿系统/API/屏幕），云端清单下发按档位的调优参数，
   应用据此选择看门狗超时、渲染开销与并发策略；同一 HAP 在 2in1 / 平板 / 开发板 / TV
   上自动匹配，不需要为每种电脑单独发包。版本清单每次联网自动比对，发现新版提示更新。 */
window.KH_DEVICE = null;
window.KH_TUNE = null;
window.KH_RELEASE = null;
/* 离线基线：中枢连不上时，回落到随包内嵌的版本清单，版本行/兼容判定不至于显示「未知」。
   联网后 /api/manifest 下发的清单会覆盖它；基线只用于展示，不据此弹更新横幅。 */
try{
  var _relBase = document.getElementById('kh-release');
  if(_relBase && !window.KH_RELEASE){
    var _rb = JSON.parse(_relBase.textContent || 'null');
    if(_rb && _rb.latest) window.KH_RELEASE = _rb;
  }
}catch(e){}
var KH_DEFAULT_TUNE = {
  low:  {watchdogMs:9000, concurrency:2, lazyPx:1000, columns:2, label:'低配'},
  mid:  {watchdogMs:7500, concurrency:4, lazyPx:1800, columns:3, label:'标准'},
  high: {watchdogMs:6500, concurrency:6, lazyPx:2600, columns:4, label:'高配'}
};
function khTune(){ return window.KH_TUNE || KH_DEFAULT_TUNE.mid; }
function khDeviceLine(){
  var d = window.KH_DEVICE;
  if(!d) return '设备信息由真机原生侧注入（当前为浏览器预览）';
  var r = window.KH_RELEASE && window.KH_RELEASE.latest;
  return d.tier + '档 · ' + d.screenW + '×' + d.screenH + ' · API' + d.apiVersion +
         ' · v' + d.appVersion + (r ? ' / 云端 v' + r.versionName : '');
}
window.__khSetDeviceProfile = function(p){
  try{
    if(!p || typeof p !== 'object') return;
    window.KH_DEVICE = p;
    var tier = (p.tier === 'low' || p.tier === 'high') ? p.tier : 'mid';
    window.KH_TUNE = KH_DEFAULT_TUNE[tier];
    try{ document.body.setAttribute('data-tier', tier); }catch(e){}
    try{
      if(!document.getElementById('khTierStyle')){
        var st = document.createElement('style'); st.id = 'khTierStyle';
        st.textContent = 'body[data-tier="low"] *{animation:none!important;transition:none!important;' +
          'box-shadow:none!important;text-shadow:none!important}';
        document.head.appendChild(st);
      }
    }catch(e){}
    try{ console.log('[设备适配] ' + (p.marketName || p.model) + ' / ' + (p.osFullName || '') +
      ' / API' + p.apiVersion + ' / ' + window.KH_TUNE.label + '档 / ' + p.screenW + 'x' + p.screenH); }catch(e){}
    if(typeof render === 'function') render();
  }catch(e){}
};
/* ---- 自动升级安装：原生 AutoUpdater 回传状态，页面只负责呈现 ---- */
window.KH_UPGRADE = null;
/* 差分更新（#67）：清单 latest.delta 为可选增量包数组 [{from,to,url,sha256,size}]。
   这里只做版本匹配与可用性标注；增量包的生成与合并属发布/原生链路，
   在发布端尚未产出可校验增量包前，安装动作仍走整包兜底，不假装已支持增量。 */
function khMatchDelta(latest, curCode){
  try{
    var deltas = latest && latest.delta;
    if(!Array.isArray(deltas) || !deltas.length) return null;
    curCode = Number(curCode) || 0;
    for(var i=0;i<deltas.length;i++){
      var d = deltas[i];
      if(d && Number(d.from) === curCode && Number(d.to) === Number(latest.versionCode) && d.url) return d;
    }
  }catch(e){}
  return null;
}
/* ---- 升级阶段状态机 / 失败归类 / 预检 / 差分选路（#104/#105）----
   阶段枚举：check 检查中 · download 下载中 · verify 校验中 · install 安装中 · done 已完成 · failed 失败。
   二进制断点续传与差分包合并属原生/发布端链路；前端只做阶段呈现、失败归类、安装前预检与失败回退下载页，
   不在网页层假装可直接续传安装包。 */
var KH_UPGRADE_STAGES = {check:'检查中',download:'下载中',verify:'校验中',install:'安装中',done:'已完成',failed:'失败',notice:'提示'};
function khUpgradeFailKind(err){
  var s = String(err == null ? '' : (err.message || err));
  if(/取消|cancel/i.test(s)) return 'cancel';
  if(/占用|locked|in use|正在运行|忙/i.test(s)) return 'locked';
  if(/校验|sha256|hash|完整性|体积|损坏|corrupt/i.test(s)) return 'verify';
  if(/版本|降级|downgrade|旧版/i.test(s)) return 'version';
  if(/空间|磁盘|disk|不足/i.test(s)) return 'disk';
  if(/失败|错误|超时|timeout|network|fetch|连接|网络|502|503/i.test(s)) return 'network';
  return 'unknown';
}
function khUpgradeTelemetry(stage, extra){
  try{ var _x = window.KH_EXTRAS; if(_x && typeof _x.tel === 'function') _x.tel(stage, extra); }catch(e){}
}
/* 下载进度轮询（#115）：download/verify 阶段每秒读一次服务端进度，把百分比并入状态条；
   本地已有安装包或走系统安装器时进度为 0，不显示假百分比。 */
var _khUpProgTimer = null;
function khUpgradeStopProgress(){ if(_khUpProgTimer){ clearInterval(_khUpProgTimer); _khUpProgTimer = null; } }
function khUpgradePollProgress(){
  if(_khUpProgTimer) return;
  _khUpProgTimer = setInterval(function(){
    fetch('/api/update/progress', { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      if(!d || !d.ok) return;
      var u = window.KH_UPGRADE || {};
      if(u.stage === 'download' || u.stage === 'verify'){
        window.KH_UPGRADE = Object.assign({}, u, { percent: d.percent, received: d.received, total: d.total });
        khUpgradePaint();
      }
    }).catch(function(){});
  }, 1000);
}
function khUpgradeSetStage(stage, message, extra){
  try{
    var u = window.KH_UPGRADE || {};
    window.KH_UPGRADE = Object.assign({}, u, {stage:stage, message:String(message || ''), at:Date.now()}, extra || {});
    if(stage === 'download' || stage === 'verify'){ khUpgradePollProgress(); }
    else { khUpgradeStopProgress(); }
    if(stage === 'done'){ khNotifyPush('更新完成', String(message || '新版本安装向导已启动')); }
    khUpgradePaint();
    if(stage === 'failed'){
      var kind = khUpgradeFailKind(message);
      issuePush('升级', '[' + kind + '] ' + message);
      khUpgradeTelemetry('failed', Object.assign({ok:false, failKind:kind}, extra || {}));
    } else {
      khUpgradeTelemetry(stage, Object.assign({ok:true}, extra || {}));
    }
  }catch(e){}
}
/* 比对用的当前版本号：dev 变体的清单 versionCode 固定比客户渠道高 100，
   直接拿设备码去比会永远判成「已是最新」，dev 端收不到更新。
   有注入码且设备码不低于注入码时以注入码为准，其余情况退回设备码。 */
function khCurCode(){
  var dev = Number(window.KH_DEVICE && window.KH_DEVICE.appCode) || 0;
  var inj = (typeof KH_APP_CODE !== 'undefined') ? (Number(KH_APP_CODE) || 0) : 0;
  if(inj > 0 && dev >= inj) return inj;
  return dev || inj;
}
/* 安装前预检：降级保护 / 系统 API 兼容 / 磁盘空间。回滚安装由调用方显式 rollback 标记，跳过降级保护。 */
function khUpgradePrecheck(latest, opts){
  opts = opts || {};
  var cur = khCurCode();
  var tgt = Number(latest && latest.versionCode) || 0;
  if(!opts.rollback && tgt > 0 && cur > 0 && tgt < cur){
    return {ok:false, kind:'version', reason:'目标版本 v' + (latest && latest.versionName) + ' 低于当前版本，已拦截降级（如需回滚请走归档回滚）'};
  }
  var dev = window.KH_DEVICE;
  if(dev && latest && latest.minApi && Number(dev.apiVersion) > 0 && Number(dev.apiVersion) < Number(latest.minApi)){
    return {ok:false, kind:'version', reason:'当前系统 API ' + dev.apiVersion + ' 低于要求 API ' + latest.minApi + '，请先升级系统再安装'};
  }
  var ei = window.KH_ENV_INFO;
  var FREE_MIN = 200 * 1024 * 1024;
  if(ei && typeof ei.diskFreeBytes === 'number' && ei.diskFreeBytes >= 0 && ei.diskFreeBytes < FREE_MIN){
    return {ok:false, kind:'disk', reason:'磁盘空间不足：剩余约 ' + Math.round(ei.diskFreeBytes/1024/1024) + 'MB，安装包至少需 200MB 可用空间'};
  }
  return {ok:true};
}
/* 差分优先、整包兜底：命中可校验增量包走 delta，否则回退整包地址；增量包生成仍属发布端。 */
function khUpgradePickUrl(latest){
  var cur = khCurCode();
  var delta = khMatchDelta(latest, cur);
  if(delta && delta.url) return {url:delta.url, kind:'delta', delta:delta};
  var fallback = (latest && (latest.downloadUrl || latest.hapUrl)) || '';
  return {url:fallback, kind:'full', delta:null};
}
/* 把中枢下发的相对 / 绝对更新地址补成原生可直接下载的绝对地址；并给出局域网中枢备用地址。 */
function khUpgradeHubBase(){
  var hub = '';
  try{ hub = String(window.KH_HUB || localStorage.getItem('kh_hub_url') || localStorage.getItem('khHub') || '').trim().replace(/\/+$/, ''); }catch(e){}
  return /^https?:\/\//i.test(hub) ? hub : '';
}
function khUpgradeAbsUrl(u, hub){
  u = String(u || '').trim();
  if(!u) return '';
  if(/^https?:\/\//i.test(u)) return u;
  var base = hub || khUpgradeHubBase();
  if(!base) return '';
  return u.charAt(0) === '/' ? (base + u) : (base + '/' + u);
}
function khUpgradeInstallPayload(latest, pick){
  var hub = khUpgradeHubBase();
  var raw = String((latest && latest.hapUrl) || (pick && pick.kind === 'full' ? pick.url : '') || '');
  var url = khUpgradeAbsUrl(raw, hub);
  var fallback = '';
  /* 1.7.168 局域网优先：中枢就在本网里（私有地址/localhost）时，先走局域网直连下载，
     几百兆的包不用绕公网；公网地址留作备用。中枢不在本网（客户家里）就保持原顺序。 */
  try{
    var lanHub = /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(String(hub || ''));
    if(lanHub && /\.hap(\?|$)/i.test(url || raw)){
      var lan = hub + '/download/HongHubMovie.hap';
      if(lan !== url){ fallback = url; url = lan; }
    }else if(hub && /\.hap(\?|$)/i.test(url || raw)){
      var fb = hub + '/download/HongHubMovie.hap';
      if(fb !== url) fallback = fb;
    }
  }catch(e){}
  var d = pick && pick.delta;
  var tk = '';
  try{
    tk = (typeof issueAccessToken === 'function') ? issueAccessToken()
      : (localStorage.getItem('kh_access_token') || localStorage.getItem('khHubToken') || '');
  }catch(e){}
  var sz = 0;
  try{
    sz = Number((d && d.hapSize) || (d && d.size) || (latest && (latest.hapSize || latest.size)) || 0) || 0;
  }catch(e){}
  /* 原生下载器除请求头外，再把口令写进查询串：中枢两种都认，避免某一端头名/大小写不一致时 401。 */
  function withTok(u){
    if(!u || !tk) return u;
    if(/[?&]token=/.test(u)) return u;
    return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(tk);
  }
  return {
    url: withTok(url),
    fallbackUrl: withTok(fallback),
    sha256: String((latest && latest.hapSha256) || ''),
    size: sz,
    versionName: String((latest && latest.versionName) || ''),
    versionCode: Number((latest && latest.versionCode) || 0) || 0,
    token: String(tk || ''),
    /* 设备端自己装不了 HAP（系统无 HAP 安装器），要把包交给中枢用 hdc 推。
       没有这个字段，原生侧 askHubPush 找不到中枢，只能报「中枢未完成推送」。 */
    hub: String(hub || '')
  };
}
function khUpgradeInstall(latest){
  /* 1.7.208（戴尔开鸿真机实测）：开鸿端一律不走应用内下载安装。
     HAP 沙箱没有写盘权限，系统安装器固定回
     "Failed to write the received data to the disk or application（口令 14 位）"，
     顶部横幅就一直停在「下载中 / 失败」，客户以为包坏了，其实播放完全正常。
     这里放在最前面（连磁盘预检都不跑），只如实告诉客户去本机装。 */
  if(window.KH_HARMONY || (window.KaihongBridge && typeof window.KaihongBridge.retryUpgrade === 'function')){
    var vvHap = (latest && latest.versionName) || '';
    khUpgradeSetStage('notice', '开鸿设备请在本机装：把 hap 拷到 U 盘，打开「文件管理 → U 盘」点它安装（装好后这里显示 v' + vvHap + '）', {channel: 'hap'});
    try{ toast('开鸿端不支持应用内自动装更新：请用 U 盘 / 文件管理器装 v' + vvHap); }catch(e0){}
    return;
  }
  var pre;
  try{
    pre = khUpgradePrecheck(latest, {});
    if(!pre.ok){ khUpgradeSetStage('failed', pre.reason, {failKind:pre.kind}); toast('⚠️ ' + pre.reason); return; }
  }catch(e){}
  var pick = khUpgradePickUrl(latest);
  /* 1.7.179：桌面端顶部更新条走原生自动更新桥（下载→SHA256→静默覆盖安装→自动重启），
     以前直接 window.open(Setup.exe) 会落进内嵌浏览页卡在「加载中/下载中」，装不上。 */
  if(window.khAutoUpdate && typeof window.khAutoUpdate.run === 'function' &&
     window.khUpdater && typeof window.khUpdater.installSilent === 'function'){
    var prevMode = 'download';
    var finished = false;
    var fin = function(ok, stage, msg){
      if(finished) return; finished = true;
      try{ if(typeof window.khAutoUpdate.setMode === 'function') window.khAutoUpdate.setMode({mode: prevMode}); }catch(e0){}
      khUpgradeSetStage(stage, msg, {channel:'desktop'});
      if(!ok) toast('⚠️ ' + msg);
    };
    khUpgradeSetStage('download', '正在下载整包安装包并核对 SHA256（约 120MB，请稍候）…', {channel:'desktop'});
    try{ toast('开始下载 v' + ((latest && latest.versionName) || '') + '，完成后自动安装并重启'); }catch(e1){}
    Promise.resolve().then(function(){
      if(typeof window.khAutoUpdate.get !== 'function') return null;
      return window.khAutoUpdate.get().then(function(g){
        if(g && g.ok && g.state && g.state.mode) prevMode = String(g.state.mode);
        if(prevMode === 'off' || prevMode === 'check') return window.khAutoUpdate.setMode({mode:'download'});
        return null;
      });
    }).then(function(){
      return window.khAutoUpdate.run();
    }).then(function(r){
      if(!r || !r.ok){ fin(false, 'failed', '更新下载失败：' + ((r && r.reason) || '未知原因')); return null; }
      var pl = r.plan || {};
      if(pl.action === 'uptodate'){ fin(true, 'done', '当前已是最新版本 v' + (pl.current || '')); return null; }
      if(pl.action === 'idle' || pl.action === 'notice'){ fin(false, 'failed', pl.reason || '当前策略未下载更新包'); return null; }
      if(!pl.file){ fin(false, 'failed', '未取得安装包文件名'); return null; }
      khUpgradeSetStage('verify', '下载完成，SHA256 校验通过；正在安装并重启…', {channel:'desktop'});
      return window.khAutoUpdate.get().then(function(g){
        var dir = (g && g.ok && g.state && g.state.updateDir) || '';
        if(!dir){ fin(false, 'failed', '安装未启动：' + ((g && g.reason) || '未找到更新包目录')); return null; }
        var fp = String(dir).replace(/[\\/]+$/, '') + '\\' + pl.file;
        return window.khUpdater.installSilent({file: fp, version: pl.remote || ''});
      });
    }).then(function(r2){
      if(!r2) return;
      if(r2.ok) fin(true, 'done', '已开始安装 v' + ((latest && latest.versionName) || '') + '，程序将自动重启');
      else fin(false, 'failed', '安装未启动：' + ((r2 && r2.reason) || '未知原因'));
    }).catch(function(e){
      fin(false, 'failed', '更新异常：' + ((e && e.message) || e));
    });
    return;
  }
  khUpgradeSetStage('download', pick.kind === 'delta' ? '优先使用增量包更新…' : '正在下载整包安装包…', {channel: pick.kind});
  khOpenUpdate(pick.url || (latest && (latest.downloadPage || latest.hapUrl)) || '');
}
function khUpgradePaint(){
  var el = document.getElementById('khUpgradeState');
  if(!el) return;
  var u = window.KH_UPGRADE;
  if(!u){ el.innerHTML = ''; return; }
  var c = u.stage === 'failed' ? '#FF9B9B' : (u.stage === 'done' ? '#6BE3A0' : (u.stage === 'notice' ? '#FFD479' : '#9CC5FF'));
  var label = KH_UPGRADE_STAGES[u.stage] || u.stage || '';
  var head = label ? ('[' + label + '] ') : '';
  el.innerHTML = '<span style="color:' + c + '">⚡ ' + head + esc(String(u.message || '')) + '</span>' +
    (u.percent > 0 && u.percent < 100 ? ' · ' + u.percent + '%' : '');
}
window.__khUpgradeState = function(txt){
  try{
    var u = (typeof txt === 'string') ? JSON.parse(txt) : txt;
    if(!u) return;
    window.KH_UPGRADE = u;
    try{ console.log('[自动升级] ' + u.message); }catch(e){}
    khUpgradePaint();
    if(u && (u.stage === 'failed' || /失败|错误|异常/.test(String(u.message || '')))) issuePush('升级', u.message);
    if(typeof render === 'function') render();
  }catch(e){ issuePush('升级', '升级状态解析失败：' + String(txt).slice(0, 90)); }
};
function khOpenUpdate(url){
  if(!url) { toast('暂未配置更新地址'); return; }
  try{
    if(window.KaihongBridge && typeof window.KaihongBridge.openUpdatePage === 'function'){
      window.KaihongBridge.openUpdatePage(url);
    } else { window.open(url, '_blank'); }
  }catch(e){}
}
function khUpdateBar(hasNew, apiOk, latest){
  var bar = document.getElementById('khUpdateBar');
  if(!bar){
    bar = document.createElement('div'); bar.id = 'khUpdateBar';
    bar.setAttribute('style', 'position:fixed;left:0;right:0;top:0;z-index:9998;display:none;' +
      'padding:9px 14px;background:#12233B;color:#E8F1FF;font:13px/1.5 sans-serif;' +
      'box-shadow:0 2px 12px rgba(0,0,0,.35);align-items:center;gap:10px;flex-wrap:wrap');
    try{ document.body.appendChild(bar); }catch(e){ return; }
  }
  if(!hasNew){ bar.style.display = 'none'; return; }
  var _delta = khMatchDelta(latest, window.KH_DEVICE && window.KH_DEVICE.appCode);
  var _dsz = (_delta && Number(_delta.size) > 0) ? ('（约 ' + (Number(_delta.size) / 1048576).toFixed(1) + ' MB）') : '';
  /* 开鸿设备上「立即安装 / 重试」只会撞系统的写盘授权（口令 14 位），换成人话按钮 */
  var _hap = !!window.KH_HARMONY;
  var txt = '🆕 发现新版本 v' + esc(latest.versionName) +
    '（当前 v' + (window.KH_DEVICE ? window.KH_DEVICE.appVersion : '?') + '）· ' +
    esc(String(latest.notes || '建议更新到最新版本')) +
    (apiOk ? ' · 当前开鸿系统兼容' : ' · 当前系统版本偏低，建议先升级系统') +
    (_hap
      ? ' · 开鸿端请在「文件管理」里点 hap 安装（拷到 U 盘也行），不支持应用内自动装'
      : ((_delta ? (' · 增量包优先' + _dsz + '，不可用时回退整包') : ' · 整包更新') +
         ' · 安装前自动检查磁盘空间，更新失败可在「设置 → 回滚版本」恢复上一版'));
  bar.innerHTML = '<span style="flex:1;min-width:220px">' + txt + '</span>' +
    '<span id="khUpgradeState" style="font-size:12px;color:#9CC5FF"></span>' +
    '<button id="khUpdateBtn" style="border:0;border-radius:16px;padding:6px 16px;background:#FF4D5E;' +
    'color:#fff;font-weight:700;cursor:pointer">' + (_hap ? '📁 怎么装' : '⚡ 立即安装 / 重试') + '</button>' +
    '<button id="khUpdateLater" style="border:0;background:transparent;color:#9AA6C4;cursor:pointer">稍后</button>';
  bar.style.display = 'flex';
  khUpgradePaint();
  var b = document.getElementById('khUpdateBtn');
  if(b) b.onclick = function(){ khUpgradeInstall(latest); };
  var l = document.getElementById('khUpdateLater');
  if(l) l.onclick = function(){ bar.style.display = 'none'; };
}
window.__khSetRelease = function(txt){
  try{
    var r = (typeof txt === 'string') ? JSON.parse(txt) : txt;
    if(!r || !r.latest) return;
    window.KH_RELEASE = r;
    var d = window.KH_DEVICE, latest = r.latest;
    // 云端可按档位覆盖本地默认参数：针对性更新，无需重新发版
    if(latest.variants && d && d.tier && latest.variants[d.tier]){
      var v = latest.variants[d.tier], t = khTune();
      window.KH_TUNE = {
        watchdogMs: Number(v.watchdogMs) || t.watchdogMs,
        concurrency: Number(v.concurrency) || t.concurrency,
        lazyPx: Number(v.lazyPx) || t.lazyPx,
        columns: Number(v.columns) || t.columns,
        label: t.label
      };
    }
    var cur = khCurCode();
    var hasNew = cur > 0 && Number(latest.versionCode) > cur;
    var apiOk = !d || !latest.minApi || Number(d.apiVersion) >= Number(latest.minApi);
    try{ state.delta = khMatchDelta(latest, cur); }catch(e){ state.delta = null; }
    try{ console.log('[版本检查] 当前 v' + (d ? d.appVersion : '?') + ' / 云端 v' + latest.versionName +
      (hasNew ? ' · 发现新版' : ' · 已是最新') + ' / 系统' + (apiOk ? '兼容' : '需升级')); }catch(e){}
    khUpdateBar(hasNew, apiOk, latest);
    if(typeof state !== 'undefined' && state && !state.movie && typeof render === 'function') render();
  }catch(e){}
};
function khDeviceCardHtml(){
  var d = window.KH_DEVICE, r = window.KH_RELEASE && window.KH_RELEASE.latest, t = khTune();
  var row = function(k, v){ return '<div style="display:flex;gap:10px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.07)">' +
    '<span style="width:118px;flex:none;color:#8A93AB">' + esc(k) + '</span><span style="flex:1">' + esc(String(v)) + '</span></div>'; };
  if(!d){
    return '<p style="margin:0;color:#9AA6C4;font-size:13px">当前为浏览器预览；装机后由原生侧注入真实设备指纹，' +
      '自动匹配机型 / CPU 架构 / 开鸿系统版本并下发针对性参数。</p>';
  }
  var osOk = r ? (Number(d.apiVersion) >= Number(r.minApi || 0) ? '满足要求' : '建议升级系统') : '待云端校验';
  var newest = r ? (Number(r.versionCode) > Number(d.appCode) ? ('v' + r.versionName + '（有新版）') : ('v' + (window.KH_APP_VERSION || d.version || '') + '（已是最新）')) : '待检查';
  var h = row('设备', (d.marketName || d.model) + ' / ' + d.deviceType);
  h += row('CPU 架构', d.abi + '（纯 ArkTS 字节码，跨架构通用）');
  h += row('开鸿系统', d.osFullName);
  h += row('系统 API', 'API ' + d.apiVersion + ' · 最低 API ' + d.minApi + ' / 目标 API ' + d.targetApi + ' · ' + osOk);
  h += row('屏幕', d.screenW + '×' + d.screenH + ' @ ' + d.densityDPI + 'dpi');
  h += row('能力档位', d.tier + '（' + t.label + '）· 看门狗 ' + t.watchdogMs + 'ms · 并发 ' + t.concurrency);
  h += row('应用版本', 'v' + d.appVersion + '（code ' + d.appCode + '） / 云端最新 ' + newest);
  if(r && r.notes) h += row('本次更新', r.notes);
  var _u = window.KH_UPGRADE;
  var _hapDev = !!window.KH_HARMONY;
  var _us = _u ? String(_u.message || _u.stage) :
    (_hapDev
      ? (r && Number(r.versionCode) > Number(d.appCode) ? '开鸿端不走应用内自动装，请用 U 盘 / 文件管理器装新 hap' : '已保持最新，无需操作')
      : (r && Number(r.versionCode) > Number(d.appCode) ? '云端有新版，应用正在自动下载安装包…' : '已保持最新，无需操作'));
  h += row('自动升级', _us);
  h += '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
    '<button class="qbtn" data-act="kh-check-update">⟳ 立即检查更新</button>' +
    '<button class="qbtn" data-act="kh-upgrade-install">' + (_hapDev ? '📁 怎么装新版' : '⚡ 立即安装 / 重试') + '</button>' +
    '<button class="qbtn" data-act="kh-hap-saved">📦 已下载包</button>' +
    '<button class="qbtn" data-act="kh-hap-clear">🧹 清理安装包缓存</button></div>' +
    '<div id="khHapSavedBox"></div>';
  return h;
}
/* 设备本机已下载的安装包：能看见、能重装、能清理。
   老版本下过一次没装上就留在沙箱里，客户既看不到也删不掉，磁盘只涨不减。 */
function khHapSavedRender(txt){
  var box = document.getElementById('khHapSavedBox');
  if(!box) return;
  var arr = [];
  try{ arr = JSON.parse(String(txt || '[]')); }catch(e){ arr = []; }
  if(!arr || !arr.length){
    box.innerHTML = '<p style="margin:8px 0 0;color:#9AA6C4;font-size:12px">设备上没有已下载的安装包。</p>';
    return;
  }
  var h = '<div style="margin-top:8px;font-size:12px;color:#C9D4E8">设备本地安装包（' + arr.length + '）：</div>';
  for(var i = 0; i < arr.length; i++){
    var it = arr[i] || {};
    var mb = Math.round((Number(it.size) || 0) / 1048576 * 10) / 10;
    h += '<div style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.07)">' +
      '<span style="flex:1;word-break:break-all;font-size:12px">' + esc(String(it.name || '')) + ' · ' + mb + 'MB</span>' +
      '<button class="qbtn" data-act="kh-hap-reinstall" data-path="' + esc(String(it.path || '')) + '">重装</button></div>';
  }
  box.innerHTML = h;
}
function khHapSavedList(){
  var box = document.getElementById('khHapSavedBox');
  try{
    if(!(window.KaihongBridge && typeof window.KaihongBridge.listSaved === 'function')){
      if(box) box.innerHTML = '<p style="margin:8px 0 0;color:#9AA6C4;font-size:12px">当前环境不支持查看设备本地安装包。</p>';
      return;
    }
    khHapSavedRender(window.KaihongBridge.listSaved());
  }catch(e){
    if(box) box.innerHTML = '<p style="margin:8px 0 0;color:#FF9B9B;font-size:12px">读取失败：' + esc(String((e && e.message) || e)) + '</p>';
  }
}
function khHapClear(){
  try{
    if(!(window.KaihongBridge && typeof window.KaihongBridge.clearSaved === 'function')){ toast('当前环境不支持清理'); return; }
    var n = Number(window.KaihongBridge.clearSaved()) || 0;
    toast('已清理 ' + (Math.round(n / 1048576 * 10) / 10) + 'MB 安装包缓存');
    khHapSavedList();
  }catch(e){ toast('清理失败：' + String((e && e.message) || e)); }
}
function khHapReinstall(path){
  var p = String(path || '');
  if(!p){ toast('缺少安装包路径'); return; }
  try{
    if(!(window.KaihongBridge && typeof window.KaihongBridge.reinstallSaved === 'function')){ toast('当前环境不支持重装'); return; }
    var tk = '';
    try{ tk = (typeof issueAccessToken === 'function') ? issueAccessToken() : (localStorage.getItem('kh_access_token') || ''); }catch(e){}
    window.KaihongBridge.reinstallSaved(p, khUpgradeHubBase(), String(tk || ''));
    toast('已提交重装，进度看顶部横幅');
  }catch(e){ toast('重装失败：' + String((e && e.message) || e)); }
}

function liveMovieObj(ch){
  var e0 = epgFor(ch, new Date());
  return {
    id:'live_' + ch.id, live:true, channel:ch,
    title:ch.name, subtitle:ch.group, year:0, rating:0,
    category:'直播', tags:[ch.group,'电视直播'],
    desc:'正在直播：' + e0.now + '　｜　接下来：' + e0.next,
    cast:'—', color:ch.color, accent:ch.color,
    sources:rankSources(ch)
  };
}
function customChannel(s, i){
  return {
    id:'my' + i, no:i + 1, name:s.name, group:'我添加的',
    logo:(s.name || '自').slice(0,1), color:'#3B456B', epg:EPG_FILM,
    custom:true,
    sources:[{label:'自建直播源', url:s.url}]
  };
}
function allLiveChannels(){
  var out = LIVE_CHANNELS.slice();
  var mine = getLive();
  for(var i=0;i<mine.length;i++) out.push(customChannel(mine[i], i));
  return out;
}
function filteredLive(){
  var all = allLiveChannels();
  var kw = (state.liveKeyword || '').trim().toLowerCase();
  if(kw){
    all = all.filter(function(c){
      return (c.name || '').toLowerCase().indexOf(kw) >= 0 ||
             (c.group || '').toLowerCase().indexOf(kw) >= 0;
    });
  }
  if(state.liveOnlyOk) all = all.filter(function(c){ return LIVE_STATUS[c.id] !== false; });
  var favMap = {};
  var favArr = getLiveFav();
  for(var fvi=0;fvi<favArr.length;fvi++) favMap[favArr[fvi]] = true;
  var inFav = function(c){ return !!favMap[c.id]; };
  if(state.liveGroup === '已收藏') return all.filter(inFav);
  if(state.liveGroup !== '全部') all = all.filter(function(c){ return c.group === state.liveGroup; });
  /* 收藏频道置顶，稳定排序：未收藏的保持原相对顺序 */
  all = all.slice().sort(function(a,b){
    return ((inFav(b) ? 1 : 0) - (inFav(a) ? 1 : 0)) || ((LIVE_STATUS[a.id] === false ? 1 : 0) - (LIVE_STATUS[b.id] === false ? 1 : 0));
  });
  /* 1.7.166 全球源（iptv-org 1.1 万频道）不进内置列表，只在搜索时由中枢实时检索追加 */
  if(kw && (!state.liveGroup || state.liveGroup === '全部' || state.liveGroup === '全球搜索') && KH_GLOBAL.chs.length){
    var exist = {};
    all.forEach(function(c){ (c.sources||[]).forEach(function(s){ exist[s.url] = 1; }); });
    KH_GLOBAL.chs.forEach(function(c){
      if(!(c.sources||[]).some(function(s){ return exist[s.url]; })) all.push(c);
    });
  }
  return all;
}
/* 全球搜索状态与拉取：550ms 防抖，结果按 URL 去重后作为临时频道追加，点击/换台复用原直播链路 */
var KH_GLOBAL = { q:'', chs:[], seq:0, timer:0 };
function khGlobalMaybe(kw){
  kw = String(kw || '').trim();
  clearTimeout(KH_GLOBAL.timer);
  if(kw.length < 2){
    if(KH_GLOBAL.q || KH_GLOBAL.chs.length){ KH_GLOBAL.q=''; KH_GLOBAL.chs=[]; }
    return;
  }
  KH_GLOBAL.timer = setTimeout(function(){
    if(KH_GLOBAL.q === kw) return;
    var base = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
    if(!base || typeof fetch !== 'function') return;
    var seq = ++KH_GLOBAL.seq;
    KH_GLOBAL.q = kw;
    fetch(base + '/api/live/global?q=' + encodeURIComponent(kw) + '&limit=40')
      .then(function(r){ return r.json(); })
      .then(function(j){
        if(seq !== KH_GLOBAL.seq) return;
        var local = {};
        try { allLiveChannels().forEach(function(c){ (c.sources||[]).forEach(function(s){ local[s.url]=1; }); }); } catch(e) {}
        var seen = {};
        KH_GLOBAL.chs = ((j && j.rows) || []).filter(function(r){
          return r && r.url && !local[r.url] && !seen[r.url] && (seen[r.url]=1);
        }).slice(0, 30).map(function(r, i){
          return {
            id: 'g' + (typeof hashId === 'function' ? hashId(r.url) : i),
            no: 9000 + i, name: String(r.name || '全球频道').slice(0, 24),
            group: '全球搜索', logo: String(r.name || 'G').slice(0, 1),
            color: '#0E7490', epg: EPG_NEWS, net: true, global: true,
            sources: [{ label: 'iptv-org', url: r.url }]
          };
        });
        try { if(typeof khSafeRender === 'function') khSafeRender(); else if(typeof render === 'function') render(); } catch(e) {}
      })
      .catch(function(){ if(seq === KH_GLOBAL.seq) KH_GLOBAL.chs = []; });
  }, 550);
}
/* 性能：收藏状态由调用方一次性建表传入，避免每个频道重复解析 localStorage（155 频道曾 = 155 次 JSON.parse） */
function liveCard(ch, favSet){
  var e = epgFor(ch, new Date());
  var fav = favSet ? favSet[ch.id] === true : getLiveFav().indexOf(ch.id) >= 0;
  var playing = state.movie && state.movie.live && state.movie.channel.id === ch.id && els.player.classList.contains('show');
  var off = LIVE_STATUS[ch.id] === false;
  return '<div class="ch-card ' + (playing ? 'on' : '') + (off ? ' off' : '') + '" data-act="live-play" data-id="' + esc(ch.id) +
    '" tabindex="0" role="button" aria-label="播放直播频道 ' + esc(ch.name) + '">' +
    '<div class="ch-top">' +
      '<div class="ch-logo" style="background:' + esc(ch.color) + '">' + esc(ch.logo) + '</div>' +
      '<div class="ch-meta"><div class="ch-name">' + esc(ch.name) +
        (off ? '<span class="off-badge">暂不可播</span>' : '<span class="live-dot">LIVE</span>') +
        '<span class="net-badge">网络直播</span></div>' +
        '<div class="ch-sub">CH ' + String(ch.no).padStart(2,'0') + ' · ' + esc(ch.group) + '</div></div>' +
      '<button class="ch-fav ' + (fav ? 'on' : '') + '" data-act="live-fav" data-id="' + esc(ch.id) +
        '" title="收藏频道">' + (fav ? '★' : '☆') + '</button>' +
    '</div>' +
    '<div class="ch-epg"><div class="epg-now">正在直播 · <b>' + esc(e.now) + '</b></div>' +
      '<div class="epg-track"><i style="width:' + e.pct.toFixed(1) + '%"></i></div>' +
      '<div class="epg-next">接下来 · ' + esc(e.next) + '</div></div>' +
      '<div class="ch-sub" style="margin-top:6px">' + (function(){
        var n = (ch.sources || []).length;
        var bk = (getStore('kh_live_backup', {}) || {})[ch.id] || [];
        if(bk.length) return '共 ' + n + ' 条线路 · 另有你添加的 ' + bk.length + ' 条备用';
        return n <= 1 ? '仅 1 条线路 · 建议在下方加一条备用' : '共 ' + n + ' 条线路';
      })() + '</div>' +
  '</div>';
}
/* TVBox/影视仓多仓：客户机本机 server 直连同步，不依赖开发者中枢 */
var KH_TVBOX = { at: 0, status: null, timer: 0, loading: false };
function khTvboxPaint(){
  var box = document.getElementById('khTvboxBox');
  if(!box) return;
  var st = KH_TVBOX.status;
  if(!st){ box.innerHTML = '<div class="sitebox"><h3>📦 TVBox / 影视仓多仓自动同步</h3><p style="color:#9AA6C4;font-size:13px">正在读取本机订阅状态…</p></div>'; return; }
  var sy = st.sync || {};
  var sm = sy.summary;
  var head = st.running
    ? '⏳ 正在展开多仓、探活采集接口和直播表…'
    : (sm ? ('上次同步：新增采集站 ' + (sm.sitesAdded || 0) + ' / 有效 ' + (sm.sitesValid || 0) +
        '，直播源 ' + (sm.liveFound || 0) + ' 条，展开子仓 ' + (sm.expandedRepos || 0) + ' 个')
      : '启动 2 分钟后自动首轮，之后每 ' + (st.intervalHours || 6) + ' 小时刷新；也可立即同步。');
  var rows = (sy.subs || []).slice(0, 12).map(function(x){
    var color = x.ok ? '#34D399' : (x.error ? '#FBBF24' : '#9AA6C4');
    var detail = x.ok
      ? ('采集 ' + (x.sites||0) + ' · 直播 ' + (x.live||0) + (x.unsupported ? ' · 不兼容 ' + x.unsupported : ''))
      : esc(x.error || '未取得标准源');
    return '<div style="display:flex;gap:8px;align-items:baseline;font-size:12px;line-height:1.7">' +
      '<span style="color:' + color + '">●</span><b style="min-width:86px">' + esc(x.name || '') + '</b>' +
      '<span style="color:#9AA6C4;flex:1;min-width:0;word-break:break-all">' + detail + '</span></div>';
  }).join('');
  box.innerHTML =
    '<div class="section-head"><h2>TVBox / 影视仓多仓</h2><span>本机自动拉取 · 标准采集站与直播表入库</span></div>' +
    '<div class="sitebox"><h3>一次添加，自动展开多仓</h3>' +
    '<p style="font-size:13px;line-height:1.6;color:#C8D0E4">' + esc(head) + '</p>' +
    '<div class="sitetools">' +
      '<button class="btn-primary" data-act="tvbox-sync"' + (st.running ? ' disabled' : '') + '>' +
        (st.running ? '同步中…' : '⟳ 立即同步多仓') + '</button>' +
      '<button class="qbtn" data-act="tvbox-refresh">刷新状态</button>' +
    '</div>' +
    '<div class="siteform" style="margin-top:10px">' +
      '<input id="tvboxName" class="n" type="text" placeholder="名称（可选）" maxlength="30" style="max-width:150px">' +
      '<input id="tvboxUrl" class="u" type="text" placeholder="粘贴多仓 JSON / TXT / 订阅地址">' +
      '<button class="btn-primary" data-act="tvbox-add">＋ 添加订阅</button>' +
    '</div>' +
    (rows ? '<div style="margin-top:10px">' + rows + '</div>' : '') +
    '<p style="margin:10px 0 0;font-size:12px;color:#7E88A3">jar/csp 爬虫仓、加密仓和防盗链跳转页不会硬导入；同步到的苹果 CMS 站经轻量探活后进入采集清单，直播表进入直播列表。</p>' +
    '</div>';
}
function khTvboxRefresh(){
  if(KH_TVBOX.loading) return Promise.resolve();
  var base = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
  if(!base) return Promise.resolve();
  KH_TVBOX.loading = true;
  return fetch(base + '/api/tvbox/status', { cache: 'no-store' })
    .then(function(r){ return r.json(); })
    .then(function(j){
      KH_TVBOX.loading = false; KH_TVBOX.at = Date.now();
      if(j && j.ok){ KH_TVBOX.status = j; khTvboxPaint(); }
      if(j && j.running){ clearTimeout(KH_TVBOX.timer); KH_TVBOX.timer = setTimeout(khTvboxRefresh, 3000); }
    })
    .catch(function(){ KH_TVBOX.loading = false; });
}
function khTvboxMaybe(){
  if(!document.getElementById('khTvboxBox')) return;
  if(!KH_TVBOX.status || Date.now() - KH_TVBOX.at > 30000){ khTvboxRefresh(); }
  else khTvboxPaint();
}

function renderLiveView(){
  var list = filteredLive();
  /* 1.7.166 分类源+全球搜索后频道可能上千，首屏只渲染 120 张卡，「加载更多」增量追加，避免 DOM 卡死 */
  var sig = (state.liveGroup || '全部') + '|' + (state.liveKeyword || '');
  if(state._liveSig !== sig){ state._liveSig = sig; state.liveLimit = 120; }
  if(!state.liveLimit || state.liveLimit < 120) state.liveLimit = 120;
  var shown = list.slice(0, state.liveLimit);
  var all = allLiveChannels();
  setTimeout(function(){ try { khGlobalMaybe(state.liveKeyword); } catch(e) {} try { khTvboxMaybe(); } catch(e) {} }, 0);
  var mine = getLive();
  var favMap = {};
  var favArr = getLiveFav();
  for(var fvi=0;fvi<favArr.length;fvi++) favMap[favArr[fvi]] = true;
  var d = new Date();
  var pad = function(n){ return (n < 10 ? '0' : '') + n; };
  var week = ['日','一','二','三','四','五','六'][d.getDay()];
  /* 1.7.179：当前可播数按实际频道表动态统计，不再拿 LIVE_STATUS 的旧内置键数量（会显示成 86）。 */
  var okCount = 0;
  for(var oi = 0; oi < all.length; oi++){ if(LIVE_STATUS[all[oi].id] !== false) okCount++; }
  var offCount = all.length - okCount;
  var h = '<div class="live-hero"><div class="live-hero-in">' +
    '<div class="lh-tag">LIVE TV · 电视直播</div>' +
    '<h1>打开就播，像看电视一样换台</h1>' +
    '<p><b>内置 ' + all.length + ' 个频道，' + okCount + ' 个当前可播' + (offCount ? '，' + offCount + ' 个暂不可播已置底并标记' : '') +
      '（共 ' + khSrcCount() + ' 条线路，' + khMultiCount() + ' 个频道带备用线路）</b>：' +
      '央视频道、卫视、中国港澳台地区与城市频道，点开即播；主源卡住自动切备用，仍失败会标记失效并回传中枢。</p>' +
      (LIVE_MISSING.length ? '<p style="margin-top:6px;color:#9AA6C4">另有 ' + LIVE_MISSING.length + ' 个频道当前没有可用公开线路，已暂时下线，不再在「全部」里占位；下方「待补源」可查看名单。</p>' : '') +
    '<div class="live-stats"><span><b>' + all.length + '</b>个频道</span>' +
      '<span><b>' + LIVE_CHANNELS.length + '</b>个预置</span>' +
      '<span><b>' + LIVE_CHANNELS.filter(function(c){return c.net;}).length + '</b>路网络直播</span>' +
      '<span><b>' + mine.length + '</b>个自建</span>' +
      '<span><b>' + getLiveFav().length + '</b>个收藏</span>' +
      '<span><b>' + okCount + '</b>个当前可播</span>' +
      (offCount ? '<span><b>' + offCount + '</b>个暂不可播</span>' : '') + '</div>' +
    '</div><div class="live-clock"><div class="t" id="heroClock">' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    '</div><div class="d">' + (d.getMonth()+1) + ' 月 ' + d.getDate() + ' 日 · 星期' + week + '</div></div></div>';

  h += '<div class="live-searchbox" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">' +
    '<span style="font-size:12px;color:#9AA6C4;flex:1;min-width:210px">🔄 自动检测已开启 · ' +
      esc(sourceStatusLine()) + ' · ' + esc(khDeviceLine()) + '</span>' +
    '<button class="qbtn" data-act="live-only"' + (state.liveOnlyOk ? ' style="border-color:#38BDF8;color:#7DD3FC"' : '') + '>' + (state.liveOnlyOk ? '只看可播：已开启' : '只看可播') + '</button>' +
    '<button class="qbtn" data-act="src-update">⟳ 立即更新源清单</button>' +
    '<button class="qbtn" data-act="src-health-reset">重置健康记录</button></div>';
  h += '<div class="live-searchbox"><span>🔍</span>' +
    '<input id="liveSearch" type="text" placeholder="搜频道名 / 分组，' + LIVE_CHANNELS.length + ' 个频道随时找到" autocomplete="off" aria-label="搜索直播频道">' +
    (state.liveKeyword ? '<button class="qbtn" data-act="live-search-clear">清空</button>' : '') +
    '</div>';
  h += '<div class="section-head"><h2>频道列表</h2><span>共 ' + list.length + ' 个 · 点击卡片直接播放</span></div><div class="chips">';
  var grps = ['全部'].concat(khLiveGroups());
  for(var g=0;g<grps.length;g++){
    var gp = grps[g];
    h += '<button class="chip ' + (state.liveGroup === gp ? 'on' : '') +
         '" data-act="live-group" data-group="' + esc(gp) + '">' + esc(gp) + '</button>';
  }
  h += '</div>';
  if(list.length){
    h += '<div class="live-grid">';
    for(var i=0;i<shown.length;i++) h += liveCard(shown[i], favMap);
    h += '</div>';
    if(list.length > shown.length){
      h += '<div style="text-align:center;margin:14px 0 4px"><button class="qbtn" data-act="live-more" style="padding:9px 26px">加载更多（还剩 ' +
        (list.length - shown.length) + ' 个）</button></div>';
    }
    if((state.liveKeyword || '').trim().length >= 2 && (!state.liveGroup || state.liveGroup === '全部')){
      h += '<div id="khGlobalHint" style="text-align:center;font-size:12px;color:#9AA6C4;margin:8px 0 0">' +
        (KH_GLOBAL.q === state.liveKeyword.trim()
          ? (KH_GLOBAL.chs.length ? '🌍 全球公开源额外匹配 ' + KH_GLOBAL.chs.length + ' 个（iptv-org，未逐条探活，失败可换台）' : '🌍 全球源未找到额外匹配')
          : '🌍 正在搜索全球 1.1 万个公开频道…') + '</div>';
    }
  } else {
    h += '<div class="empty"><span class="ico">📺</span>这个分组还没有频道<br>点「我添加的」自建，或先在下面添加直播源</div>';
  }

  if(LIVE_MISSING.length){
    h += '<div class="section-head"><h2>待补源频道</h2><span>' + LIVE_MISSING.length + ' 个 · 公开线路当前失效，暂不上架</span></div>' +
      '<div class="sitebox"><h3>这些频道需要可用线路才能恢复</h3>' +
      '<p>已按频道逐条实测，下面这些频道目前没有任何一条公开直播线路能出片，因此从「全部」里下线，避免点开是黑屏。' +
      '找到可用线路时，用下方「自己添加直播源」填同名频道即可自动归位；也可以在设置页同步中枢下发的新源清单。</p>' +
      '<div class="chips">' + LIVE_MISSING.map(function(n){ return '<span class="chip" style="cursor:default;opacity:.75">' + esc(n) + '</span>'; }).join('') + '</div></div>';
  }
  h += '<div class="section-head"><h2>添加直播频道</h2><span>自建 ' + mine.length + ' / 50 · 支持 M3U 播放列表批量导入</span></div>' +
    '<div class="sitebox"><h3>' + (state.liveEdit >= 0 ? '编辑直播源' : '自己添加直播源') + '</h3>' +
    '<p>填频道名称与 m3u8 / mp4 直链即可保存。仅放行 http(s) 地址；m3u8 走 HLS 播放器，' +
      '主源失败自动切备用源。请只添加你拥有合法授权的直播信号。</p>' +
    '<div class="siteform live-form">' +
      '<input id="liveName" class="n" type="text" placeholder="频道名称，如：我的电视" autocomplete="off" maxlength="20">' +
      '<input id="liveUrl" class="u" type="text" placeholder="https://example.com/live.m3u8" autocomplete="off">' +
      '<input id="liveGroupInput" class="n g" type="text" placeholder="分组（可选，默认「我添加的」）" autocomplete="off" maxlength="12">' +
      '<button class="btn-primary" data-act="live-add">' + (state.liveEdit >= 0 ? '✓ 保存' : '＋ 添加') + '</button>' +
      (state.liveEdit >= 0 ? '<button class="btn-ghost" data-act="live-cancel">取消</button>' : '') +
    '</div>' +
    '<div class="sitetools">' +
      '<button class="qbtn" data-act="live-fill">填入示例</button>' +
      '<button class="qbtn" data-act="live-export">导出 M3U</button>' +
      '<button class="qbtn" data-act="live-import">导入 M3U</button>' +
      '<button class="qbtn" data-act="live-clear">清空自建</button>' +
    '</div>' +
    '<div class="backupbox"><textarea id="liveBackup" placeholder="点「导出 M3U」生成播放列表；也可粘贴 #EXTM3U 文本后点「导入 M3U」批量添加" aria-label="直播源 M3U 数据"></textarea></div>' +
    '<div class="pastebox" style="margin-top:12px;border-top:1px dashed rgba(255,255,255,.18);padding-top:10px">' +
      '<p style="margin:0 0 6px;font-size:13px;line-height:1.5"><strong>给内置频道加一条备用线路</strong>（仅本机保存；主源挂了会自动切到它）：</p>' +
      '<div class="siteform">' +
        '<select id="liveBackupCh" aria-label="选择频道">' + allLiveChannels().map(function(c){ return '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>'; }).join('') + '</select>' +
        '<input id="liveBackupUrl" class="u" type="text" placeholder="https://example.com/backup.m3u8" aria-label="备用线路地址">' +
        '<button class="btn-primary" data-act="live-backup-add">＋ 加备用</button>' +
      '</div></div>' +
    (state.liveConfirmClear ? '<div class="confirmbar">确定清空全部 ' + mine.length + ' 个自建频道？此操作不可撤销。' +
      '<button class="btn-primary" data-act="live-clear-yes">确定清空</button>' +
      '<button class="btn-ghost" data-act="live-clear-no">再想想</button></div>' : '') +
    '</div>';

  if(mine.length){
    h += '<div class="section-head"><h2>我添加的</h2><span>' + mine.length + ' 个 · 可编辑 / 排序 / 删除</span></div><div class="sitelist">';
    for(var k=0;k<mine.length;k++){
      var s = mine[k];
      h += '<div class="siteitem"><div class="siteico" style="background:#3B456B">' +
        esc((s.name || '自').slice(0,1)) + '</div>' +
        '<div class="sitemeta"><div class="n">' + esc(s.name) + '</div><div class="u">' + esc(s.url) + '</div></div>' +
        '<button class="mini" data-act="live-up" data-index="' + k + '" title="上移">↑</button>' +
        '<button class="mini" data-act="live-edit" data-index="' + k + '" title="编辑">✎</button>' +
        '<button class="siteopen" data-act="live-open" data-index="' + k + '">播放</button>' +
        '<button class="sitedel" data-act="live-del" data-index="' + k + '" title="删除">✕</button></div>';
    }
    h += '</div>';
  }

  h += '<div id="khTvboxBox"><div class="sitebox"><h3>📦 TVBox / 影视仓多仓自动同步</h3><p style="color:#9AA6C4;font-size:13px">正在读取本机订阅状态…</p></div></div>';

  h += '<div class="live-note">直播说明：全部频道直连 <b>iptv-org 社区收录的公开免费频道</b>与公开测试流' +
    '（含 CCTV / CGTN / ARD / 4Fun / Al Arabiya 等实测可播源），每个频道都配了 3 路可自动切换的线路，卡住 6.5 秒自动换线。' +
    '第三方直播流能否实时播放仍受对方服务器、地域与授权限制：浏览器安全模型要求源带 CORS，' +
    '未带 CORS 的源会被拦截，此时会自动切下一路，不会黑屏转圈。' +
    '要观看指定授权信号，请在「添加直播频道」填入自有源，或用 M3U 导入。</div>';
  h += '<div class="tip">播放器快捷键：<kbd>空格</kbd>播放/暂停　<kbd>↑</kbd><kbd>↓</kbd>上一台 / 下一台　' +
    '<kbd>M</kbd>静音　<kbd>F</kbd>全屏　<kbd>Esc</kbd>返回频道列表。直播态隐藏进度条与倍速（直播不可拖进度）。</div>';
  return h;
}

/* 起播源选择：一律从网络直播主源（index 0）开始，点开即播真实网络直播。
   主源卡住/失败由看门狗与 nextSource 自动切备用源，不再默认播放本地画面。
   显式指定 startIndex 的自检入口（live / livehls / liveonline）不受影响。 */
function startLiveIndex(ch){
  return 0;
}
function openLiveChannel(ch, startIndex){
  if(!ch) return;
  /* 换台先作废上一台尚未返回的竞速/取源回调，避免旧频道回调把新频道顶掉（快速换台串台）。 */
  var seq = (state.__liveSeq = (state.__liveSeq || 0) + 1);
  state.liveList = filteredLive();
  var idx = -1;
  for(var i=0;i<state.liveList.length;i++){ if(state.liveList[i].id === ch.id){ idx = i; break; } }
  state.liveIndex = idx;
  var m = liveMovieObj(ch);
  /* 显式指定线路（自检入口 / 用户手选）直接播，不插探测 */
  if(startIndex !== undefined){ openPlayer(m, startIndex); return; }
  function proceed(){
    if(seq !== state.__liveSeq) return;
    if(typeof khLiveRank === 'function'){
      khLiveRank(ch, function(order){
        if(seq !== state.__liveSeq) return;
        if(order && order.length){
          var byUrl = {}, arr = [];
          for(var a=0;a<m.sources.length;a++) byUrl[m.sources[a].url] = m.sources[a];
          for(var b=0;b<order.length;b++){
            if(byUrl[order[b]]){ arr.push(byUrl[order[b]]); delete byUrl[order[b]]; }
          }
          for(var c=0;c<m.sources.length;c++){
            if(byUrl[m.sources[c].url]){ arr.push(m.sources[c]); delete byUrl[m.sources[c].url]; }
          }
          if(arr.length) m.sources = arr;
        }
        openPlayer(m, 0);
      });
      return;
    }
    openPlayer(m, 0);
  }
  /* 1.7.176e：山东台走带时效签名地址，开播前先让中枢换取最新地址并前置，不再先撞过期源；
     其他台不等待这次请求，直接走原竞速逻辑。 */
  var iqFresh = false;
  if(ch.iqilu === 1 && typeof khFetch === 'function'){
    khFetch('/api/live/refill?name=' + encodeURIComponent(ch.name) + '&limit=4&force=1', { cache:'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if(seq !== state.__liveSeq) return;
        var urls = (d && d.ok && Array.isArray(d.urls) && d.urls.length) ? d.urls : ((d && Array.isArray(d.added)) ? d.added : []);
        if(urls.length){
          try{ var iqC2 = getStore('kh_iqilu_live', {}) || {}; iqC2[ch.name] = {url:urls[0], at:Date.now()}; setStore('kh_iqilu_live', iqC2); }catch(eIQ2){}
          var old = (m.sources || []).slice(), ordered = [];
          urls.forEach(function(u){
            if(!u) return;
            var hit = null;
            for(var oi=0; oi<old.length; oi++) if(old[oi] && old[oi].url === u){ hit = old[oi]; break; }
            if(hit) ordered.push(hit);
            else if(ordered.length < 5) ordered.push({ label:'实时源 ' + (ordered.length + 1), url:u, live:1 });
          });
          old.forEach(function(s){ if(s && !ordered.some(function(x){ return x.url === s.url; }) && !/streamlive\d*\.iqilu\.com/i.test(s.url || '')) ordered.push(s); });
          if(ordered.length){ m.sources = ordered.slice(0,6); ch.sources = ordered.slice(0,5); iqFresh = true; }
        }
      })
      .catch(function(){})
      .then(function(){
        if(seq !== state.__liveSeq) return;
        if(iqFresh){
          /* 1.7.181：已经拿到刚换的官方地址，必须绕过 5 分钟竞速缓存（它会把旧地址排回第一）
             直接以新地址起播，避免先撞 403 过期源、等十几秒才切到新源。 */
          try{ delete KH_LIVE_RANK_CACHE[ch.id]; }catch(eIQ3){}
          openPlayer(m, 0);
          return;
        }
        proceed();
      });
    return;
  }
  proceed();
}
function switchLive(delta){
  if(!state.movie || !state.movie.live) return;
  var list = state.liveList && state.liveList.length ? state.liveList : allLiveChannels();
  var n = list.length;
  if(!n) return;
  var i = (state.liveIndex + delta + n * 2) % n;
  state.liveIndex = i;
  /* 1.7.169：改走 openLiveChannel，切台也享受冷启动竞速（结果 5 分钟内复用，不会每台都探） */
  openLiveChannel(list[i]);
  toast('CH ' + String(list[i].no).padStart(2,'0') + ' · ' + list[i].name);
}
/* 1.7.153 借鉴 #44 快速切台：按频道号直接跳 / 面板输入频道号或名称 */
var KH_LIVE_TUNE = { buf: '', timer: null };
function liveJumpMatch(v){
  var list = state.liveList && state.liveList.length ? state.liveList : allLiveChannels();
  var s = String(v == null ? '' : v).trim();
  if(!s) return -1;
  var want = parseInt(s, 10);
  if(/^\d+$/.test(s) && want > 0){
    for(var i=0;i<list.length;i++){ if(Number(list[i].no) === want) return i; }
    return -1;
  }
  var kw = s.toLowerCase();
  for(var j=0;j<list.length;j++){ if(String(list[j].name || '').toLowerCase().indexOf(kw) >= 0) return j; }
  return -1;
}
function jumpLiveByNo(v){
  if(!state.movie || !state.movie.live) return false;
  var hit = liveJumpMatch(v);
  if(hit < 0) return false;
  var list = state.liveList && state.liveList.length ? state.liveList : allLiveChannels();
  state.liveIndex = hit;
  openPlayer(liveMovieObj(list[hit]), startLiveIndex(list[hit]));
  toast('CH ' + String(list[hit].no).padStart(2,'0') + ' · ' + list[hit].name);
  return true;
}
/* 直播中直接按数字键：累积最多 3 位，停手 0.9 秒后切到该频道号 */
function khLiveTuneDigit(d){
  if(!state.movie || !state.movie.live) return;
  clearTimeout(KH_LIVE_TUNE.timer);
  KH_LIVE_TUNE.buf = (KH_LIVE_TUNE.buf + String(d)).slice(-3);
  toast('🔢 输入频道号：' + KH_LIVE_TUNE.buf + '（稍停自动切台）');
  KH_LIVE_TUNE.timer = setTimeout(function(){
    var no = KH_LIVE_TUNE.buf; KH_LIVE_TUNE.buf = '';
    if(!jumpLiveByNo(no)) toast('没有 CH ' + no + ' 这个频道号');
  }, 900);
}
function khLiveJumpPanel(){
  if(!state.movie || !state.movie.live) return;
  var old = document.getElementById('khLiveJump');
  if(old) old.remove();
  var list = state.liveList && state.liveList.length ? state.liveList : allLiveChannels();
  var favIds = getLiveFav();
  var favs = list.filter(function(c){ return favIds.indexOf(c.id) >= 0; }).slice(0, 12);
  var d = document.createElement('div');
  d.id = 'khLiveJump';
  d.setAttribute('style', 'position:fixed;inset:0;z-index:5000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center');
  d.innerHTML = '<div style="background:#1E2230;border:1px solid #2E3448;border-radius:14px;padding:18px;width:min(420px,92vw);color:#E6E9F2">' +
    '<div style="font-size:15px;font-weight:600;margin-bottom:10px">🔢 快速切台</div>' +
    '<input id="khLjNo" type="text" inputmode="numeric" placeholder="输入频道号（如 5 / 12）或频道名，回车切台" autocomplete="off" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #39415A;background:#141824;color:#fff;font-size:15px">' +
    (favs.length ? '<div style="margin-top:12px;font-size:12px;color:#9AA6C4">收藏频道</div><div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">' +
      favs.map(function(c){ return '<button class="qbtn" data-kh-lj="' + esc(String(c.no)) + '">CH ' + String(c.no).padStart(2,'0') + ' ' + esc(c.name) + '</button>'; }).join('') + '</div>' : '') +
    '<div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end"><button class="qbtn" id="khLjClose">关闭</button></div></div>';
  document.body.appendChild(d);
  var inp = document.getElementById('khLjNo');
  setTimeout(function(){ try{ inp.focus(); }catch(e){} }, 50);
  function close(){ if(d.parentNode) d.parentNode.removeChild(d); }
  function go(v){
    v = String(v == null ? '' : v).trim();
    if(!v){ close(); return; }
    close();
    if(!jumpLiveByNo(v)) toast('没有找到频道：' + v);
  }
  inp.addEventListener('keydown', function(ev){
    if(ev.key === 'Enter'){ ev.preventDefault(); ev.stopPropagation(); go(inp.value); }
    else if(ev.key === 'Escape'){ ev.stopPropagation(); close(); }
  });
  d.addEventListener('click', function(ev){
    if(ev.target === d){ close(); return; }
    var b = ev.target.closest && ev.target.closest('[data-kh-lj]');
    if(b){ go(b.getAttribute('data-kh-lj')); return; }
    if(ev.target && ev.target.id === 'khLjClose') close();
  });
}
function updateLiveBar(ch){
  if(!ch) return;
  var e = epgFor(ch, new Date());
  els.lbCh.textContent = 'CH ' + String(ch.no).padStart(2,'0') + ' · ' + ch.name;
  els.lbEpg.textContent = (e.real ? '● ' : '') + '正在直播：' + e.now + '　｜　接下来：' + e.next;
  try { khEnsureEpg(ch); } catch (e2) {}
  var fav = getLiveFav().indexOf(ch.id) >= 0;
  els.lbFav.textContent = fav ? '★ 已收藏' : '☆ 收藏';
  els.lbFav.classList.toggle('on', fav);
}
function toggleLiveFav(id){
  if(!id) return;
  var f = getLiveFav(), i = f.indexOf(id);
  if(i >= 0){ f.splice(i,1); toast('已取消收藏频道'); } else { f.unshift(id); toast('已收藏频道'); }
  setStore('kh_livefav', f.slice(0,50));
  if(state.movie && state.movie.live) updateLiveBar(state.movie.channel);
  render();
}
function addLive(){
  var nEl = document.getElementById('liveName'), uEl = document.getElementById('liveUrl'), gEl = document.getElementById('liveGroupInput');
  if(!nEl || !uEl) return;
  var name = nEl.value.trim(), url = normalizeStreamUrl(uEl.value);
  var group = gEl ? gEl.value.trim().slice(0,12) : '';
  if(!name){ toast('请填频道名称'); return; }
  if(!url){ toast('请填合法的 http(s) 直播地址'); return; }
  var list = getLive();
  for(var i=0;i<list.length;i++){
    if(i !== state.liveEdit && list[i].url === url){ toast('这个直播地址已经在列表里了'); return; }
  }
  var item = {name:name.slice(0,20), url:url, group:group || '我添加的'};
  if(state.liveEdit >= 0 && state.liveEdit < list.length){
    list[state.liveEdit] = item; toast('已保存修改');
  } else {
    list.unshift(item); toast('已添加：' + name);
  }
  setStore('kh_live', list.slice(0,50));
  state.liveEdit = -1;
  render();
}
function delLive(index){
  var list = getLive();
  if(isNaN(index) || index < 0 || index >= list.length) return;
  var removed = list[index], at = index;
  list.splice(index,1);
  setStore('kh_live', list);
  if(state.liveEdit === at) state.liveEdit = -1;
  toast('已删除「' + removed.name + '」', '撤销', function(){
    var cur = getLive(); cur.splice(Math.min(at, cur.length), 0, removed);
    setStore('kh_live', cur.slice(0,50)); toast('已恢复「' + removed.name + '」'); render();
  });
  render();
}
function startEditLive(index){
  var list = getLive();
  if(index < 0 || index >= list.length) return;
  state.liveEdit = index; render();
  var s = list[index];
  var n = document.getElementById('liveName'), u = document.getElementById('liveUrl'), g = document.getElementById('liveGroupInput');
  if(n) n.value = s.name;
  if(u) u.value = s.url;
  if(g) g.value = s.group || '';
  if(n) n.focus();
  els.main.scrollTop = 0;
}
function moveUpLive(index){
  var list = getLive();
  if(index <= 0 || index >= list.length) return;
  var t = list[index]; list[index] = list[index-1]; list[index-1] = t;
  setStore('kh_live', list);
  if(state.liveEdit === index) state.liveEdit = index - 1;
  else if(state.liveEdit === index - 1) state.liveEdit = index;
  render();
}
function exportLiveM3u(){
  var ta = document.getElementById('liveBackup'); if(!ta) return;
  var list = getLive(), text = '#EXTM3U\n';
  for(var i=0;i<list.length;i++){
    var s = list[i];
    text += '#EXTINF:-1 tvg-name="' + s.name.replace(/"/g,'') + '" group-title="' +
            (s.group || '我添加的').replace(/"/g,'') + '",' + s.name + '\n' + s.url + '\n';
  }
  ta.value = text; ta.focus(); ta.select();
  try{ if(navigator.clipboard) navigator.clipboard.writeText(text).catch(function(){}); }catch(e){}
  toast('已导出 ' + list.length + ' 个频道的 M3U，可复制备份');
}
function parseM3u(text){
  var lines = String(text).split(/\r?\n/), out = [], pend = null;
  for(var i=0;i<lines.length;i++){
    var ln = lines[i].trim();
    if(!ln) continue;
    if(/^#EXTINF/i.test(ln)){
      var g = /group-title="([^"]*)"/i.exec(ln);
      var n = /tvg-name="([^"]*)"/i.exec(ln);
      var c = ln.lastIndexOf(',');
      var nm = c >= 0 ? ln.slice(c+1).trim() : '';
      pend = {name:(n && n[1] ? n[1] : nm).slice(0,20), group:(g && g[1] ? g[1] : '我添加的').slice(0,12)};
      continue;
    }
    if(/^https?:\/\//i.test(ln)){
      var u = normalizeStreamUrl(ln);
      if(u){
        out.push({name:(pend && pend.name) || ('频道 ' + (out.length+1)),
                  group:(pend && pend.group) || '我添加的', url:u});
      }
      pend = null;
    }
  }
  return out;
}
function importLiveM3u(){
  var ta = document.getElementById('liveBackup');
  if(!ta || !ta.value.trim()){ toast('请先粘贴 #EXTM3U 播放列表'); return; }
  var incoming = parseM3u(ta.value);
  if(!incoming.length){ toast('没有解析到有效频道（需 #EXTINF + http(s) 地址）'); return; }
  var list = getLive(), added = 0, seen = {};
  for(var i=0;i<list.length;i++) seen[list[i].url] = true;
  for(var j=0;j<incoming.length && list.length < RES_MAX;j++){
    var s = incoming[j];
    if(seen[s.url]) continue;
    seen[s.url] = true;
    list.push({name:s.name, url:s.url, group:s.group}); added++;
  }
  setStore('kh_live', list);
  toast('导入完成，新增 ' + added + ' 个频道');
  render();
}
function clearLive(yes){
  if(!yes){ state.liveConfirmClear = true; render(); return; }
  setStore('kh_live', []);
  state.liveConfirmClear = false; state.liveEdit = -1;
  toast('已清空全部自建频道'); render();
}
function liveAction(act, node){
  var idx;
  if(act === 'live-search-clear'){
    state.liveKeyword = ''; state.liveSearchFocus = false; render();
  } else if(act === 'live-play'){
    var id = node.getAttribute('data-id');
    var all = filteredLive();
    for(var i=0;i<all.length;i++){ if(all[i].id === id){
      if(LIVE_STATUS[id] === false){ toast('「' + all[i].name + '」当前线路暂不可播，可稍后重试或在问题页反馈待补源'); return; }
      openLiveChannel(all[i]); return; } }
  } else if(act === 'live-fav'){
    toggleLiveFav(node.getAttribute('data-id'));
  } else if(act === 'live-only'){
    state.liveOnlyOk = !state.liveOnlyOk; render();
  } else if(act === 'live-group'){
    state.liveGroup = node.getAttribute('data-group'); render();
  } else if(act === 'live-more'){
    state.liveLimit = (state.liveLimit || 120) + 200; render();
  } else if(act === 'live-add'){
    addLive();
  } else if(act === 'live-cancel'){
    state.liveEdit = -1; render();
  } else if(act === 'live-edit'){
    startEditLive(parseInt(node.getAttribute('data-index'), 10));
  } else if(act === 'live-up'){
    moveUpLive(parseInt(node.getAttribute('data-index'), 10));
  } else if(act === 'live-del'){
    delLive(parseInt(node.getAttribute('data-index'), 10));
  } else if(act === 'live-open'){
    idx = parseInt(node.getAttribute('data-index'), 10);
    state.liveGroup = '我添加的';
    var chs = filteredLive();
    if(!isNaN(idx) && chs[idx]) openLiveChannel(chs[idx]);
  } else if(act === 'live-fill'){
    var n = document.getElementById('liveName'), u = document.getElementById('liveUrl'), g = document.getElementById('liveGroupInput');
    if(n) n.value = '我的直播频道';
    if(u) u.value = 'https://你的直播源.m3u8';
    if(g) g.value = '我添加的';
    toast('已填入占位示例，替换成你自己的直播源即可');
  } else if(act === 'live-export'){
    exportLiveM3u();
  } else if(act === 'live-import'){
    importLiveM3u();
  } else if(act === 'live-clear'){
    clearLive(false);
  } else if(act === 'live-clear-yes'){
    clearLive(true);
  } else if(act === 'live-clear-no'){
    state.liveConfirmClear = false; render();
  } else if(act === 'tvbox-refresh'){
    KH_TVBOX.at = 0; khTvboxRefresh();
  } else if(act === 'tvbox-sync'){
    var tbBase = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
    if(!tbBase){ toast('本机中枢未就绪，稍后再试'); return; }
    toast('开始展开多仓并探活，后台运行不影响看片');
    fetch(tbBase + '/api/tvbox/sync', { method:'POST' })
      .then(function(r){ return r.json(); })
      .then(function(){ KH_TVBOX.status = null; khTvboxRefresh(); })
      .catch(function(){ toast('同步请求失败'); });
  } else if(act === 'tvbox-add'){
    var tbNameEl = document.getElementById('tvboxName');
    var tbUrlEl = document.getElementById('tvboxUrl');
    var tbUrl = tbUrlEl ? tbUrlEl.value.trim() : '';
    if(!/^https?:\/\//i.test(tbUrl)){ toast('请粘贴 http(s) 开头的订阅地址'); return; }
    var tbBase2 = (typeof khDlHubBase === 'function') ? khDlHubBase() : '';
    fetch(tbBase2 + '/api/tvbox/subs', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'add', name: tbNameEl ? tbNameEl.value.trim() : '', url: tbUrl })
    }).then(function(r){ return r.json(); }).then(function(j){
      if(!j || !j.ok){ toast((j && j.error) || '添加失败'); return; }
      if(tbNameEl) tbNameEl.value = ''; if(tbUrlEl) tbUrlEl.value = '';
      KH_TVBOX.status = j; khTvboxPaint(); toast('订阅已添加，开始首次同步');
      return fetch(tbBase2 + '/api/tvbox/sync', { method:'POST' });
    }).catch(function(){ toast('添加失败'); });
  }
}

var RATES = [0.75, 1, 1.25, 1.5, 2];
var SAMPLE_STREAMS = [];



/* ---------------- 启动补发（1.7.85 优化） ----------------
   上次上报失败留下 pending 水位时，启动 8 秒后重试一次；无待发会自动跳过。
   客户纯净版默认不在 enabled，只有用户显式开启才会走到这里。 */
try{
  if(getStore('kh_issue_pending_v1', null) && issueRemoteCfg().enabled){
    setTimeout(function(){ issueRemoteSend(false); }, 8000);
  }
}catch(e){}

/* ---------------- 商店纯净变体（1.7.108）：清空一切预置内容 ----------------
   本块在 kh-config.js 末尾执行（早于 kh-core / kh-app），把硬编码的预置平台、
   直播频道、内置种子、搜索模板、快捷入口全部清空。配合各 apply / seed / getWhList
   的 KH_STORE 闸，商店包内不残留任何在线内容入口。私发版不注入旗标，不受影响。 */
if(window.KH_STORE){
  try{
    BUILTIN_SITES = [];
    LIVE_CHANNELS = [];
    SEED_SITES = [];
    SEED_WH_APIS = [];
    SEARCH_TPL = {};
    window.KH_QUICK = {};
    window.__KID_ALL_LIVE = [];
  }catch(e){}
}

/* ---------------- 异常离线落盘 + 联网即时补传（1.7.132） ----------------
   借鉴 Sentry「异常离线落盘、联网补传」：脚本错误 / Promise 拒绝 / 云端同步失败
   也走 issuePush，与播放、网络类问题共用同一队列，所以断网时照样落 localStorage，
   由 issueRemoteSend 增量补发（带版本与页面上下文），不依赖实时联网。
   风暴保护沿用 issuePush 自带口径（同类 1 小时内超阈值只加计数）。 */
(function(){
  if(window.__khErrHookOn) return;
  window.__khErrHookOn = true;
  function hook(kind, msg, code){
    try{ if(typeof issuePush === 'function') issuePush(kind, msg, {code: code}); }catch(e){}
  }
  /* 捕获阶段：既能接脚本异常，也能接 img/script/link/video 的资源加载失败 */
  window.addEventListener('error', function(ev){
    try{
      if(!ev) return;
      var tg = ev.target;
      if(tg && tg !== window && tg.tagName){
        var t = String(tg.tagName).toLowerCase();
        if(t === 'img' || t === 'script' || t === 'link' || t === 'video' || t === 'audio'){
          hook('资源', '加载失败：' + t + ' ' + (tg.src || tg.href || ''));
          return;
        }
      }
      var m = String(ev.message || (ev.error && ev.error.message) || '脚本错误').slice(0, 200);
      var at = ev.filename ? (' @' + String(ev.filename).split('/').pop() + ':' + (ev.lineno || 0)) : '';
      hook('脚本', m + at, 'js');
    }catch(e){}
  }, true);
  window.addEventListener('unhandledrejection', function(ev){
    try{
      var r = ev && ev.reason;
      var nm = String((r && r.name) || '');
      var m = (r && (r.message || r.msg)) || r || 'Promise 未处理拒绝';
      if(typeof m !== 'string'){ try{ m = JSON.stringify(m); }catch(e2){ m = String(m); } }
      /* 1.7.138：播放器时序噪音不上红条。play() 被 pause() / 切源 / 切前后台打断
         会抛 AbortError（Chrome 的 "The play() request was interrupted by a call to pause()"），
         这是正常时序而不是故障；以前直接当错误盖在画面上，用户以为播放坏了
         （设备实测：误触后红条 + 画面停在 00:00 无法恢复）。只静默丢弃，不记问题队列。 */
      if(nm === 'AbortError' || nm === 'NotAllowedError' ||
         /play\(\) request was interrupted|The play\(\) request|AbortError|NotAllowedError/i.test(String(m))){
        return;
      }
      hook('异步', String(m).slice(0, 200), 'promise');
    }catch(e){}
  });
})();
/* 网络恢复即补发：不再等下一次启动 */
try{
  window.addEventListener('online', function(){
    try{
      if(issueRemoteCfg().enabled && issueList().length) issueRemoteSend(false);
    }catch(e){}
  });
}catch(e){}



/* ---------------- 1.7.153 Web 层定向热补丁 ----------------
   启动后带设备指纹（平台 / 架构 / 版本 / 内存档）向中枢 /api/hotpatch/check 查询；
   完全匹配才下载 JS/CSS 小文件，逐个校验 SHA-256（安全上下文下）后应用。
   匹配不上 / 校验失败 / 网络失败：静默跳过，不影响正常启动。 */
var KH_HOTPATCH = { applied: '', files: [], err: '' };
function khHotPlatform(){
  try{
    var d = window.KH_DEVICE || {};
    var mark = String(d.osFullName || '') + ' ' + String(d.deviceType || '') + ' ' + String(d.bundle || '');
    if(/harmony|kaihong|openharmony/i.test(mark)) return 'harmony';
    var ua = String(navigator.userAgent || '');
    if(/OpenHarmony|ArkWeb/i.test(ua)) return 'harmony';
    if(/Windows/i.test(ua)) return 'windows';
    if(/Mac OS X|Macintosh/i.test(ua)) return 'macos';
    if(/Linux/i.test(ua)) return 'linux';
    if(/Android/i.test(ua)) return 'android';
  }catch(e){}
  return 'web';
}
function khHotFingerprint(){
  var d = window.KH_DEVICE || {};
  var ver = '';
  try{ ver = String(window.KH_APP_VERSION || d.appVersion || (window.KH_STORE_META && KH_STORE_META.ver) || ''); }catch(e){}
  var arch = String(d.abi || '').toLowerCase();
  /* 桌面版壳层把 abi 写成 web，这里从 UA 补一个真实架构，便于按 x64 / arm64 定向 */
  if(!arch || arch === 'web'){
    var ua = String(navigator.userAgent || '');
    if(/Windows/i.test(ua)) arch = /ARM64|aarch64/i.test(ua) ? 'arm64' : (/WOW64|Win64|x64|x86_64/i.test(ua) ? 'x64' : 'ia32');
    else if(/Mac OS X|Macintosh/i.test(ua)) arch = /ARM|arm64/i.test(ua) ? 'arm64' : 'x64';
    else if(/aarch64|arm64/i.test(ua)) arch = 'arm64';
  }
  return {
    platform: khHotPlatform(),
    arch: arch,
    tier: String(d.tier || '').toLowerCase(),
    version: ver.replace(/^v/i, ''),
    appCode: Number(d.appCode) || 0
  };
}
function khHotDecode(buf){
  try{ return new TextDecoder('utf-8').decode(buf); }
  catch(e){
    var u8 = new Uint8Array(buf), s = '';
    for(var i=0;i<u8.length;i++) s += String.fromCharCode(u8[i]);
    try{ return decodeURIComponent(escape(s)); }catch(e2){ return s; }
  }
}
/* 1.7.160 客户端验签。补丁最终是 new Function 执行，等于远程代码执行。
   只校验 SHA-256 只证明「文件没传坏」——链路上换掉补丁再重算哈希照样能过。
   公钥编进包，私钥只在开发机；验不过整条补丁丢弃，绝不执行。
   对应服务端 server/hotpatch.js 的 canonPayload / signItem（RSA-SHA256，PKCS#1 v1.5）。 */
var KH_HOTPATCH_PUB = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAt4btgsOdrI0PVMP5nncCD9ySOlDVO7RMYreM5UVws84M/hr6Es92CAFqqYH9X/Zk46L3/MSrxX6UmLbv1bncGOzCF0/PE7519hSYdQf95jt7/XJTj/RgsZ4Sw450e08gVhB8qvgOiDnJFzDm5cPfjxyGJmX/xCLukLef5CJIP9hSipJAaeinINegvgT229BxrfjZZn2L8eU22AB7/Uz1H6IKhM93GW8qEJNCMpnyie6nzjkZbsLrkdhzx7BHzz31rhiGI0NcAW65TZr4fsU+3g5FPEBi5okAxZfmy3x0rAudP0/b8NIsZLqcWwEs0ac3IN4SZ/MNVXDN/3M+fJT7ewIDAQAB';
function khHotB64(s){
  try{
    var bin = atob(String(s || ''));
    var u8 = new Uint8Array(bin.length);
    for(var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }catch(e){ return null; }
}
function khHotVerify(p){
  /* 没有 SubtleCrypto 就当作验不了：宁可不下发，也不执行来源不明的代码 */
  var sub = (window.crypto && window.crypto.subtle) || null;
  if(!sub || !p || !p.sig || !p.sigPayload) return Promise.resolve(false);
  var der = khHotB64(KH_HOTPATCH_PUB), sig = khHotB64(p.sig);
  if(!der || !sig) return Promise.resolve(false);
  var data;
  try{ data = new TextEncoder().encode(String(p.sigPayload)); }
  catch(e){ return Promise.resolve(false); }
  return sub.importKey('spki', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    .then(function(k){ return sub.verify({ name: 'RSASSA-PKCS1-v1_5' }, k, sig, data); })
    .catch(function(){ return false; });
}
function khHotpacthApplyList(p, list){
  list.forEach(function(f){
    if(/\.css$/i.test(f.path)){
      var st = document.createElement('style');
      st.setAttribute('data-kh-hotpatch', p.id);
      st.textContent = f.text;
      document.head.appendChild(st);
    } else if(/\.js$/i.test(f.path)){
      var ok = false;
      try{ (new Function(f.text + '\n//# sourceURL=kh_hotpatch_' + p.id + '_' + f.path))(); ok = true; }catch(e){ ok = false; }
      if(!ok){
        try{ var sc = document.createElement('script'); sc.setAttribute('data-kh-hotpatch', p.id); sc.textContent = f.text; document.head.appendChild(sc); }catch(e2){}
      }
    }
  });
  KH_HOTPATCH.applied = p.id;
  KH_HOTPATCH.files = list.map(function(f){ return f.path; });
  try{ console.log('[热补丁] 已应用 ' + p.id + '：' + KH_HOTPATCH.files.join(', ')); }catch(e){}
}
function khHotpatchBoot(){
  if(!window.fetch) return;
  var base = '';
  try{ base = khVodHubBase(); }catch(e){}
  if(!base) return;
  var fp = khHotFingerprint();
  var did = '';
  try{ did = issueDeviceId(); }catch(e){}
  var qs = 'platform=' + encodeURIComponent(fp.platform) + '&arch=' + encodeURIComponent(fp.arch) +
    '&version=' + encodeURIComponent(fp.version) + '&appCode=' + fp.appCode + '&tier=' + encodeURIComponent(fp.tier) +
    '&deviceId=' + encodeURIComponent(did);
  fetch(base + '/api/hotpatch/check?' + qs, { cache: 'no-store' }).then(function(r){ return r.ok ? r.json() : null; }).then(function(d){
    /* 1.7.163 灰度：这台机器暂时不在灰度范围内 —— 只记一条日志，不重试、不提示用户 */
    if(d && d.ok && !d.patch && d.held === 'rollout'){
      if(!khHotpatchBoot._heldLogged){
        khHotpatchBoot._heldLogged = true;
        try{ console.log('[热补丁] 灰度未命中 ' + d.heldId + '（' + d.rollout + '% · 本机桶 ' + d.bucket + '），等放开后再取'); }catch(e){}
      }
      return;
    }
    if(!d || !d.ok || !d.patch || !Array.isArray(d.patch.files) || !d.patch.files.length) return;
    var p = d.patch;
    if(KH_HOTPATCH.applied === p.id) return;
    /* 先验签再下载：验不过连文件都不拉，避免把可疑内容读进内存 */
    return khHotVerify(p).then(function(good){
      if(!good){
        KH_HOTPATCH.err = '验签失败，已拒绝 ' + p.id;
        try{ console.warn('[热补丁] 验签失败，已拒绝执行：' + p.id); }catch(e){}
        return;
      }
      return Promise.all(p.files.map(function(f){
      var url = /^https?:\/\//i.test(f.url) ? f.url : (base + f.url);
      return fetch(url, { cache: 'no-store' }).then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
        .then(function(buf){
          var verify = Promise.resolve('');
          try{
            if(window.crypto && crypto.subtle && crypto.subtle.digest){
              verify = crypto.subtle.digest('SHA-256', buf).then(function(h){
                var hex = Array.prototype.map.call(new Uint8Array(h), function(b){ return ('0' + b.toString(16)).slice(-2); }).join('');
                if(f.sha256 && hex !== f.sha256) throw new Error('校验不一致：' + f.path);
                return hex;
              });
            }
          }catch(e0){}
          return verify.then(function(){ return { path: f.path, text: khHotDecode(buf) }; });
        });
      }));
    }).then(function(list){ if(list && list.length) khHotpacthApplyList(p, list); });
  }).catch(function(e){ KH_HOTPATCH.err = String((e && e.message) || e); });
}
try{ setTimeout(function(){ try{ khHotpatchBoot(); }catch(e){} }, 1500); }catch(e){}

/* ---------------- 1.7.158 品牌副标题按平台显示 ----------------
   index.html 以前写死「KaihongOS · 点击即播」，Windows / macOS 客户机上照抄了开鸿品牌，
   卸载重装或清缓存后会复现（热补丁只治当时那一份）。这里改成运行期按平台落文案：
   开鸿 / ArkWeb 设备保持 KaihongOS，桌面端显示「桌面版」。HTML 里只留中性的「点击即播」。 */
function khPaintBrandSub(){
  try{
    var el = document.querySelector('.brand-sub');
    if(!el) return;
    var ua = String(navigator.userAgent || '');
    var hp = !!window.KH_HARMONY || /ArkWeb|OpenHarmony|HarmonyOS|KaihongOS/i.test(ua);
    var want = hp ? 'KaihongOS · 点击即播' : '桌面版 · 点击即播';
    if(String(el.textContent || '') !== want) el.textContent = want;
  }catch(e){}
}
try{
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', khPaintBrandSub);
  else khPaintBrandSub();
  /* 顶栏是静态节点，正常不会重绘；补一次延迟兜住慢启动。 */
  setTimeout(khPaintBrandSub, 800);
}catch(e){}

/* ---------------- 1.7.161 内置片库在线自更新 ----------------
   开鸿端启动 5 秒后（不抢首屏）向中枢要一次最新片单，覆盖本地缓存；
   6 小时内不重复拉。拉不到就继续用包内 seed，页面上不受影响。 */
try{
  if(khSeedCapable()){
    setTimeout(function(){ try{ khSeedSync(); }catch(e){} }, 5000);
  }
}catch(e){}

/* ---------------- 随包直播频道池（1.7.204） ----------------
   开鸿端没有中枢，khSyncClbug 拿不到 /api/live/all，只能吃硬编码那 95 个频道，
   而桌面端能到 400+。构建时用 scripts/build-kh-live-seed.js 把桌面端的合并探活池
   导出成 kh-live-seed.json 打进包，这里读出来喂给 khClbugMerge —— URL 清洗、
   CCTV 编号校验、「探活源前置到试播顺序」那套逻辑全部复用，不另写一份。
   商店纯净变体（KH_STORE）不加载，保持无在线内容入口。 */
function khLiveSeedPull(){
  if(window.KH_STORE) return;
  var u = 'kh-live-seed.json';
  try{ u = new URL('kh-live-seed.json', location.href).href; }catch(e){}
  khSeedFetchText(u, { tries: 2, timeout: 8000 }, 'www/kh-live-seed.json').then(function(txt){
    var j = null;
    try{ j = JSON.parse(txt); }catch(e){ throw new Error('解析失败'); }
    var list = (j && Array.isArray(j.channels)) ? j.channels : [];
    if(!list.length) throw new Error('池子里没有频道');
    var before = LIVE_CHANNELS.length, n = 0;
    try{ n = khClbugMerge(list); }catch(e){ n = 0; }
    khLog('INFO', 'live', '随包直播池：池内 ' + list.length + ' 个 · 合并新增 ' + n + ' 个 · 频道总数 ' + before + ' → ' + LIVE_CHANNELS.length);
    try{ if(typeof render === 'function' && typeof state !== 'undefined' && state && state.view === 'live') render(); }catch(e){}
  }).catch(function(e){
    khLog('WARN', 'live', '随包直播池读取失败 ' + String((e && e.message) || e));
  });
}
try{ setTimeout(khLiveSeedPull, 1200); }catch(e){}