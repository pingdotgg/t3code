import { webview } from '@kit.ArkWeb';
import { url } from '@kit.ArkTS';
import { connection } from '@kit.NetworkKit';
import { HostStore, parseTvHost, TvHostTarget } from '../data/HostStore';
import { TvWebLifecycle } from '../entryability/EntryAbility';

const NIGHT = '#0c0b16';
const SILK = '#8b5cf6';
const INK = '#f6f2ff';
const MUTED = '#bcb3cc';
const ERROR = '#ffc4cc';
const SURFACE = '#382b51';
const RESUME_EVENT = 'window.dispatchEvent(new CustomEvent("y3-tv-resume"));';
const HANDLE_TV_BACK = '(() => { if (typeof window.y3TvBack === "function") return window.y3TvBack(); ' +
  'const dialog = document.querySelector("dialog[data-tv-ambient][open]"); ' +
  'return dialog ? !dialog.dispatchEvent(new Event("cancel", { cancelable: true })) : false; })()';

interface TvWebProxyUrl {
  scheme: string;
  host: string;
  port: string;
  path: string;
}

interface TvWebProxyAllowList {
  urlPermissionList: TvWebProxyUrl[];
}

interface TvWebProxyPermission {
  javascriptProxyPermission: TvWebProxyAllowList;
}

class TvWebSession {
  readonly controller = new webview.WebviewController();
  readonly proxyPermission: string;
  readonly origin: string;
  readonly pairingUrl: string;
  readonly startUrl: string;
  waitingForPair: boolean;
  ready = false;
  checkingBack = false;

  constructor(target: TvHostTarget) {
    this.origin = target.origin;
    this.pairingUrl = target.pairingUrl;
    this.startUrl = target.pairingUrl || target.origin + '/tv';
    this.waitingForPair = !!target.pairingUrl;
    const host = url.URL.parseURL(target.origin);
    const permission: TvWebProxyPermission = {
      javascriptProxyPermission: {
        urlPermissionList: [{
          scheme: host.protocol.slice(0, -1),
          host: host.hostname,
          port: host.port || (host.protocol === 'https:' ? '443' : '80'),
          path: '/tv'
        }]
      }
    };
    this.proxyPermission = JSON.stringify(permission);
  }

  setKeepScreenOn(enabled: boolean): void {
    if (typeof enabled === 'boolean') {
      TvWebLifecycle.onKeepScreenOnChange?.(enabled);
    }
  }
}

@Entry
@Component
struct Index {
  @State private hostInput: string = '';
  @State private recentHosts: string[] = [];
  @State private activeOrigin: string = '';
  @State private hostIssue: string = '';
  @State private loadIssue: string = '';
  @State private offline: boolean = false;
  @State private chooserOpen: boolean = true;
  @State private backPrompt: boolean = false;
  @State private webKeys: number[] = [];

  private store?: HostStore;
  private session?: TvWebSession;
  private webKey = 0;
  private exitTimer = -1;
  private network?: connection.NetConnection;
  private resumePending = false;

  aboutToAppear(): void {
    TvWebLifecycle.onResume = () => {
      this.checkNetwork();
      this.queueResume();
    };
    this.watchNetwork();
    const context = this.getUIContext().getHostContext();
    if (!context) {
      return;
    }
    this.store = new HostStore(context);
    const history = this.store.load();
    if (!history) {
      this.hostIssue = '无法读取已保存的主机，仍可手动连接。';
      return;
    }
    this.recentHosts = history.recent;
    if (history.active) {
      this.activate({ origin: history.active, pairingUrl: '' });
    }
  }

  aboutToDisappear(): void {
    TvWebLifecycle.onResume = undefined;
    this.closeBackPrompt();
    const network = this.network;
    this.network = undefined;
    network?.unregister(() => {});
  }

  private watchNetwork(): void {
    try {
      const network = connection.createNetConnection();
      this.network = network;
      network.on('netLost', () => this.checkNetwork());
      network.on('netAvailable', () => this.checkNetwork());
      network.register(() => this.checkNetwork());
    } catch {
      // Main-frame load failures still surface when network monitoring is unavailable.
    }
  }

