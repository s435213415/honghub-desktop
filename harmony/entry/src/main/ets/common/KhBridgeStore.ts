/* 原生与页面共享的最小状态（避免 ability 与 UI 之间跨层取值） */
export class KhBridgeStore {
  static canBack: boolean = false;
  static orientation: string = '';
  /* 「平台浏览」页在场时置 true：返回键交给浏览页自己处理，不再被首页的 canBack 拦走 */
  static browserActive: boolean = false;
  /* F03 原生侧收集的页面 / 播放错误：每条 kind␟code␟msg␟url，
     由主页 KaihongBridge.pullIssues() 回推 Web 问题中心，落本机诊断（不含片名与完整链接）。 */
  static issues: string[] = [];
  /* 1.7.126：入队节流 —— 同一 kind+code+url 60 秒内只记一次。
     实测一轮诊断里 401 被记了 166 次（全是同一中枢地址的静态资源请求），
     把真问题（源失效、播放失败）全埋了。 */
  private static recentKeys: Map<string, number> = new Map<string, number>();
  private static readonly THROTTLE_MS: number = 60000;

  private static cleanIssueField(s: string): string {
    return String(s || '').replace(/\u0002/g, ' ').slice(0, 160);
  }

  static pushIssue(kind: string, code: string, msg: string, url: string): void {
    try {
      const key: string = kind + '\u0002' + code + '\u0002' + url;
      const now: number = Date.now();
      const last: number = KhBridgeStore.recentKeys.get(key) || 0;
      if (now - last < KhBridgeStore.THROTTLE_MS) {
        return;
      }
      KhBridgeStore.recentKeys.set(key, now);
      if (KhBridgeStore.recentKeys.size > 200) {
        KhBridgeStore.recentKeys.clear();
      }
      const row: string = [
        KhBridgeStore.cleanIssueField(kind),
        KhBridgeStore.cleanIssueField(code),
        KhBridgeStore.cleanIssueField(msg),
        KhBridgeStore.cleanIssueField(url)
      ].join('\u0002');
      KhBridgeStore.issues.push(row);
      if (KhBridgeStore.issues.length > 40) {
        KhBridgeStore.issues.shift();
      }
    } catch (e) {
    }
  }

  static drainIssues(): string[] {
    const out: string[] = KhBridgeStore.issues.slice();
    KhBridgeStore.issues = [];
    return out;
  }
}
