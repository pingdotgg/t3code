import { describe, it, expect } from "vite-plus/test";

import {
  isValidDistroName,
  parseWslDistroList,
  resolveWslPickFolderDefaultPath,
  wslUncPathToLinuxPath,
} from "./wslPathParsing.ts";

function makeUtf16LeBuffer(text: string): Buffer {
  return Buffer.from("﻿" + text, "utf16le");
}

describe("parseWslDistroList", () => {
  it("parses standard output with default distro marked", () => {
    const output = makeUtf16LeBuffer(
      [
        "  NAME            STATE           VERSION",
        "* Ubuntu           Running         2",
        "  Debian           Stopped         2",
        "  Ubuntu-22.04     Running         1",
      ].join("\r\n"),
    );
    const distros = parseWslDistroList(output);
    expect(distros).toEqual([
      { name: "Ubuntu", isDefault: true, version: 2 },
      { name: "Debian", isDefault: false, version: 2 },
      { name: "Ubuntu-22.04", isDefault: false, version: 1 },
    ]);
  });
});

describe("wslUncPathToLinuxPath", () => {
  it("maps WSL UNC paths back to Linux absolute paths", () => {
    expect(wslUncPathToLinuxPath("\\\\wsl.localhost\\Ubuntu-22.04\\home\\josh\\repo")).toBe(
      "/home/josh/repo",
    );
  });

  it("keeps trailing whitespace that is part of the picked folder's name", () => {
    expect(wslUncPathToLinuxPath("\\\\wsl.localhost\\Ubuntu\\home\\me\\demo ")).toBe(
      "/home/me/demo ",
    );
  });

  it("rejects invalid distro names and non-WSL paths", () => {
    expect(wslUncPathToLinuxPath("\\\\wsl.localhost\\bad!name\\home")).toBeNull();
    expect(wslUncPathToLinuxPath("\\\\wsl.localhost\\..\\home")).toBeNull();
    expect(wslUncPathToLinuxPath("C:\\Users\\Josh\\repo")).toBeNull();
  });
});

describe("isValidDistroName", () => {
  it("rejects names containing control or shell-meta characters", () => {
    for (const name of ["bad\nname", "bad\tname", "bad/name", "bad!name", "bad;name"]) {
      expect(isValidDistroName(name)).toBe(false);
    }
  });
});

describe("resolveWslPickFolderDefaultPath", () => {
  const distros = [{ name: "Ubuntu", isDefault: true, version: 2 }] as const;

  it("preserves trailing spaces in Linux, home-relative, and UNC initial paths", () => {
    expect(
      resolveWslPickFolderDefaultPath(
        { initialPath: "/home/me/project " },
        { distro: "Ubuntu" },
        distros,
        "/home/me",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\project ");
    expect(
      resolveWslPickFolderDefaultPath(
        { initialPath: "/home/me/ " },
        { distro: "Ubuntu" },
        distros,
        "/home/me",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\ ");
    expect(
      resolveWslPickFolderDefaultPath(
        { initialPath: "~/project " },
        { distro: "Ubuntu" },
        distros,
        "/home/me",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\project ");
    expect(
      resolveWslPickFolderDefaultPath(
        { initialPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\project " },
        { distro: "Ubuntu" },
        distros,
        "/home/me",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\project ");
  });

  it("does not trim leading spaces into absolute or home paths", () => {
    expect(
      resolveWslPickFolderDefaultPath(
        { initialPath: " /home/me/project" },
        { distro: "Ubuntu" },
        distros,
        "/home/me",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home");
    expect(
      resolveWslPickFolderDefaultPath(
        { initialPath: "~ " },
        { distro: "Ubuntu" },
        distros,
        "/home/me",
      ),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home");
  });

  it("falls back to the WSL home folder for empty or whitespace-only initialPath", () => {
    expect(
      resolveWslPickFolderDefaultPath({ initialPath: "" }, { distro: "Ubuntu" }, distros),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home");
    expect(
      resolveWslPickFolderDefaultPath({ initialPath: "   " }, { distro: "Ubuntu" }, distros),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home");
  });
});
