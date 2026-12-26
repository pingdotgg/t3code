import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ProjectEntry } from "@t3tools/contracts/project";
import {
  pickProjectLinkMatch,
  pickWorkspaceBasenameMatch,
  pickWorkspaceLinkMatch,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  offersWorkspaceModes,
  resolveContextStripLabelsCompact,
  resolveEnvironmentOptionLabel,
  sanitizeNewRefName,
  shouldShowComposerContextStrip,
  toBranchActionErrorMessage,
} from "./components/BranchToolbar.logic";
import {
  breadcrumbPathOf,
  fileBreadcrumbChildren,
  fileBreadcrumbParent,
  fileBreadcrumbs,
  isListableHostFolder,
  joinHostPath,
  retainedBreadcrumbTrail,
  trailChildOf,
} from "./components/files/filePath";
import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  composerRequiresModifier,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  extendReplacementRangeForTrailingSpace,
} from "./composer-logic";
import { formatWorkspaceRelativePath } from "./filePathDisplay";
import {
  COPIED_FILES_MAX_COUNT,
  isDefaultCopiedFile,
  withDecodedBom,
} from "./lib/addProjectToMachine";
import { getRenderablePatch, resolveFileDiffPath } from "./lib/diffRendering";
import { toolCallDiff } from "./lib/toolCallDiff";
import {
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
} from "./markdown-links";
import {
  extractTerminalLinks,
  isTerminalLinkActivation,
  isTerminalUrl,
  resolveTerminalLinkTarget,
} from "@t3tools/terminal-ghostty/links";
import {
  buildThreadRouteParams,
  isThreadRoutePathname,
  resolveActiveThreadRouteRef,
  resolveThreadRouteRenderState,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "./threadRoutes";
import {
  parseWslUncPath,
  resolveProjectPickerTarget,
  resolveWslProjectSelection,
} from "./wslPaths";

interface SeededRng {
  int(min: number, maxInclusive: number): number;
  pick<T>(items: ReadonlyArray<T>): T;
  shuffle<T>(items: ReadonlyArray<T>): T[];
}

function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const nextUint32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  return {
    int(min: number, maxInclusive: number): number {
      return min + Math.floor(nextUint32() * (maxInclusive - min + 1));
    },
    pick<T>(items: ReadonlyArray<T>): T {
      return items[Math.floor(nextUint32() * items.length)]!;
    },
    shuffle<T>(items: ReadonlyArray<T>): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(nextUint32() * (i + 1));
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    },
  };
}

