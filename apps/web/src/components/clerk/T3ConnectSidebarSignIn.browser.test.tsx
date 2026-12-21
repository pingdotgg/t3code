import "~/index.css";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import {
  resolveT3ConnectMainSidebarNoticeKind,
  T3ConnectMainSidebarNoticeBanner,
} from "./T3ConnectSidebarSignIn";

function useZhLocale() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  return {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };
}

describe("resolveT3ConnectMainSidebarNoticeKind", () => {
  it("returns sign-in only when cloud is configured, loaded, signed out, allowed, and not dismissed", () => {
    expect(
      resolveT3ConnectMainSidebarNoticeKind({
        cloudConfigured: true,
        isLoaded: true,
        isSignedIn: false,
        loadFailed: false,
        connectDenial: undefined,
        dismissed: false,
      }),
    ).toBe("sign-in");

    expect(
      resolveT3ConnectMainSidebarNoticeKind({
        cloudConfigured: true,
        isLoaded: false,
        isSignedIn: false,
        loadFailed: true,
        connectDenial: undefined,
        dismissed: false,
      }),
    ).toBe("retry");

    for (const hiddenCase of [
      {
        cloudConfigured: false,
        isLoaded: true,
        isSignedIn: false,
        loadFailed: false,
        connectDenial: undefined,
        dismissed: false,
      },
      {
        cloudConfigured: true,
        isLoaded: false,
        isSignedIn: false,
        loadFailed: false,
        connectDenial: undefined,
        dismissed: false,
      },
      {
        cloudConfigured: true,
        isLoaded: true,
        isSignedIn: true,
        loadFailed: false,
        connectDenial: undefined,
        dismissed: false,
      },
      {
        cloudConfigured: true,
        isLoaded: true,
        isSignedIn: false,
        loadFailed: false,
        connectDenial: "Managed by Acme.",
        dismissed: false,
      },
      {
        cloudConfigured: true,
        isLoaded: true,
        isSignedIn: false,
        loadFailed: false,
        connectDenial: undefined,
        dismissed: true,
      },
    ]) {
      expect(resolveT3ConnectMainSidebarNoticeKind(hiddenCase)).toBeNull();
    }
  });
});

describe("T3ConnectMainSidebarNoticeBanner", () => {
  it("renders localized sign-in and retry states and wires action and dismiss controls", async () => {
    using _locale = useZhLocale();
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    await using screen = await render(
      <div className="w-60">
        <T3ConnectMainSidebarNoticeBanner
          kind="sign-in"
          onAction={onAction}
          onDismiss={onDismiss}
        />
      </div>,
    );

    const signInButton = page.getByRole("button", { name: "登录 T3 Connect" });
    await expect.element(signInButton).toBeVisible();
    await expect.element(page.getByText("T3 Connect 未登录")).toBeVisible();
    await expect.element(page.getByText("登录", { exact: true })).toBeVisible();
    await signInButton.click();
    expect(onAction).toHaveBeenCalledTimes(1);

    await page.getByRole("button", { name: "关闭 T3 Connect 提示" }).click();
    expect(onDismiss).toHaveBeenCalledTimes(1);

    await screen.rerender(
      <div className="w-60">
        <T3ConnectMainSidebarNoticeBanner kind="retry" onAction={onAction} onDismiss={onDismiss} />
      </div>,
    );

    const retryButton = page.getByRole("button", {
      name: "T3 Connect 登录未能加载。请检查网络连接后重试。",
    });
    await expect.element(retryButton).toBeVisible();
    await expect.element(page.getByText("T3 Connect 加载失败")).toBeVisible();
    await expect.element(page.getByText("重试", { exact: true })).toBeVisible();
    await retryButton.click();
    expect(onAction).toHaveBeenCalledTimes(2);
  });
});
