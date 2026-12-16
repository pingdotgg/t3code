import { describe, expect, it, vi } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts";

import * as mainAppLocation from "./sidebar/mainAppLocation";
import { restoreDesktopUpdateView } from "../desktopUpdateView";
import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateActionError,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("desktop update button state", () => {
  it("explains a restart refused because the downloaded version changed", () => {
    const result = {
      accepted: false,
      completed: false,
      state: { ...baseState, status: "downloaded" as const, downloadedVersion: "1.2.0" },
    };
    expect(getDesktopUpdateActionError(result, "1.1.0")).toContain("1.2.0");
    expect(getDesktopUpdateActionError(result, "1.2.0")).toBeNull();
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it.each([
    ["#/draft/old?prompt=ignored", "#/draft/old"],
    ["#/settings/about", "#/env/thread"],
    ["#/usage", "#/env/thread"],
  ] as const)("reopens the underlying page once after updating from %s", async (hash, expected) => {
    using _returnHref = vi
      .spyOn(mainAppLocation, "getAppModalReturnHref")
      .mockReturnValue("/env/thread?prompt=ignored#citation");
    const data = new Map<string, string>();
    const replaceState = vi.fn();
    const location: Pick<Location, "hash" | "search"> = { hash, search: "" };
    vi.stubGlobal("window", {
      location,
      history: { state: null, replaceState },
      localStorage: {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, value),
        removeItem: (key: string) => data.delete(key),
      },
    });
    try {
      await installDesktopUpdate(
        {
          onUpdateState: () => () => {},
          installUpdate: async () => {
            location.hash = "";
            restoreDesktopUpdateView("1.1.0");
            restoreDesktopUpdateView("1.1.0");
            return { accepted: true, completed: true, state: baseState };
          },
        },
        "1.1.0",
      );
      expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });
});