  private checkNetwork(): void {
    const network = this.network;
    if (!network) {
      return;
    }
    connection.hasDefaultNet().then((connected: boolean) => {
      if (network !== this.network) {
        return;
      }
      const regained = this.offline && connected;
      this.offline = !connected;
      if (regained) {
        this.queueResume();
      }
    }).catch(() => {});
  }

  private queueResume(): void {
    if (this.session) {
      this.resumePending = true;
      this.emitResume(this.session);
    }
  }

  private emitResume(session: TvWebSession): void {
    if (this.resumePending && session.ready && !this.loadIssue && !this.offline) {
      this.resumePending = false;
      session.controller.runJavaScript(RESUME_EVENT).catch(() => {});
    }
  }

  private activate(target: TvHostTarget): void {
    this.closeBackPrompt();
    this.session = new TvWebSession(target);
    this.webKeys = [++this.webKey];
    this.activeOrigin = target.origin;
    this.chooserOpen = false;
    this.hostInput = '';
    this.hostIssue = '';
    this.loadIssue = '';
    this.resumePending = false;
  }

  private connect(input: string): void {
    const target = parseTvHost(input);
    if (!target) {
      this.hostIssue = '请输入有效的 HTTP(S) 主机地址或 /pair 配对链接。';
      return;
    }
    const recent = this.store?.remember(target.origin);
    if (recent) {
      this.recentHosts = recent;
    } else {
      try {
        this.getUIContext().getPromptAction().showToast({ message: '本次连接不会保存。' });
      } catch {
        // Failing to notify about persistence must not prevent connecting.
      }
    }
    this.activate(target);
  }

  private removeHost(origin: string): void {
    const recent = this.store?.remove(origin);
    if (!recent) {
      this.hostIssue = '无法删除此主机，请重试。';
      return;
    }
    this.recentHosts = recent;
    if (this.activeOrigin === origin) {
      this.session = undefined;
      this.webKeys = [];
      this.activeOrigin = '';
      this.loadIssue = '';
      this.resumePending = false;
    }
  }

  private showChooser(): void {
    this.closeBackPrompt();
    this.hostInput = '';
    this.hostIssue = '';
    this.chooserOpen = true;
  }

  private dismissChooser(): void {
    this.hostInput = '';
    this.hostIssue = '';
    this.chooserOpen = false;
  }

  private retry(): void {
    const session = this.session;
    if (session) {
      this.checkNetwork();
      this.activate({ origin: session.origin, pairingUrl: session.waitingForPair ? session.pairingUrl : '' });
    }
  }

  private trackNavigation(session: TvWebSession): void {
    if (this.session !== session || this.loadIssue) {
      return;
    }
    try {
      const page = url.URL.parseURL(session.controller.getUrl());
      if (page.origin !== session.origin) {
        return;
      }
      const path = page.pathname.replace(/\/+$/, '');
      if (path === '/pair') {
        session.waitingForPair = true;
      } else if (session.waitingForPair) {
        // The web pairing flow leaves /pair only after it can proceed with the session.
        session.waitingForPair = false;
        TvWebLifecycle.flushCookies();
        if (path !== '/tv' && !path.startsWith('/tv/')) {
          session.controller.runJavaScript(
            'if (location.origin === ' + JSON.stringify(session.origin) +
            ' && !/^\\/pair\\/?$/.test(location.pathname)) location.replace("/tv");'
          ).catch(() => {});
        }
      }
    } catch {
      // The controller can have no current URL while it is being attached.
    }
  }

  private onPageReady(session: TvWebSession): void {
    if (this.session === session && !this.loadIssue) {
      session.ready = true;
      this.trackNavigation(session);
      this.emitResume(session);
    }
  }

  onBackPress(): boolean {
    if (this.chooserOpen && this.session) {
      this.dismissChooser();
      return true;
    }
    if (this.backPrompt) {
      this.closeBackPrompt();
      return false;
    }
    const session = this.session;
    if (!session?.ready) {
      this.navigateBack(session);
      return true;
    }
    if (session.checkingBack) {
      return true;
    }

    session.checkingBack = true;
    const finish = (handled: boolean): void => {
      session.checkingBack = false;
      if (!handled && this.session === session && !this.chooserOpen) {
        this.navigateBack(session);
      }
    };
    try {
      // Let the current TV overlay consume Back before traversing web history.
      session.controller.runJavaScript('location.origin === ' + JSON.stringify(session.origin) +
        ' && ' + HANDLE_TV_BACK).then((result: string) => finish(result === 'true')).catch(() => finish(false));
    } catch {
      finish(false);
    }
    return true;
  }

