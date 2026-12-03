/* 原生与页面共享的最小状态（避免 ability 与 UI 之间跨层取值） */
export class KhBridgeStore {
  static canBack: boolean = false;
  static orientation: string = '';
  /* 「平台浏览」页在场时置 true：返回键交给浏览页自己处理，不再被首页的 canBack 拦走 */
  static browserActive: boolean = false;
  /* F03 原生侧收集的页面 / 播放错误：每条 kind␟code␟msg␟url，
     由主页 KaihongBridge.pullIssues() 回推 Web 问题中心，落本机诊断（不含片名与完整链接）。 */
  static issues: string[] = [];

  private static cleanIssueField(s: string): string {
    return String(s || '').replace(/\u0002/g, ' ').slice(0, 160);
  }

  static pushIssue(kind: string, code: string, msg: string, url: string): void {
    try {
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