function runSeeded(seeds: ReadonlyArray<number>, check: (seed: number, rng: SeededRng) => void) {
  for (const seed of seeds) {
    try {
      check(seed, createSeededRng(seed));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Minimal failing seed=${seed}: ${detail}`, { cause: error });
    }
  }
}

const SEEDS = [101, 202, 303, 404, 505, 606, 707, 808, 909, 1010, 1337, 2026];

describe("web.filePathDisplay.posix_windows_home_parity", () => {
  it("preserves literal backslashes on POSIX roots, home paths, and outside Windows paths across seeds", () => {
    const posixNames = ["foo\\bar.ts", "dir\\name\\file.md", "plain.ts", "a\\b"];
    const driveLetters = ["C", "D", "E", "Z"];
    runSeeded(SEEDS, (_seed, rng) => {
      const posixRoot = `/home/user/proj-${rng.int(1, 99)}`;
      const posixName = rng.pick(posixNames);
      const line = rng.int(1, 500);
      const formattedPosix = formatWorkspaceRelativePath(
        `${posixRoot}/${posixName}:${line}`,
        posixRoot,
      );
      expect(formattedPosix).toBe(`${posixRoot.split("/").pop()}/${posixName}:${line}`);

      const homePath = `~/notes/file-${rng.int(1, 50)}.md:${line}`;
      expect(formatWorkspaceRelativePath(homePath, posixRoot)).toBe(homePath);

      const drive = rng.pick(driveLetters);
      const winRoot = `${drive}:\\Work\\Repo-${rng.int(1, 9)}`;
      const insideWin = `${drive.toLowerCase()}:\\work\\repo-${winRoot.slice(-1)}\\src\\app.ts:${line}`;
      expect(formatWorkspaceRelativePath(insideWin, winRoot)).toBe(
        `Repo-${winRoot.slice(-1)}/src/app.ts:${line}`,
      );

      const outsideDrive = drive === "C" ? "D" : "C";
      const outsideWin = `${outsideDrive}:\\Other\\secret.ts`;
      const formattedOutside = formatWorkspaceRelativePath(outsideWin, winRoot);
      expect(formattedOutside).toBe(`${outsideDrive}:/Other/secret.ts`);
      expect(formattedOutside.startsWith(`Repo-${winRoot.slice(-1)}/`)).toBe(false);
    });
  });
});

describe("web.wslPaths.unc_and_distro_resolution", () => {
  it("preserves trailing whitespace in folder names and matches distros case-insensitively", () => {
    const prefixes = ["\\\\wsl.localhost\\", "\\\\wsl$\\"];
    const distros = ["Ubuntu", "Ubuntu-24.04", "Debian Dev", "Alpine.3"];
    runSeeded(SEEDS, (_seed, rng) => {
      const prefix = rng.pick(prefixes);
      const distro = rng.pick(distros);
      const trailingSpaces = " ".repeat(rng.int(0, 3));
      const folder = `repo-${rng.int(1, 50)}${trailingSpaces}`;
      const parsed = parseWslUncPath(`${prefix}${distro}\\home\\dev\\${folder}`);
      expect(parsed).toEqual({
        distro,
        linuxPath: `/home/dev/${folder}`,
      });

      const candidates = rng.shuffle([
        {
          environmentId: "env-other",
          backendId: "wsl:Arch",
          runningDistro: "Arch",
        },
        {
          environmentId: "env-match",
          backendId: `wsl:${distro.toLowerCase()}`,
          runningDistro: distro.toUpperCase(),
        },
        {
          environmentId: "env-win",
          backendId: "local",
          runningDistro: null,
        },
      ]);
      const resolved = resolveWslProjectSelection(
        `${prefix}${distro}\\home\\dev\\${folder}`,
        candidates,
      );
      expect(resolved).toEqual({
        environmentId: "env-match",
        distro,
        linuxPath: `/home/dev/${folder}`,
      });

      expect(parseWslUncPath(`${prefix}..\\etc\\passwd`)).toBeNull();
      expect(parseWslUncPath(`${prefix}.\\home`)).toBeNull();
      expect(parseWslUncPath("C:\\Users\\dev\\repo")).toBeNull();

      expect(
        resolveProjectPickerTarget({
          browseEnvironmentId: "env-primary",
          primaryEnvironmentId: "env-primary",
          desktopInstanceId: null,
          wslConfiguration: {
            enabled: true,
            wslOnly: true,
            distro: distro.toLowerCase(),
            distros: [{ name: distro, isDefault: true }],
          },
        }),
      ).toBe(`wsl:${distro}`);
    });
  });
});

describe("web.filePath.breadcrumbs_and_drive_root_join", () => {
  it("joins Windows drive roots with one separator and orders directories before files naturally", () => {
    const drives = ["C", "D", "E", "G"];
    runSeeded(SEEDS, (_seed, rng) => {
      const drive = rng.pick(drives);
      const sub = `dir-${rng.int(1, 20)}/file-${rng.int(1, 20)}.ts`;
      const joinedRoot = joinHostPath(`${drive}:\\`, sub);
      expect(joinedRoot).toBe(`${drive}:\\${sub.replaceAll("/", "\\")}`);
      expect(joinedRoot.includes(`${drive}:\\\\`)).toBe(false);

      const joinedPosix = joinHostPath("/", sub);
      expect(joinedPosix).toBe(`/${sub}`);

      expect(isListableHostFolder("\\\\fileserver")).toBe(false);
      expect(isListableHostFolder("\\\\fileserver\\share")).toBe(true);
      expect(isListableHostFolder(`${drive}:\\`)).toBe(true);

      const deepPath = `apps/server/src/file-${rng.int(1, 9)}.ts`;
      const crumbs = fileBreadcrumbs("repo", deepPath);
      expect(crumbs[0]).toEqual({ label: "repo", path: "", kind: "project" });
      expect(breadcrumbPathOf(`/${deepPath}/`)).toBe(`/${deepPath}`);
      expect(retainedBreadcrumbTrail(deepPath, "apps/server")).toBe(deepPath);
      expect(trailChildOf("apps/server", deepPath)).toBe("src");
      expect(fileBreadcrumbParent("apps/server")).toBe("apps");
      expect(fileBreadcrumbParent("apps")).toBe("");
      expect(fileBreadcrumbParent("")).toBeNull();

      const entries: ProjectEntry[] = rng.shuffle([
        { path: "src/file10.ts", kind: "file" },
        { path: "src/file2.ts", kind: "file" },
        { path: "src/z-dir", kind: "directory" },
        { path: "src/a-dir", kind: "directory" },
        { path: "src/a-dir/nested.ts", kind: "file" },
        { path: "other/outside.ts", kind: "file" },
      ]);
      const children = fileBreadcrumbChildren(entries, "src");
      expect(children.map((c) => `${c.kind}:${c.label}`)).toEqual([
        "directory:a-dir",
        "directory:z-dir",
        "file:file2.ts",
        "file:file10.ts",
      ]);
    });
  });
});

describe("web.toolCallDiff.crlf_quoted_and_relative_headers", () => {
  it("normalizes Windows CRLF and quoted/tab workspace roots in patch headers without altering body lines", () => {
    const roots = [
      "C:\\Users\\Dev\\My Repo",
      "D:\\Work\\Project_1",
      '/tmp/ws "quoted"\tdir',
      "/home/dev/acme",
    ];
    runSeeded(SEEDS, (_seed, rng) => {
      const root = rng.pick(roots);
      const isWin = /^[A-Za-z]:\\/.test(root);
      const sep = isWin ? "\\" : "/";
      const rel = `src/mod-${rng.int(1, 50)}.ts`;
      const abs = `${root}${sep}${isWin ? rel.replaceAll("/", "\\") : rel}`;
      const bodyToken = `sentinel_${rng.int(1000, 9999)}`;
      const crlf = isWin ? "\r\n" : "\n";
      const rawPatch = [
        `--- ${abs}`,
        `+++ ${abs}`,
        "@@ -1,1 +1,2 @@",
        ` const before = "${bodyToken}";`,
        `+const after = "${abs}";`,
      ].join(crlf);

      const { patch } = toolCallDiff(
        {
          fileName: abs,
          diffStr: rawPatch,
          status: "completed",
        },
        root,
      );
      const expectedRel = isWin ? rel.replaceAll("/", "\\") : rel;
      if (isWin) expect(patch).toContain("\r\n");
      const rendered = getRenderablePatch(patch);
      expect(rendered?.kind).toBe("files");
      if (rendered?.kind !== "files") throw new Error("Expected rendered file diff");
      expect(resolveFileDiffPath(rendered.files[0]!)).toBe(expectedRel);
      expect(rendered.files[0]!.additionLines.join("")).toContain(abs);
    });
  });
});

describe("web.composerLogic.cursor_roundtrip_and_triggers", () => {
  it("preserves cursor bounds, CJK full-width delimiters, and trailing space swallowing", () => {
    const delimiters = [" ", "\u3000", "\uFF0C", "\u00A0"];
    runSeeded(SEEDS, (_seed, rng) => {
      const delim = rng.pick(delimiters);
      const fileQuery = `src/app-${rng.int(1, 99)}.ts`;
      const textWithFile = `check${delim}@${fileQuery}`;
      const pathTrigger = detectComposerTrigger(textWithFile, textWithFile.length);
      expect(pathTrigger).toEqual({
        kind: "path",
        query: fileQuery,
        rangeStart: textWithFile.indexOf("@"),
        rangeEnd: textWithFile.length,
      });

      const skillName = `skill_${rng.int(1, 50)}`;
      const textWithSkill = `run${delim}$${skillName}`;
      const skillTrigger = detectComposerTrigger(textWithSkill, textWithSkill.length);
      expect(skillTrigger?.kind).toBe("skill");
      expect(skillTrigger?.query).toBe(skillName);

      const prompt = `Inspect @src/index.ts and $lint now ${rng.int(1, 99)}`;
      const collapsedEnd = collapseExpandedComposerCursor(prompt, prompt.length);
      expect(collapsedEnd).toBeGreaterThan(0);
      expect(collapsedEnd).toBeLessThanOrEqual(prompt.length);
      expect(expandCollapsedComposerCursor(prompt, collapsedEnd)).toBe(prompt.length);

      const rawCursor = rng.int(-5, prompt.length + 5);
      const clamped = clampCollapsedComposerCursor(prompt, rawCursor);
      expect(clamped).toBeGreaterThanOrEqual(0);
      expect(clamped).toBeLessThanOrEqual(collapsedEnd);

      const base = "edit @f next";
      const end = extendReplacementRangeForTrailingSpace(base, 7, "@file.ts ");
      expect(end).toBe(8);
      expect(extendReplacementRangeForTrailingSpace(base, 7, "@file.ts")).toBe(7);

      expect(composerRequiresModifier("mod-enter", "single line")).toBe(true);
      expect(composerRequiresModifier("mod-enter-multiline", "line1\nline2")).toBe(true);
      expect(composerRequiresModifier("mod-enter-multiline", "single line")).toBe(false);
    });
  });
});

describe("web.terminalLinks.extraction_and_resolution", () => {
  it("extracts sorted non-overlapping links for C#, quoted names, ZWNJ, and tilde paths", () => {
    runSeeded(SEEDS, (_seed, rng) => {
      const lineNo = rng.int(1, 999);
      const colNo = rng.int(1, 120);
      const csLine = `Program.cs(${lineNo},${colNo}): error CS1002: ; expected`;
      const csLinks = extractTerminalLinks(csLine);
      expect(
        csLinks.some((link) => link.kind === "path" && link.text.startsWith("Program.cs")),
      ).toBe(true);

      const mixedLine = `see 'Q&A notes/file-${rng.int(1, 9)}.md' and https://example.com/${lineNo} and docs/گزارش\u200Cها.md`;
      const matches = extractTerminalLinks(mixedLine);
      for (const current of matches) {
        expect(current.start).toBeGreaterThanOrEqual(0);
        expect(current.end).toBeLessThanOrEqual(mixedLine.length);
        expect(current.end).toBeGreaterThan(current.start);
      }
      expect(matches.some((m) => m.kind === "url" && isTerminalUrl(m.text))).toBe(true);
      expect(matches.some((m) => m.text.includes("گزارش\u200Cها.md"))).toBe(true);
      expect(matches.some((m) => m.text.includes("Q&A notes/file-"))).toBe(true);

      const home = `/Users/dev-${rng.int(1, 9)}`;
      expect(resolveTerminalLinkTarget("~/notes/todo.md", "/work/repo", undefined, home)).toBe(
        `${home}/notes/todo.md`,
      );
      expect(isTerminalLinkActivation({ metaKey: true, ctrlKey: false }, "MacIntel")).toBe(true);
      expect(isTerminalLinkActivation({ metaKey: false, ctrlKey: true }, "Win32")).toBe(true);
      expect(isTerminalLinkActivation({ metaKey: true, ctrlKey: false }, "Win32")).toBe(false);
    });
  });
});

