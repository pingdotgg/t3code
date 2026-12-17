import { describe, it, expect } from "vite-plus/test";

import { isValidDistroName, parseWslDistroList, wslUncPathToLinuxPath } from "./wslPathParsing.ts";

function makeUtf16LeBuffer(text: string): Buffer {
  return Buffer.from("﻿" + text, "utf16le");
}

describe("parseWslDistroList", () => {
  it("keeps runs of spaces inside imported distro names", () => {
    const output = makeUtf16LeBuffer(
      "  NAME             STATE           VERSION\r\n* Dev   Linux      Running         2\r\n",
    );
    expect(parseWslDistroList(output)).toEqual([
      { name: "Dev   Linux", isDefault: true, version: 2 },
    ]);
  });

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
