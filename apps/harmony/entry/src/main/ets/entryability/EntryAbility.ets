import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_TAG = 'Y3CodeTV';

export class TvWebLifecycle {
  static onResume: (() => void) | undefined;
  static onKeepScreenOnChange: ((enabled: boolean) => void) | undefined;

  static flushCookies(): void {
    try {
      webview.WebCookieManager.saveCookieSync();
    } catch {
      // ArkWeb may not have been created yet.
    }
  }
}

export default class EntryAbility extends UIAbility {
  private wasBackgrounded = false;
  private keepScreenOn = true;
  private mainWindow?: window.Window;

  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    try {
      const mainWindow = stage.getMainWindowSync();
      this.mainWindow = mainWindow;
      TvWebLifecycle.onKeepScreenOnChange = (enabled: boolean): void => {
        this.keepScreenOn = enabled;
        if (!this.wasBackgrounded) {
          this.applyKeepScreenOn(enabled);
        }
      };
      await mainWindow.setWindowLayoutFullScreen(true).catch(() => {
        hilog.warn(0, LOG_TAG, 'Cannot enable fullscreen layout');
      });
      await mainWindow.setWindowSystemBarEnable([]).catch(() => {
        hilog.warn(0, LOG_TAG, 'Cannot hide window system bars');
      });
    } catch {
      hilog.warn(0, LOG_TAG, 'Cannot configure the TV window');
    }
    try {
      await stage.loadContent('pages/Index');
      await this.applyKeepScreenOn(!this.wasBackgrounded && this.keepScreenOn);
    } catch {
      hilog.error(0, LOG_TAG, 'Cannot load the TV shell');
    }
  }

  onBackground(): void {
    this.wasBackgrounded = true;
    this.applyKeepScreenOn(false);
    TvWebLifecycle.flushCookies();
  }

  onForeground(): void {
    const resuming = this.wasBackgrounded;
    this.wasBackgrounded = false;
    this.applyKeepScreenOn(this.keepScreenOn);
    if (resuming) {
      TvWebLifecycle.onResume?.();
    }
  }

  onWindowStageWillDestroy(_stage: window.WindowStage): void {
    // The main window is already invalid by onWindowStageDestroy.
    this.applyKeepScreenOn(false);
    this.mainWindow = undefined;
  }

  onWindowStageDestroy(): void {
    TvWebLifecycle.onKeepScreenOnChange = undefined;
  }

  private async applyKeepScreenOn(enabled: boolean): Promise<void> {
    try {
      await this.mainWindow?.setWindowKeepScreenOn(enabled);
    } catch {
      hilog.warn(0, LOG_TAG, 'Cannot update the TV window keep-screen-on state');
    }
  }
}