describe("web.markdownLinks.resolution_and_normalization", () => {
  it("normalizes Windows drive keys, file URIs, and tilde home links deterministically", () => {
    runSeeded(SEEDS, (_seed, rng) => {
      const id = rng.int(1, 99);
      const home = `/home/user-${id}`;
      const cwd = `${home}/project`;
      const tildeMeta = resolveMarkdownFileLinkMeta(`~/docs/spec-${id}.md#L12`, cwd, cwd, home);
      expect(tildeMeta?.filePath).toBe(`${home}/docs/spec-${id}.md`);
      expect(tildeMeta?.line).toBe(12);

      const relMeta = resolveInlineCodeFileLinkMeta(`src/app-${id}.ts:18:4`, cwd, cwd, home);
      expect(relMeta?.workspaceRelativePath).toBe(`src/app-${id}.ts`);
      expect(relMeta?.line).toBe(18);
      expect(relMeta?.column).toBe(4);

      const winKey = normalizeMarkdownLinkHrefKey(`C:\\Work\\Proj\\file-${id}.ts`);
      expect(winKey).toBe(`C:/Work/Proj/file-${id}.ts`);
      expect(rewriteMarkdownFileUriHref(`file:///tmp/demo-${id}.ts#L5`)).toBe(
        `/tmp/demo-${id}.ts#L5`,
      );
    });
  });
});

