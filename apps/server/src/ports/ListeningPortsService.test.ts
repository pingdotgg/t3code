import { describe, expect, it } from "vite-plus/test";
import {
  ancestors,
  closestRoot,
  parseLinuxListeners,
  parseMacListeners,
  protectedPids,
} from "./ListeningPortsService.ts";

describe("ListeningPortsService", () => {
  it("keeps Linux socket owners separate and ignores inaccessible and external sockets", () => {
    expect(
      parseLinuxListeners(
        'LISTEN 0 511 [::1]:5173 [::]:* users:(("node-MainThread",pid=51,fd=9),("node",pid=52,fd=7))\nLISTEN 0 100 0.0.0.0:22 0.0.0.0:*\nLISTEN 0 10 10.1.0.1:9000 *:* users:(("node",pid=42,fd=1))',
      ),
    ).toEqual([51, 52].map((pid) => ({ host: "[::1]", port: 5173, processName: "node", pid })));
  });
  it("associates macOS lsof records with the right process", () => {
    expect(
      parseMacListeners("p82\ncPython\nn*:8000\np83\ncruby\nn127.0.0.1:3000\nn*:70000"),
    ).toEqual([
      { pid: 82, processName: "Python", port: 8000, host: "*" },
      { pid: 83, processName: "ruby", port: 3000, host: "127.0.0.1" },
    ]);
  });
  it("protects init, self and ancestors while attributing terminal descendants", () => {
    const table = new Map([
      [13, { ppid: 11 }],
      [11, { ppid: 10 }],
      [10, { ppid: 1 }],
      [14, { ppid: 13 }],
    ]);
    expect(protectedPids(13, table)).toEqual(new Set([1, 10, 11, 13]));
    expect(ancestors(14, table).has(13)).toBe(true);
  });
  it("matches the closest worktree on a path boundary", () => {
    const roots = ["/code", "/code/shop", "/code/shop/feature"];
    expect(closestRoot("/code/shop/feature/app", roots, (x) => x)).toBe(roots[2]);
    expect(closestRoot("/code/shopping", roots, (x) => x)).toBe(roots[0]);
    expect(closestRoot("C:\\Code\\Shop\\src", ["c:/code/shop"], (x) => x)).toBe("c:/code/shop");
    expect(closestRoot("/code2/shop", roots, (x) => x)).toBeNull();
  });
});
