import AbilityConstant from '@ohos.app.ability.AbilityConstant';
import UIAbility from '@ohos.app.ability.UIAbility';
import Want from '@ohos.app.ability.Want';
import window from '@ohos.window';
import display from '@ohos.display';
import hilog from '@ohos.hilog';
import deviceInfo from '@ohos.deviceInfo';
import bundleManager from '@ohos.bundle.bundleManager';
/* 1.7.169：后台音频长时任务。这两个模块在旧系统上可能不存在，
   所以只做"取到就用"，取不到静默降级（不影响起播）。 */
import backgroundTaskManager from '@ohos.resourceschedule.backgroundTaskManager';
import wantAgent from '@ohos.app.ability.wantAgent';
import { KhBridgeStore } from '../common/KhBridgeStore';
import { KhDiag } from '../common/KhDiag';
import { KhHwDec } from '../common/KhHwDec';

/* 窗口管理桥（原生侧）
   1) 全屏：布局铺满 + 隐藏状态栏/导航栏，安全区由 avoidAreaChange 实时推给网页
   2) 方向：默认横屏观影；网页可通过 KHNative.setOrientation 切 portrait / landscape / auto
   3) 返回键：网页声明"还能退一层"（KHNative.setBackHandle(true)）时拦下返回键转交网页，
      否则按系统默认退出，不会被网页误吞 */
export default class EntryAbility extends UIAbility {
  private win: window.Window | null = null;
  private capsJson: string = '';
  /* 深开鸿桌面版（x86 / 2in1）与平板、TV 的窗口策略不同：
     桌面版保留系统标题栏并最大化，不能铺满全屏、更不能隐藏系统栏，
     否则窗口没有关闭/拖动入口，用户只能靠任务管理器退出。 */
  private isDesktop: boolean = EntryAbility.computeDesktop();
  /* 1.7.169 后台音频：bgRunning 记录长时任务是否真的申请到了，
     避免每次播放/暂停都重复申请（重复申请会返回 9800005 之类的错误码）。 */
  private bgRunning: boolean = false;
  /* 1.7.169 深链：应用冷启动时 want 里的 honghub:// 地址先存下，
     等窗口起来、网页注册监听后由 khRequestDeepLink 主动取走。
     直接 emit 会丢——那时页面还没加载完。 */
  private pendingUri: string = '';