describe("web.threadRoutes.encoded_paths_and_render_state", () => {
  it("round-trips encoded route params and maintains render-state precedence across permutations", () => {
    const ids = ["env/1", "env+2", "local", "thread a/b", "thread:42"];
    runSeeded(SEEDS, (_seed, rng) => {
      const envId = EnvironmentId.make(rng.pick(ids));
      const threadId = ThreadId.make(rng.pick(ids));
      const ref = scopeThreadRef(envId, threadId);
      const params = buildThreadRouteParams(ref);
      const encodedPath = `/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`;
      expect(isThreadRoutePathname(encodedPath, ref)).toBe(true);
      expect(isThreadRoutePathname(`${encodedPath}/`, ref)).toBe(true);
      expect(isThreadRoutePathname("/%ZZ/bad", ref)).toBe(false);

      const target: ThreadRouteTarget | null = resolveThreadRouteTarget(params);
      expect(target).toEqual({ kind: "server", threadRef: ref });
      expect(resolveActiveThreadRouteRef(target, null)).toEqual(ref);

      expect(
        resolveThreadRouteRenderState({
          bootstrapComplete: false,
          serverThreadExists: true,
          serverThreadDeleted: false,
          unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
          draftThreadExists: false,
          environmentUnreachable: true,
        }),
      ).toBe("ready");
      expect(
        resolveThreadRouteRenderState({
          bootstrapComplete: false,
          serverThreadExists: false,
          serverThreadDeleted: false,
          unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
          draftThreadExists: false,
          environmentUnreachable: true,
        }),
      ).toBe("unreachable");
      expect(
        resolveThreadRouteRenderState({
          bootstrapComplete: true,
          serverThreadExists: true,
          serverThreadDeleted: true,
          unlistedThreadDetail: EMPTY_ENVIRONMENT_THREAD_STATE,
          draftThreadExists: false,
        }),
      ).toBe("missing");
    });
  });
});