  private navigateBack(session?: TvWebSession): void {
    if (session) {
      try {
        if (session.controller.accessBackward()) {
          session.controller.backward();
          return;
        }
      } catch {
        // ArkWeb has no history while the controller is being attached or recovering.
      }
    }
    this.backPrompt = true;
    this.exitTimer = setTimeout(() => this.closeBackPrompt(), 3000);
  }

  private closeBackPrompt(): void {
    clearTimeout(this.exitTimer);
    this.exitTimer = -1;
    this.backPrompt = false;
  }

  @Builder
  webSurface(session: TvWebSession) {
    Web({ src: session.startUrl, controller: session.controller })
      .width('100%')
      .height('100%')
      .visibility(this.chooserOpen ? Visibility.None : Visibility.Visible)
      .backgroundColor(NIGHT)
      .javaScriptAccess(true)
      .javaScriptProxy({
        object: session,
        name: 'y3HarmonyTv',
        methodList: ['setKeepScreenOn'],
        controller: session.controller,
        permission: session.proxyPermission
      })
      .domStorageAccess(true)
      .databaseAccess(true)
      .mixedMode(MixedMode.All)
      .fileAccess(false)
      .onLoadIntercept((event: OnLoadInterceptEvent) => {
        const requestUrl = event.data.getRequestUrl();
        return event.data.isMainFrame() &&
          !requestUrl.startsWith('http://') && !requestUrl.startsWith('https://');
      })
      .onPageBegin(() => {
        if (this.session === session) {
          session.ready = false;
          this.loadIssue = '';
        }
      })
      .onPageEnd(() => this.onPageReady(session))
      .onRefreshAccessedHistory(() => this.trackNavigation(session))
      .onErrorReceive((event: OnErrorReceiveEvent) => {
        if (this.session === session && event.request.isMainFrame()) {
          this.loadIssue = '无法连接到主机。请检查主机地址和网络。';
        }
      })
      .onHttpErrorReceive((event: OnHttpErrorReceiveEvent) => {
        if (this.session === session && event.request.isMainFrame()) {
          this.loadIssue = '主机返回错误（HTTP ' + event.response.getResponseCode() + '）。';
        }
      })
      .onRenderExited(() => {
        if (this.session === session) {
          this.loadIssue = '页面已停止响应。';
        }
      })
  }

