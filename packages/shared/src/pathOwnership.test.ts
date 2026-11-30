import { describe, expect, it } from "vite-plus/test";

import { resolvePathOwnership, type PathOwnershipInput } from "./pathOwnership.ts";

const WIN_ROOT = String.raw`G:\Shared drives\Team Folder`;
const LINUX_ROOT = "/home/user/Drive Sync/Team Folder";
const winCheckout = { environmentId: "win", root: WIN_ROOT, isCheckout: true };
const linuxCheckout = { environmentId: "linux", root: LINUX_ROOT, isCheckout: true };

function input(overrides: Partial<PathOwnershipInput>): PathOwnershipInput {
  return {
    path: "",
    threadEnvironmentId: "win",
    threadOs: "windows",
    viewingEnvironmentId: "linux",
    viewingOs: "linux",
    roots: [winCheckout, linuxCheckout],
    ...overrides,
  };
}

describe("resolvePathOwnership", () => {
  it.each([
    [
      "one directory, same machine: unchanged",
      {
        threadEnvironmentId: "linux",
        threadOs: "linux",
        roots: [linuxCheckout],
        path: `${LINUX_ROOT}/out.pdf`,
      },
      { kind: "env", environmentId: "linux", path: `${LINUX_ROOT}/out.pdf` },
    ],
    [
      "one directory, outside it, same machine: unchanged",
      {
        threadEnvironmentId: "linux",
        threadOs: "linux",
        roots: [linuxCheckout],
        path: "/tmp/x.log",
      },
      { kind: "env", environmentId: "linux", path: "/tmp/x.log" },
    ],
    [
      "several directories on one machine: the innermost claims it",
      {
        threadEnvironmentId: "linux",
        threadOs: "linux",
        roots: [
          linuxCheckout,
          { environmentId: "linux", root: `${LINUX_ROOT}/nested repo`, isCheckout: false },
          { environmentId: "linux", root: "/work/tree", isCheckout: false },
        ],
        path: "/work/tree/src/a.ts",
      },
      { kind: "env", environmentId: "linux", path: "/work/tree/src/a.ts" },
    ],
    [
      "two machines with a link: the viewing machine's own path opens there",
      { path: `${LINUX_ROOT}/out folder/out.pdf` },
      { kind: "env", environmentId: "linux", path: `${LINUX_ROOT}/out folder/out.pdf` },
    ],
    [
      "two machines with a link: the thread machine's path maps to the local copy",
      { path: String.raw`${WIN_ROOT}\out folder\out.pdf` },
      { kind: "env", environmentId: "linux", path: `${LINUX_ROOT}/out folder/out.pdf` },
    ],
    [
      "two machines with a link: the checkout root itself maps",
      { path: String.raw`g:\shared drives\team folder` },
      { kind: "env", environmentId: "linux", path: LINUX_ROOT },
    ],
    [
      "two machines with a link, viewed from the thread's machine: maps back to it",
      {
        viewingEnvironmentId: "win",
        viewingOs: "windows",
        path: `${LINUX_ROOT}/out.pdf`,
      },
      { kind: "env", environmentId: "win", path: String.raw`${WIN_ROOT}\out.pdf` },
    ],
    [
      "two machines without a link: the thread machine's path stays on the thread",
      { roots: [winCheckout], path: String.raw`${WIN_ROOT}\out.pdf` },
      { kind: "env", environmentId: "win", path: String.raw`${WIN_ROOT}\out.pdf` },
    ],
    [
      "two machines without a link: another machine's folder is foreign",
      {
        viewingEnvironmentId: "win",
        viewingOs: "windows",
        roots: [winCheckout, { ...linuxCheckout, isCheckout: false }],
        path: `${LINUX_ROOT}/out.pdf`,
      },
      { kind: "foreign", environmentId: "linux" },
    ],
    [
      "no root: a POSIX path outside every folder belongs to the Linux viewer",
      { roots: [winCheckout], path: "/home/user/Downloads/report final.pdf" },
      { kind: "env", environmentId: "linux", path: "/home/user/Downloads/report final.pdf" },
    ],
    [
      "no root: a drive path never belongs to a POSIX viewer",
      {
        threadEnvironmentId: "mac",
        threadOs: "darwin",
        roots: [],
        path: String.raw`D:\elsewhere\a.txt`,
      },
      { kind: "foreign", environmentId: null },
    ],
    [
      "a drive path never falls under a POSIX root",
      {
        threadEnvironmentId: "mac",
        threadOs: "darwin",
        roots: [{ environmentId: "mac", root: "/", isCheckout: true }],
        path: String.raw`C:\a.txt`,
      },
      { kind: "foreign", environmentId: null },
    ],
    [
      "two local copies are ambiguous: no mapping",
      {
        roots: [
          winCheckout,
          linuxCheckout,
          { environmentId: "linux", root: "/home/user/other copy", isCheckout: true },
        ],
        path: String.raw`${WIN_ROOT}\out.pdf`,
      },
      { kind: "env", environmentId: "win", path: String.raw`${WIN_ROOT}\out.pdf` },
    ],
    [
      "a thread worktree claims its paths but does not map",
      {
        roots: [
          winCheckout,
          linuxCheckout,
          { environmentId: "win", root: String.raw`C:\worktrees\feature`, isCheckout: false },
        ],
        path: String.raw`C:\worktrees\feature\a.ts`,
      },
      { kind: "env", environmentId: "win", path: String.raw`C:\worktrees\feature\a.ts` },
    ],
    [
      "no viewing machine: a third machine's folder is foreign",
      { viewingEnvironmentId: null, viewingOs: "unknown", path: `${LINUX_ROOT}/out.pdf` },
      { kind: "foreign", environmentId: "linux" },
    ],
    [
      "no viewing machine: everything else stays on the thread",
      { viewingEnvironmentId: null, viewingOs: "unknown", path: "/tmp/x.log" },
      { kind: "env", environmentId: "win", path: "/tmp/x.log" },
    ],
    [
      "relative paths stay on the thread",
      { path: "src/a b.ts" },
      { kind: "env", environmentId: "win", path: "src/a b.ts" },
    ],
  ] as const)("%s", (_name, overrides, expected) => {
    expect(resolvePathOwnership(input(overrides))).toEqual(expected);
  });
});