describe("web.branchToolbar.error_detail_and_workspace_modes", () => {
  it("surfaces Git action reason without leaking internal operation/cwd and keeps hysteresis monotonic", () => {
    const reasons = [
      "The remote rejected the push. Push this branch from a terminal to see the server's message.",
      "Another Git process kept the repository's config locked. Wait for it to finish, then retry.",
    ];
    runSeeded(SEEDS, (_seed, rng) => {
      const detail = rng.pick(reasons);
      const internalOp = `GitVcsDriver.internalOp_${rng.int(1, 99)}`;
      const internalCwd = `D:\\secret\\workspace-${rng.int(1, 99)}`;
      const err = new GitCommandError({
        operation: internalOp,
        command: "git push",
        cwd: internalCwd,
        detail,
      });
      const message = toBranchActionErrorMessage(err, mSource);
      expect(message).toBe(detail);
      expect(message).not.toContain(internalOp);
      expect(message).not.toContain(internalCwd);

      expect(
        offersWorkspaceModes({
          isScratchProject: true,
          isGitRepo: true,
          tracksGitRepositories: true,
        }),
      ).toBe(false);
      expect(
        shouldShowComposerContextStrip({
          isDraftHeroState: true,
          persistInActiveThreads: false,
          hasActiveProject: true,
          workspaceModesOffered: false,
          showEnvironmentIndicator: false,
        }),
      ).toBe(true);

      const available = rng.int(100, 400);
      expect(
        resolveContextStripLabelsCompact({
          compact: false,
          neededWidth: available + 1,
          availableWidth: available,
        }),
      ).toBe(true);
      expect(
        resolveContextStripLabelsCompact({
          compact: true,
          neededWidth: available - 8,
          availableWidth: available,
        }),
      ).toBe(true);
      expect(
        resolveContextStripLabelsCompact({
          compact: true,
          neededWidth: available - 20,
          availableWidth: available,
        }),
      ).toBe(false);

      expect(
        resolveEnvironmentOptionLabel({
          isPrimary: true,
          environmentId: EnvironmentId.make("local"),
          runtimeLabel: "Local Environment",
          savedLabel: null,
        }),
      ).toBe("This device");

      const topic = rng.int(1, 99);
      expect(sanitizeNewRefName(`  feature / topic \t ${topic}\n`)).toBe(
        `feature-/-topic-${topic}`,
      );
      expect(sanitizeNewRefName(`branch\u00A0${topic}`)).toBe(`branch\u00A0${topic}`);
    });
  });
});