  @Builder
  hostChooser() {
    Scroll() {
      Column({ space: 28 }) {
        Row({ space: 18 }) {
          Image($r('app.media.app_icon'))
            .width(60)
            .height(60)
          Column({ space: 4 }) {
            Text('Y3 CODE  /  MATE TV')
              .fontSize(17)
              .letterSpacing(3)
              .fontWeight(FontWeight.Bold)
              .fontColor('#cab8f9')
            Text('连接工作主机')
              .fontSize(42)
              .fontWeight(FontWeight.Bold)
              .fontColor(INK)
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)
          if (this.activeOrigin) {
            Button('返回页面', { type: ButtonType.Normal })
              .fontSize(20)
              .fontColor(INK)
              .backgroundColor(SURFACE)
              .height(58)
              .borderRadius(14)
              .padding({ left: 24, right: 24 })
              .onClick(() => this.dismissChooser())
          }
        }
        .width('100%')

        Column({ space: 18 }) {
          Text('输入主机地址或粘贴一次性配对链接。仅在信任的局域网中使用 HTTP。')
            .fontSize(20)
            .fontColor(MUTED)
          Row({ space: 14 }) {
            TextInput({ text: this.hostInput, placeholder: 'http://192.168.3.199:3773' })
              .layoutWeight(1)
              .height(64)
              .borderRadius(14)
              .border({ color: '#63547f', width: 1 })
              .backgroundColor(NIGHT)
              .fontColor(INK)
              .placeholderColor(MUTED)
              .fontSize(23)
              .accessibilityText('主机地址或配对链接')
              .enterKeyType(EnterKeyType.Go)
              .onChange((value: string) => {
                this.hostInput = value;
                this.hostIssue = '';
              })
              .onSubmit(() => this.connect(this.hostInput))
            Button('连接', { type: ButtonType.Normal })
              .height(64)
              .width(144)
              .borderRadius(14)
              .backgroundColor(SILK)
              .fontColor(NIGHT)
              .fontSize(23)
              .fontWeight(FontWeight.Bold)
              .onClick(() => this.connect(this.hostInput))
          }
          if (this.hostIssue) {
            Text(this.hostIssue)
              .fontSize(20)
              .fontColor(ERROR)
          }
          if (this.recentHosts.length > 0) {
            Text('最近连接')
              .fontSize(22)
              .fontWeight(FontWeight.Medium)
              .fontColor(INK)
            ForEach(this.recentHosts, (host: string) => {
              Row({ space: 14 }) {
                Button({ type: ButtonType.Normal }) {
                  Text(host)
                    .width('100%')
                    .fontSize(21)
                    .fontColor(INK)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                }
                .height(58)
                .layoutWeight(1)
                .borderRadius(14)
                .backgroundColor('#2a203d')
                .padding({ left: 18, right: 18 })
                .accessibilityText('连接 ' + host)
                .onClick(() => this.connect(host))
                Button('删除', { type: ButtonType.Normal })
                  .width(100)
                  .height(58)
                  .fontSize(20)
                  .fontColor(ERROR)
                  .borderRadius(14)
                  .backgroundColor(SURFACE)
                  .accessibilityText('删除 ' + host)
                  .onClick(() => this.removeHost(host))
              }
              .width('100%')
            }, (host: string) => host)
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(32)
        .backgroundColor('#e720192f')
        .border({ width: 1, color: '#634986' })
        .borderRadius(28)
      }
      .width('88%')
      .constraintSize({ maxWidth: 1080 })
      .padding({ top: 36, bottom: 36 })
    }
    .width('100%')
    .height('100%')
    .align(Alignment.Center)
    .linearGradient({
      direction: GradientDirection.RightBottom,
      colors: [['#30204e', 0], [NIGHT, 0.55], ['#1f152e', 1]]
    })
  }

  @Builder
  recoveryBar() {
    Row({ space: 16 }) {
      Text(this.offline ? '网络已断开' : this.loadIssue)
        .fontColor(INK)
        .fontSize(21)
        .layoutWeight(1)
      Button('重试连接', { type: ButtonType.Normal })
        .height(58)
        .fontSize(20)
        .fontColor(NIGHT)
        .backgroundColor(SILK)
        .borderRadius(14)
        .onClick(() => this.retry())
      Button('切换主机', { type: ButtonType.Normal })
        .height(58)
        .fontSize(20)
        .fontColor(INK)
        .backgroundColor(SURFACE)
        .borderRadius(14)
        .onClick(() => this.showChooser())
    }
    .width('88%')
    .constraintSize({ maxWidth: 940 })
    .padding(16)
    .margin({ top: 24 })
    .backgroundColor('#f5221933')
    .border({ width: 1, color: '#634986' })
    .borderRadius(22)
  }

  @Builder
  backOverlay() {
    Column() {
      Row({ space: 18 }) {
        Text('再按一次退出')
          .fontSize(21)
          .fontColor(INK)
        if (!this.chooserOpen) {
          Button('切换主机', { type: ButtonType.Normal })
            .height(58)
            .fontSize(20)
            .fontColor(INK)
            .backgroundColor(SURFACE)
            .borderRadius(14)
            .onClick(() => this.showChooser())
        }
      }
      .padding({ top: 12, bottom: 12, left: 24, right: 12 })
      .backgroundColor('#f5221933')
      .border({ width: 1, color: '#634986' })
      .borderRadius(22)
      .margin({ bottom: 32 })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.End)
    .hitTestBehavior(HitTestMode.Transparent)
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      ForEach(this.webKeys, () => {
        if (this.session) {
          this.webSurface(this.session)
        }
      }, (key: number) => key.toString())
      if (this.chooserOpen) {
        this.hostChooser()
      } else if (this.offline || this.loadIssue) {
        this.recoveryBar()
      }
      if (this.backPrompt) {
        this.backOverlay()
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(NIGHT)
  }
}