  private static computeDesktop(): boolean {
    let t: string = String(deviceInfo.deviceType || '').toLowerCase();
    return t === '2in1' || t === 'pc' || t === 'default';
  }

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(0x0000, 'HongHub', '%{public}s', 'HongHub-Harmony onCreate');
    /* 诊断日志：先判上次是否正常退出（run.flag 还在 = 崩溃 / 强杀 / 断电），再写本轮标记。
       全程 try 包裹——取不到目录就静默降级为"无日志"，不能因此起不来。 */
    try {
      KhDiag.init(this.context.filesDir);
      let ver: string = '';
      try {
        let bi = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
        ver = String(bi.versionName || '');
      } catch (e) {
        ver = '';
      }
      KhDiag.begin(ver);
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'diag init failed: %{public}s', JSON.stringify(e));
    }
    /* 1.7.169：深链参数先存起来，等页面注册监听后再取（页面加载晚于 onCreate） */
    try {
      this.pendingUri = String((want && want.uri) ? want.uri : '');
    } catch (e) {
      this.pendingUri = '';
    }
    /* 1.7.169：后台音频长时任务开关。网页在真正起播/暂停时各发一次，
       不是每次 play/pause 抖动都发——页面侧已做去重。 */
    try {
      this.context.eventHub.on('khKeepAlive', (v: string) => {
        if (String(v) === '1') {
          this.startKeepAlive();
        } else {
          this.stopKeepAlive();
        }
      });
      this.context.eventHub.on('khRequestDeepLink', () => {
        try {
          this.context.eventHub.emit('khDeepLink', this.pendingUri);
        } catch (e) {
        }
      });
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'eventHub listen failed: %{public}s', JSON.stringify(e));
    }
  }

  /* 应用已在运行时用户又点了一次 honghub:// 链接（launchType=singleton 走这里，
     不会重建 Ability）。这时页面已经在监听，直接推过去即可。 */
  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    try {
      this.pendingUri = String((want && want.uri) ? want.uri : '');
    } catch (e) {
      this.pendingUri = '';
    }
    try {
      this.context.eventHub.emit('khDeepLink', this.pendingUri);
    } catch (e) {
    }
  }

  /* 申请后台长时任务（AUDIO_PLAYBACK）。申请成功后才能"切后台继续出声"，
     否则页面一进后台就被系统挂起。失败只打日志：客户机不同系统版本行为不同，
     不能因为申请不到就不让播。 */
  private startKeepAlive(): void {
    if (this.bgRunning) {
      return;
    }
    this.doStartKeepAlive();
  }

  private async doStartKeepAlive(): Promise<void> {
    try {
      let wantInfo: Want = {
        bundleName: 'com.honghub.harmony',
        abilityName: 'EntryAbility'
      };
      let info: wantAgent.WantAgentInfo = {
        wants: [wantInfo],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 100,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      /* 不显式标注 WantAgent 类型：本 SDK 的 wantAgent 模块没有导出这个类型名
         （只有 getWantAgent 等函数），写上去会直接编译失败。让 TS 自行推断。 */
      const agent = await wantAgent.getWantAgent(info);
      await backgroundTaskManager.startBackgroundRunning(this.context,
        backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK, agent);
      this.bgRunning = true;
      hilog.info(0x0000, 'HongHub', '%{public}s', 'keepAlive: background audio running');
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'keepAlive start failed: %{public}s', JSON.stringify(e));
    }
  }

  private stopKeepAlive(): void {
    if (!this.bgRunning) {
      return;
    }
    this.doStopKeepAlive();
  }

  private async doStopKeepAlive(): Promise<void> {
    try {
      await backgroundTaskManager.stopBackgroundRunning(this.context);
      hilog.info(0x0000, 'HongHub', '%{public}s', 'keepAlive: background audio stopped');
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'keepAlive stop failed: %{public}s', JSON.stringify(e));
    }
    this.bgRunning = false;
  }

  onDestroy(): void {
    hilog.info(0x0000, 'HongHub', '%{public}s', 'HongHub-Harmony onDestroy');
    /* 进程要走了，长时任务必须主动停，否则系统会认为本应用一直在后台跑音频 */
    this.stopKeepAlive();
    try {
      KhDiag.end();
    } catch (e) {
    }
  }

  /* 自动适配操作系统：不假设某个 API 一定存在，逐个探测，把"这台机器实际支持什么"
     编成能力表推给网页。旧系统（API 11/12）少哪个能力就少用哪个，页面按表降级。 */
  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(0x0000, 'HongHub', '%{public}s', 'onWindowStageCreate');
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(0x0000, 'HongHub', 'Failed to load content. Cause: %{public}s', JSON.stringify(err));
        return;
      }
    });
    /* 1.7.158（#62）：桌面形态下窗口最小化不会再走 onBackground（窗口化应用切到别的窗口
       仍算前台），只能靠窗口阶段事件。HIDDEN = 最小化 / 被隐藏，这时才暂停；
       INACTIVE 只代表失去焦点（点一下别的窗口），暂停会误伤，不处理。 */
    try {
      windowStage.on('windowStageEvent', (ev: window.WindowStageEventType) => {
        try {
          if (ev === window.WindowStageEventType.HIDDEN) {
            this.context.eventHub.emit('khPageState', 'background');
            hilog.info(0x0000, 'HongHub', '%{public}s', 'windowStageEvent HIDDEN → 通知页面暂停');
          } else if (ev === window.WindowStageEventType.SHOWN || ev === window.WindowStageEventType.ACTIVE) {
            this.context.eventHub.emit('khPageState', 'foreground');
          }
        } catch (e) {
        }
      });
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'windowStageEvent unavailable: %{public}s', JSON.stringify(e));
    }
    let caps: Record<string, string> = {
      'sdk': String(deviceInfo.sdkApiVersion || 0),
      'osVersion': String(deviceInfo.distributionOSVersion || ''),
      'osName': String(deviceInfo.distributionOSName || deviceInfo.osFullName || ''),
      'deviceType': String(deviceInfo.deviceType || ''),
      'fullscreen': '0',
      'hideBars': '0',
      'avoidArea': '0',
      'orientation': '0',
      'backKey': '1',
      'desktop': this.isDesktop ? '1' : '0',
      'maximize': '0'
    };
    try {
      let w: window.Window = windowStage.getMainWindowSync();
      this.win = w;
      caps['desktop'] = this.isDesktop ? '1' : '0';
      if (this.isDesktop) {
        /* 桌面形态（KaihongOS 桌面版 x86）：最大化但保留系统标题栏 / 系统栏，
           不做布局全屏、不隐藏系统栏，保证窗口可拖动、可关闭。 */
        caps['fullscreen'] = '0';
        caps['hideBars'] = '0';
        try {
          w.maximize();
          caps['maximize'] = '1';
        } catch (e) {
          hilog.warn(0x0000, 'HongHub', 'maximize unavailable: %{public}s', JSON.stringify(e));
        }
      } else {
        // 1) 全屏布局：没有这个方法就保持系统默认布局，不阻断启动
        try {
          w.setWindowLayoutFullScreen(true);
          caps['fullscreen'] = '1';
        } catch (e) {
          hilog.warn(0x0000, 'HongHub', 'setWindowLayoutFullScreen unavailable: %{public}s', JSON.stringify(e));
        }
        // 2) 隐藏系统栏：部分旧系统不支持空数组，失败就退回只隐藏导航栏
        try {
          w.setWindowSystemBarEnable([]);
          caps['hideBars'] = '1';
        } catch (e) {
          try {
            w.setWindowSystemBarEnable(['navigation']);
            caps['hideBars'] = '1';
          } catch (e2) {
            hilog.warn(0x0000, 'HongHub', 'setWindowSystemBarEnable unavailable');
          }
        }
      }
      // 3) 安全区监听：拿得到就实时推，拿不到由网页用 CSS env() 兜底
      try {
        let sys: window.AvoidArea = w.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
        caps['avoidArea'] = '1';
        this.emitAvoidArea(w, sys);
        w.on('avoidAreaChange', () => {
          this.emitAvoidArea(w, null);
        });
      } catch (e) {
        hilog.warn(0x0000, 'HongHub', 'avoidArea unavailable, 网页将用 env(safe-area-inset) 兜底');
      }
      // 4) 方向：桌面窗口跟随系统自由缩放，不锁横屏；平板 / TV 能设才设，设不了就跟随系统
      if (this.isDesktop) {
        caps['orientation'] = '0';
      } else {
        try {
          w.setPreferredOrientation(window.Orientation.LANDSCAPE);
          caps['orientation'] = '1';
        } catch (e) {
          hilog.warn(0x0000, 'HongHub', 'setPreferredOrientation unavailable');
        }
      }
      this.context.eventHub.on('khSetOrientation', (mode: string) => {
        this.applyOrientation(String(mode));
      });
      this.context.eventHub.on('khRequestAvoidArea', () => {
        if (this.win) {
          this.emitAvoidArea(this.win, null);
        }
      });
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'window bridge init failed: %{public}s', JSON.stringify(e));
    }
    // 能力表最后推：页面无论早晚打开都能拿到同一份
    /* 1.7.158（#60/#63）：架构、显示参数、解码档一次性推全。
       以前页面只能靠 UA 猜架构（开鸿 UA 不带位数 → 记成 unknown），
       屏幕也只能拿 window.innerWidth（1366×685 是扣掉标题栏后的窗口，不是屏幕）。 */
    try {
      caps['abi'] = String(deviceInfo.abiList || '');
      caps['osBuild'] = String(deviceInfo.displayVersion || deviceInfo.osFullName || '');
      caps['apiReal'] = String(deviceInfo.sdkApiVersion || 0);
    } catch (e) {
    }
    try {
      let disp = display.getDefaultDisplaySync();
      caps['screenW'] = String(disp.width || 0);
      caps['screenH'] = String(disp.height || 0);
      caps['density'] = String(disp.densityPixels || 0);
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'display caps unavailable: %{public}s', JSON.stringify(e));
    }
    try {
      let hw: Record<string, string> = JSON.parse(KhHwDec.probe()) as Record<string, string>;
      caps['decode'] = String(hw['verdict'] || 'unknown');
      caps['decodeWhy'] = String(hw['reason'] || '').slice(0, 60);
    } catch (e) {
    }
    caps['deepLink'] = this.pendingUri;
    this.capsJson = JSON.stringify(caps);
    try {
      this.context.eventHub.emit('khCaps', this.capsJson);
      this.context.eventHub.on('khRequestCaps', () => {
        try {
          this.context.eventHub.emit('khCaps', this.capsJson);
        } catch (e) {
        }
      });
    } catch (e) {
    }
  }

  onWindowStageDestroy(): void {
    this.win = null;
  }

  onForeground(): void {
    try {
      KhDiag.setPhase('foreground');
    } catch (e) {
    }
    /* 1.7.158（#62）：回前台通知页面，页面据此决定要不要恢复播放 */
    try {
      this.context.eventHub.emit('khPageState', 'foreground');
    } catch (e) {
    }
  }

  onBackground(): void {
    /* 记成后台：系统回收后台进程属正常调度，下次启动不会误报"上次非正常退出" */
    try {
      KhDiag.setPhase('background');
    } catch (e) {
    }
    /* 1.7.158（#62）：切后台立刻让页面暂停播放并停分片加载，
       以前只记 phase，最小化后仍在拉流耗流量。 */
    try {
      this.context.eventHub.emit('khPageState', 'background');
    } catch (e) {
    }
  }

  private applyOrientation(mode: string): void {
    if (!this.win) {
      return;
    }
    // 桌面窗口由用户自由缩放，不响应横竖屏锁定请求
    if (this.isDesktop) {
      return;
    }
    let target: window.Orientation = window.Orientation.UNSPECIFIED;
    if (mode === 'portrait') {
      target = window.Orientation.PORTRAIT;
    } else if (mode === 'landscape') {
      target = window.Orientation.LANDSCAPE;
    }
    try {
      this.win.setPreferredOrientation(target);
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'setPreferredOrientation failed: %{public}s', JSON.stringify(e));
    }
  }

  /* 安全区（vp）：状态栏/刘海/手势条，网页按这个值做 padding，避免内容被压住。
     sys0 传已取到的值可省一次系统调用；取不到刘海（旧系统无 TYPE_CUTOUT）时按 0 处理。 */
  private emitAvoidArea(w: window.Window, sys0: window.AvoidArea | null): void {
    try {
      let sys: window.AvoidArea = sys0 !== null ? sys0 : w.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      let cutTop: number = 0;
      let cutBottom: number = 0;
      let cutLeft: number = 0;
      let cutRight: number = 0;
      try {
        let cut: window.AvoidArea = w.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
        cutTop = cut.topRect.height;
        cutBottom = cut.bottomRect.height;
        cutLeft = cut.leftRect.width;
        cutRight = cut.rightRect.width;
      } catch (e) {
        // 旧系统没有挖孔区，忽略
      }
      let top: number = Math.max(sys.topRect.height, cutTop);
      let bottom: number = Math.max(sys.bottomRect.height, cutBottom);
      let left: number = Math.max(sys.leftRect.width, cutLeft);
      let right: number = Math.max(sys.rightRect.width, cutRight);
      let obj: Record<string, number> = {
        'top': top,
        'bottom': bottom,
        'left': left,
        'right': right
      };
      this.context.eventHub.emit('khAvoidArea', JSON.stringify(obj));
    } catch (e) {
      hilog.warn(0x0000, 'HongHub', 'emitAvoidArea failed: %{public}s', JSON.stringify(e));
    }
  }

  onBackPressed(): boolean {
    /* 平台浏览页在场：返回键由页面 onBackPress 先处理，这里必须放行。
       否则首页残留的 canBack=true 会把按键吞掉，浏览页出现「按返回没反应」。 */
    if (KhBridgeStore.browserActive) {
      return false;
    }
    if (KhBridgeStore.canBack) {
      try {
        this.context.eventHub.emit('khBack', '');
      } catch (e) {
      }
      return true;
    }
    return false;
  }
}