describe("web.addProjectToMachine.default_copied_and_bom", () => {
  it("classifies default env files, restores stripped UTF-8 BOM, and resolves unambiguous basename links", () => {
    const envFiles = [".env", ".env.local", "apps/web/.env.production", ".envrc", ".dev.vars"];
    const nonEnvFiles = ["src/env.ts", "README.md", ".gitignore", "config/env.json"];
    runSeeded(SEEDS, (_seed, rng) => {
      expect(COPIED_FILES_MAX_COUNT).toBe(200);
      expect(isDefaultCopiedFile(rng.pick(envFiles))).toBe(true);
      expect(isDefaultCopiedFile(rng.pick(nonEnvFiles))).toBe(false);

      const payload = `KEY_${rng.int(1, 999)}=value\n`;
      const utf8Bytes = new TextEncoder().encode(payload).length;
      expect(withDecodedBom({ contents: payload, byteLength: utf8Bytes + 3 })).toBe(
        `\uFEFF${payload}`,
      );
      expect(withDecodedBom({ contents: payload, byteLength: utf8Bytes })).toBe(payload);

      const entries = rng.shuffle([
        { path: "apps/server/src/workspace/WorkspaceEntries.ts", kind: "file" as const },
        { path: "apps/server/src/workspace/WorkspaceEntries.test.ts", kind: "file" as const },
        { path: "apps/web/src/components/ChatView.tsx", kind: "file" as const },
        { path: "packages/shared/src/index.ts", kind: "file" as const },
        { path: "apps/web/src/index.ts", kind: "file" as const },
      ]);
      expect(pickWorkspaceBasenameMatch("WorkspaceEntries.ts", entries)).toBe(
        "apps/server/src/workspace/WorkspaceEntries.ts",
      );
      expect(pickWorkspaceLinkMatch("workspace/WorkspaceEntries.ts", "/repo", entries)).toBe(
        "apps/server/src/workspace/WorkspaceEntries.ts",
      );
      expect(pickWorkspaceLinkMatch("src/index.ts", "/repo", entries)).toBeNull();
      expect(
        pickProjectLinkMatch("components/ChatView.tsx", [
          { root: "/other", entries: [] },
          { root: "/repo", entries },
        ]),
      ).toBe("/repo/apps/web/src/components/ChatView.tsx");
    });
  });
});
