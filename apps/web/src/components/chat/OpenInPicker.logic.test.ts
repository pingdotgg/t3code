import { EnvironmentId } from "@t3tools/contracts";
import { resolvePathOwnership, type PathOwnershipRoot } from "@t3tools/shared/pathOwnership";
import { describe, expect, it } from "vite-plus/test";

import {
  fileManagerActionForPath,
  resolveOpenInTarget,
  shouldShowOpenInPicker,
} from "./OpenInPicker.logic";

describe("shouldShowOpenInPicker", () => {
  it("shows both local environments when the primary has a separate WSL home", () => {
    const primaryEnvironmentId = EnvironmentId.make("wsl");
    const hostEnvironmentId = EnvironmentId.make("host");
    for (const [activeThreadEnvironmentId, visible] of [
      [primaryEnvironmentId, true],
      [hostEnvironmentId, true],
      [EnvironmentId.make("other"), false],
    ] as const) {
      expect(
        shouldShowOpenInPicker({
          activeProjectName: "Project",
          activeThreadEnvironmentId,
          primaryEnvironmentId,
          hostEnvironmentId,
          remoteOpenMode: "local-exec",
        }),
      ).toBe(visible);
    }
  });
});

describe("fileManagerActionForPath", () => {
  it("opens only folders and shows a file once its read settled on a server that can", () => {
    for (const [isFolder, isSettled, canReveal, action] of [
      [true, false, false, "open"],
      [false, false, true, "unavailable"],
      [false, true, false, "unavailable"],
      [false, true, true, "reveal"],
    ] as const) {
      expect(fileManagerActionForPath({ isFolder, isSettled, canReveal })).toBe(action);
    }
  });
});

describe("resolveOpenInTarget", () => {
  const windows = EnvironmentId.make("windows");
  const linux = EnvironmentId.make("linux");
  const windowsRoot = String.raw`G:\My Drive\Team Folder`;
  const linuxRoot = "/home/user/Google Drive/Team Folder";
  const resolveFrom = (roots: ReadonlyArray<PathOwnershipRoot<EnvironmentId>>) => (path: string) =>
    resolvePathOwnership({
      path,
      threadEnvironmentId: windows,
      threadOs: "windows",
      viewingEnvironmentId: linux,
      viewingOs: "linux",
      roots,
    });

  it.each([
    ["no resolver keeps the thread's machine", null, { environmentId: windows, path: windowsRoot }],
    [
      "a linked copy on this computer opens here",
      resolveFrom([
        { environmentId: windows, root: windowsRoot, isCheckout: true },
        { environmentId: linux, root: linuxRoot, isCheckout: true },
      ]),
      { environmentId: linux, path: linuxRoot },
    ],
    [
      "a folder on a third machine opens nowhere",
      resolveFrom([
        { environmentId: windows, root: String.raw`D:\other`, isCheckout: true },
        { environmentId: EnvironmentId.make("mac"), root: windowsRoot, isCheckout: true },
      ]),
      { environmentId: windows, path: null },
    ],
    [
      "without a copy here it stays on the thread's machine",
      resolveFrom([{ environmentId: windows, root: windowsRoot, isCheckout: true }]),
      { environmentId: windows, path: windowsRoot },
    ],
  ] as const)("%s", (_name, resolve, expected) => {
    expect(resolveOpenInTarget({ environmentId: windows, path: windowsRoot, resolve })).toEqual(
      expected,
    );
  });
});
