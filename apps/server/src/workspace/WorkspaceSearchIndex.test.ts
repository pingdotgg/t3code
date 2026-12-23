import * as NodeModule from "node:module";

import { FileFinder, type GrepResult, type WatchEvent } from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const testLayer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

afterEach(() => {
  vi.restoreAllMocks();
});

it.live("keeps file filters and whitespace in regex searches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-regex-filters-" });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.makeDirectory(path.join(cwd, "other"));
    yield* fileSystem.writeFileString(path.join(cwd, "src/app.ts"), "  HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "src/api.ts"), "fetch('/API/Users')\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.js"), " HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/crlf.txt"), "tail;\r\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string) =>
      searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
    const paths = (query: string) =>
      search(query).pipe(
        Effect.map((result) => result.matches.map((match) => match.path).toSorted()),
      );

    expect(yield* paths("^  hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("src/ ^  hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("^  hello src/")).toEqual(["src/app.ts"]);
    expect(yield* paths("(?x)^  hello")).toEqual(["other/app.ts"]);
    expect(yield* paths("(?-x)^  hello")).toEqual(["src/app.ts"]);
    const caseSensitive = yield* searchIndex.searchContents({
      query: "^  HELLO",
      limit: 10,
      caseSensitive: true,
      wholeWord: false,
      useRegex: true,
    });
    expect(caseSensitive.matches.map((match) => match.path)).toEqual(["src/app.ts"]);
    expect(yield* paths("src/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("!other/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("*.js hel+o")).toEqual(["other/app.js"]);
    expect(yield* paths("Api/uSERS")).toEqual(["src/api.ts"]);
    expect(yield* paths("src/ api/users")).toEqual(["src/api.ts"]);
    expect(yield* paths("/api/")).toEqual(["src/api.ts"]);
    expect(yield* paths("tail;$")).toEqual(["other/crlf.txt"]);
    expect(yield* paths("other/ tail;$")).toEqual(["other/crlf.txt"]);
    expect(yield* paths("tail;.$")).toEqual([]);
    const invalid = yield* search("a.b(");
    expect(invalid.regexFallbackError).toBeDefined();
    expect(invalid.regexFallbackError).not.toContain("(?R");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("skips .git segments but keeps .gitignore and .github searchable", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-git-segment-" });
    yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    yield* fileSystem.makeDirectory(path.join(cwd, ".github"));
    yield* fileSystem.makeDirectory(path.join(cwd, "linked"));
    yield* fileSystem.writeFileString(path.join(cwd, ".github/ci.yml"), "needle\n");
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "# needle\n");
    yield* fileSystem.writeFileString(path.join(cwd, "linked/.git"), "gitdir: needle\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query: "needle",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });

    expect(result.matches.map((match) => match.path).toSorted()).toEqual([
      ".github/ci.yml",
      ".gitignore",
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("answers content searches with git grep while a slow content index builds", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const repoRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-warmup-" });
    yield* vcsProcess.run({
      operation: "test.gitInit",
      command: "git",
      args: ["init"],
      cwd: repoRoot,
    });
    // User git config must not change git grep's records or make it refuse --untracked.
    for (const setting of ["grep.column", "grep.fullName", "submodule.recurse"]) {
      yield* vcsProcess.run({
        operation: "test.gitConfig",
        command: "git",
        args: ["config", setting, "true"],
        cwd: repoRoot,
      });
    }
    const cwd = path.join(repoRoot, "project");
    yield* fileSystem.makeDirectory(cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\ndata/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/a.ts"),
      "const Needle = 1;\r\nneedles(a.b);\nnone\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "needle\n");
    // fff leaves out what `.ignore` excludes, so git results must leave it out too.
    yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n!data/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "out/deep"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "out/deep/g.txt"), "needle\n");
    // Git grep reads a file whole, so it must not be given one over fff's 10 MiB cap: untracked,
    // under a folder `.ignore` re-includes, or tracked with a small blob behind a clean filter.
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 64, " ");
    oversized.write("needle kiwi\n");
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess.run({ operation: "test.git", command: "git", args, cwd });
    yield* fileSystem.writeFile(path.join(cwd, "oversized.txt"), oversized);
    yield* fileSystem.makeDirectory(path.join(cwd, "data"));
    yield* fileSystem.writeFile(path.join(cwd, "data/large.txt"), oversized);
    yield* fileSystem.writeFileString(path.join(cwd, "data/small.txt"), "kiwi\n");
    yield* git("config", "filter.pointer.clean", "git hash-object --stdin");
    yield* fileSystem.writeFileString(
      path.join(repoRoot, ".git/info/attributes"),
      "*.bin filter=pointer\n",
    );
    yield* fileSystem.writeFile(path.join(cwd, "filtered.bin"), oversized);
    yield* git("add", "filtered.bin");

    let isWarmupComplete = false;
    const grep = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
      } satisfies GrepResult,
    }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
      getScanProgressAsync: async () => ({
        ok: true as const,
        value: { isScanning: false, isWarmupComplete },
      }),
      watchAsync: async () => ({ ok: true as const, value: () => undefined }),
      grepAsync: grep,
    } as unknown as FileFinder;
    const noPcreFinder = {
      ...finder,
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create")
      .mockReturnValueOnce({ ok: true, value: finder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder });

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      searchIndex.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        ...input,
      });

    expect(yield* search({})).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
        {
          path: "src/a.ts",
          lineNumber: 2,
          lineContent: "needles(a.b);",
          matchRanges: [{ start: 0, end: 6 }],
        },
      ],
      truncated: false,
    });
    expect((yield* search({ caseSensitive: true, wholeWord: true })).matches).toEqual([]);
    expect((yield* search({ query: "kiwi" })).matches.map((match) => match.path)).toEqual([
      "data/small.txt",
    ]);
    expect((yield* search({ query: "a.b" })).matches.map((match) => match.matchRanges)).toEqual([
      [{ start: 8, end: 11 }],
    ]);
    expect(
      (yield* search({ query: "ne+dles?", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }], [{ start: 0, end: 7 }]]);
    // Git's match text can end on the `\r` of a CRLF line.
    expect(
      (yield* search({ query: "needle|1;.*", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [
        { start: 6, end: 12 },
        { start: 15, end: 17 },
      ],
      [{ start: 0, end: 6 }],
    ]);
    expect(
      (yield* search({ query: "\\r", useRegex: true })).matches.map((match) => match.matchRanges),
    ).toEqual([[]]);
    expect(
      (yield* search({ query: "1;$", useRegex: true })).matches.map((match) => match.matchRanges),
    ).toEqual([[{ start: 15, end: 17 }]]);
    expect((yield* search({ query: "1;.$", useRegex: true })).matches).toEqual([]);
    expect(
      (yield* search({ query: "[a-z]e", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [{ start: 4, end: 6 }],
      [
        { start: 6, end: 8 },
        { start: 10, end: 12 },
      ],
      [
        { start: 0, end: 2 },
        { start: 4, end: 6 },
      ],
      [{ start: 2, end: 4 }],
    ]);
    const invalid = yield* search({ query: "a.b(", useRegex: true });
    expect(invalid.matches).toEqual([]);
    expect(invalid.regexFallbackError).toBeDefined();
    expect(invalid.regexFallbackError).not.toContain("(*ANYCRLF)");
    expect(yield* search({ limit: 1 })).toMatchObject({ truncated: true });
    expect(grep).not.toHaveBeenCalled();

    // When git cannot give regex results or their ranges, fff answers once ready instead.
    const failingGitIndex = (
      failingArgument: string,
      stderr: string,
      output: { readonly exitCode: number; readonly stdout: string } = {
        exitCode: 128,
        stdout: "",
      },
    ) =>
      WorkspaceSearchIndex.make(cwd, "content").pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.args.includes(failingArgument)
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(output.exitCode),
                    stdout: output.stdout,
                    stderr,
                    stdoutTruncated: output.exitCode === 0,
                    stderrTruncated: false,
                  })
                : vcsProcess.run(input),
          }),
        ),
      );
    const regexInput = {
      query: "ne+dles?",
      limit: 10,
      caseSensitive: false,
      wholeWord: true,
      useRegex: true,
    };
    const noPcreIndex = yield* failingGitIndex(
      "-P",
      "fatal: cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE\n",
    );
    expect((yield* noPcreIndex.searchContents(regexInput)).regexFallbackError).toBeUndefined();
    expect(grep).toHaveBeenCalledTimes(1);
    const noRangesIndex = yield* failingGitIndex("-o", "fatal: unexpected failure\n");
    yield* noRangesIndex.searchContents(regexInput);
    expect(grep).toHaveBeenCalledTimes(2);
    // Ranges output cut off after line 1: line 2 is left out and the result says so.
    const cutRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00007\u0000Needle\nsrc/a.ts\u00002",
    });
    expect(yield* cutRangesIndex.searchContents(regexInput)).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
      ],
      truncated: true,
    });
    // A column that does not point at its text (a file edited between the two runs, or invalid
    // UTF-8 before the match) still lands on that text, never on other text.
    const staleRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00001\u0000Needle\n",
    });
    expect(
      (yield* staleRangesIndex.searchContents(regexInput)).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }]]);
    yield* fileSystem.writeFile(
      path.join(cwd, "src/latin1.ts"),
      new Uint8Array([...Buffer.from("caf"), 0xe9, ...Buffer.from(" needle needle\n")]),
    );
    expect(
      (yield* search({ query: "needle", wholeWord: true, useRegex: true })).matches.map((match) => [
        match.path,
        match.matchRanges,
      ]),
    ).toEqual([
      ["src/a.ts", [{ start: 6, end: 12 }]],
      [
        "src/latin1.ts",
        [
          { start: 5, end: 11 },
          { start: 12, end: 18 },
        ],
      ],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/latin1.ts"));
    // Outside a UTF-8 locale, git's `.` matches one byte of `中`.
    yield* fileSystem.writeFileString(path.join(cwd, "src/cjk.ts"), "x中 y\n");
    vi.stubEnv("LC_ALL", "C");
    const partialCharacter = yield* search({ query: "x.", wholeWord: true, useRegex: true }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
    expect(partialCharacter.matches.map((match) => [match.path, match.matchRanges])).toEqual([
      ["src/cjk.ts", [{ start: 0, end: 2 }]],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/cjk.ts"));

    // Git only folds ASCII in the C locale; the ready index also folds accented letters.
    yield* fileSystem.writeFileString(path.join(cwd, "src/accents.ts"), "CAFÉ\ncaféine\ncafé\n");
    vi.stubEnv("LC_ALL", "C");
    const accented = yield* search({ query: "café", wholeWord: true }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
    expect(accented.matches).toEqual([
      {
        path: "src/accents.ts",
        lineNumber: 1,
        lineContent: "CAFÉ",
        matchRanges: [{ start: 0, end: 4 }],
      },
      {
        path: "src/accents.ts",
        lineNumber: 3,
        lineContent: "café",
        matchRanges: [{ start: 0, end: 4 }],
      },
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/accents.ts"));

    // Lines longer than the 512-character cap are matched whole, then show only ranges that fit.
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/long.ts"),
      [
        `${" ".repeat(600)}token`,
        `${" ".repeat(507)}tokenized`,
        `é token ${"d".repeat(600)} token`,
        `é tokenized${" ".repeat(600)}token`,
        // The cap falls inside the emoji, so the shown line drops it whole.
        `token ${"a".repeat(505)}😀`,
      ].join("\n"),
    );
    const longLines = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      search({ query: "token", ...input }).pipe(
        Effect.map((result) =>
          result.matches.map((match) => [
            match.lineNumber,
            match.lineContent.length,
            match.matchRanges,
          ]),
        ),
      );
    const wholeWordLines = [
      [1, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, []],
      [5, 511, [{ start: 0, end: 5 }]],
    ];
    expect(yield* longLines({ wholeWord: true })).toEqual(wholeWordLines);
    expect(yield* longLines({ query: "tok+en", wholeWord: true, useRegex: true })).toEqual(
      wholeWordLines,
    );
    expect(yield* longLines({ query: "tok+en\\w*", useRegex: true })).toEqual([
      [1, 512, []],
      [2, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, [{ start: 2, end: 11 }]],
      [5, 511, [{ start: 0, end: 5 }]],
    ]);

    // Windows cannot name a file with a newline.
    if (HostProcess.Platform.defaultValue() !== "win32") {
      const newlinePath = "src/one\ntwo.txt";
      yield* fileSystem.writeFileString(path.join(cwd, newlinePath), "unique_lf_needle\n");
      for (const input of [
        { query: "unique_lf_needle" },
        { query: "unique_lf_n.+", useRegex: true },
      ]) {
        expect((yield* search({ ...input, caseSensitive: true })).matches).toEqual([
          {
            path: newlinePath,
            lineNumber: 1,
            lineContent: "unique_lf_needle",
            matchRanges: [{ start: 0, end: 16 }],
          },
        ]);
      }
      yield* fileSystem.remove(path.join(cwd, newlinePath));
    }

    // More oversized files than fit on git's command line: git would read the rest whole, so the
    // search waits for the index instead.
    yield* fileSystem.makeDirectory(path.join(cwd, "many"));
    for (let index = 0; index < 100; index += 1) {
      yield* fileSystem.link(
        path.join(cwd, "oversized.txt"),
        path.join(cwd, `many/${String(index).padEnd(200, "x")}.txt`),
      );
    }
    expect((yield* Effect.flip(search({})))._tag).toBe("WorkspaceSearchIndexScanTimedOut");
    yield* fileSystem.remove(path.join(cwd, "many"), { recursive: true });

    // Git would search a file filter as text, so a filtered query waits for the index.
    for (const query of ["src/ needle", "needle *.ts"]) {
      expect((yield* Effect.flip(search({ query })))._tag).toBe("WorkspaceSearchIndexScanTimedOut");
    }

    isWarmupComplete = true;
    yield* search({});
    expect(grep).toHaveBeenCalledTimes(3);
    expect(finder.destroy).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// fff reads HOME on Linux and macOS but the user profile on Windows, so a temp HOME cannot stand in there.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to index a workspace rooted at the home directory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-search-home-" }),
        );
        yield* fs.makeDirectory(path.join(home, "OneDrive", "Remix"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "OneDrive", "Remix", "part.stl"), "solid part\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("HOME", home)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        const result = yield* WorkspaceSearchIndex.make(home).pipe(
          Effect.flatMap((searchIndex) => searchIndex.search("stl", 50, undefined, false)),
          Effect.map(({ entries }) => entries),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: (error) => Effect.succeed(error._tag),
          }),
        );

        expect(result).toBe("WorkspaceSearchIndexCreateFailed");
      }),
    ).pipe(Effect.provide(testLayer)),
);

// Real fff: the native whole-word pattern must return what the plain search and the JS word check did.
it.live.each([
  { query: "needle", caseSensitive: true, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
  { query: "NEEDLE", caseSensitive: false, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
])("matches whole words in a real workspace for $query", ({ query, caseSensitive, expected }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-whole-word-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.ts"),
      "needleSuffix\nneedle, needle.\n\u00e9needle\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "notes.md"), "needle *.ts\n");
    yield* fileSystem.writeFileString(path.join(cwd, "fold.txt"), "\u017f\ns\n\u212a\nk\n");
    yield* fileSystem.writeFile(
      path.join(cwd, "unicode.txt"),
      Buffer.concat([
        Buffer.from(`${"wörldé\n".repeat(150)}wörld\nWöRLD “wörld”\nWÖRLD\nwörld²\n²`),
        Buffer.of(0xff, 0x0a, 0xff),
        Buffer.from("wörld"),
        Buffer.of(0xe2, 0x82, 0x0a),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query,
      limit: 500,
      caseSensitive,
      wholeWord: true,
      useRegex: false,
    });

    expect(
      result.matches
        .map(
          (match) =>
            `${match.path}:${match.lineNumber}:${match.matchRanges.map((range) => `${range.start}-${range.end}`).join(",")}`,
        )
        .toSorted(),
    ).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds indexed whole-word hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-long-line-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      [
        `${" ".repeat(600)}needle`,
        `${" ".repeat(600)}needleSuffix`,
        // The preview is cut right after these hits, and inside the é.
        `${" ".repeat(505)}needle\u00e9`,
        `${" ".repeat(506)}needle ${"x".repeat(100)}`,
        // Rust's `\b` takes `²` for a boundary; the JS word check does not.
        `${" ".repeat(600)}needle²`,
        "needleé x",
      ].join("\n"),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { query?: string; wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual([1, 2, 3, 4, 5, 6]);
    expect(yield* search({ wholeWord: true, useRegex: false })).toEqual([1, 4]);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // An empty alternative matches beside any space, which must not confirm a long line.
    expect(yield* search({ query: "needle|^", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    expect(yield* search({ query: "ne+dle", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // The shorter alternative must not hide the whole word that starts with it.
    const alternatives = yield* searchIndex.searchContents({
      query: "needle|needleé",
      limit: 10,
      caseSensitive: true,
      wholeWord: true,
      useRegex: true,
    });
    expect(alternatives.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
      [1, []],
      [3, []],
      [4, [{ start: 506, end: 512 }]],
      [6, [{ start: 0, end: 7 }]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds plain whole-word phrase hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-long-phrase-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      `${" ".repeat(600)}user.id\n${" ".repeat(600)}user.idle\n${" ".repeat(600)}User.Id here\n`,
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; caseSensitive: boolean }) =>
      searchIndex
        .searchContents({ query: "user.id", limit: 10, useRegex: false, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, caseSensitive: true })).toEqual([1, 2]);
    expect(yield* search({ wholeWord: true, caseSensitive: true })).toEqual([1]);
    expect(yield* search({ wholeWord: true, caseSensitive: false })).toEqual([1, 3]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps literal whitespace and escapes in plain content searches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-search-literal-whitespace-",
    });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "search.ts"),
      [
        "foo\\n",
        "  return",
        "return",
        "a  b",
        "a b",
        "a\tb",
        "trail ",
        "trail",
        "re = /\\/api/",
        "path /api",
        "re2 = /\\*x/",
        "star *x",
        "sh \\!x",
        "bang !x",
        "foo \\*x",
        "foo *x",
        "é\\/api",
        "é/api",
        "c:\\new",
        "foo\\N",
      ].join("\n") + "\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "other.txt"), "  return\n");
    yield* fileSystem.writeFileString(path.join(cwd, "nul.txt"), "nul\u0000x\n");
    const loneWords = ["!lone", "src/*", "*.md"];
    const loneFiles = ["lone.md", "other.md", "src/lone.rs"];
    for (const file of loneFiles) {
      yield* fileSystem.writeFileString(path.join(cwd, file), loneWords.join("\n"));
    }

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string, caseSensitive = false) =>
      searchIndex
        .searchContents({ query, limit: 10, caseSensitive, wholeWord: false, useRegex: false })
        .pipe(
          Effect.map((result) =>
            result.matches
              .toSorted((a, b) => a.path.localeCompare(b.path) || a.lineNumber - b.lineNumber)
              .map((match) => `${match.path}:${match.lineNumber}`),
          ),
        );

    expect(yield* search("foo\\n")).toEqual(["search.ts:1", "search.ts:20"]);
    expect(yield* search("foo\\n", true)).toEqual(["search.ts:1"]);
    expect(yield* search("  return")).toEqual(["other.txt:1", "search.ts:2"]);
    expect(yield* search("  return", true)).toEqual(["other.txt:1", "search.ts:2"]);
    expect(yield* search("a  b")).toEqual(["search.ts:4"]);
    expect(yield* search("a  b", true)).toEqual(["search.ts:4"]);
    expect(yield* search("a\tb")).toEqual(["search.ts:6"]);
    expect(yield* search("trail ")).toEqual(["search.ts:7"]);
    expect(yield* search("trail ", true)).toEqual(["search.ts:7"]);
    expect(yield* search("  return *.ts")).toEqual(["search.ts:2"]);
    expect(yield* search("\\/api")).toEqual(["search.ts:9", "search.ts:17"]);
    expect(yield* search("\\/api", true)).toEqual(["search.ts:9", "search.ts:17"]);
    expect(yield* search("\\*x")).toEqual(["search.ts:11", "search.ts:15"]);
    expect(yield* search("\\!x")).toEqual(["search.ts:13"]);
    expect(yield* search("foo \\*x")).toEqual(["search.ts:15"]);
    expect(yield* search("C:\\New")).toEqual(["search.ts:19"]);
    expect(yield* search("foo\\N")).toEqual(["search.ts:1", "search.ts:20"]);
    expect(
      yield* searchIndex.searchContents({
        query: "nul\u0000x",
        limit: 10,
        caseSensitive: false,
        wholeWord: true,
        useRegex: false,
      }),
    ).toMatchObject({ matches: [] });
    for (const query of loneWords) {
      const result = yield* searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect({ query, paths: result.matches.map((match) => match.path).toSorted() }).toEqual({
        query,
        paths: loneFiles,
      });
    }
    // Queries containing only spaces or tabs remain out of scope because the web input never sends them.
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds non-ASCII capitals as typed with match case off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-capitals-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.md"),
      "Über alles\nÜBER?\nCafé au lait\nη οδος εδω\nÉCOLE/X\nécole/x\nStraße\nSTRAẞE\néfoo\né\u00a0*foo\n",
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.md"),
      `${"Überall\n".repeat(150)}Über\n`,
    );

    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "src", "notes.rs"),
      "café\nCAFÉ\nCafé au\nCafé  au\nfoo ÉCOLE/X\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "élan.txt"), "!élan\nhello\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other.txt"), "!élan\nhello\nfunción {a,b}\n");
    const loneWords = ["!lone", "src/*", "*.md", "!x\\new"];
    const loneFiles = ["lone.md", "other.md", "src/lone.rs"];
    for (const file of loneFiles) {
      yield* fileSystem.writeFileString(path.join(cwd, file), loneWords.join("\n"));
    }
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    // fff reads files newest first, so words.md's 100 capped matches can come before notes.md.
    const search = (query: string, wholeWord = false, caseSensitive = false) =>
      searchIndex
        .searchContents({ query, limit: 200, caseSensitive, wholeWord, useRegex: false })
        .pipe(
          Effect.map((result) =>
            result.matches
              .filter((match) => wholeWord || match.path === "notes.md")
              .toSorted((a, b) => a.path.localeCompare(b.path) || a.lineNumber - b.lineNumber)
              .map(({ path, lineNumber, matchRanges }) => [path, lineNumber, matchRanges]),
          ),
        );

    const ueber = [
      ["notes.md", 1, [{ start: 0, end: 4 }]],
      ["notes.md", 2, [{ start: 0, end: 4 }]],
    ];
    expect(yield* search("Über")).toEqual(ueber);
    expect(yield* search("ÜBER")).toEqual(ueber);
    expect(yield* search("über")).toEqual(ueber);
    expect(yield* search("ÜBER?")).toEqual([["notes.md", 2, [{ start: 0, end: 5 }]]]);
    expect(yield* search("café")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("uber")).toEqual([]);
    expect(yield* search("über", false, true)).toEqual([]);
    // A lowered capital still finds the lowercase letter, final sigma included, as before.
    expect(yield* search("CAFÉ")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("ΟΔΟΣ")).toEqual([["notes.md", 4, [{ start: 2, end: 6 }]]]);
    // ß uppercases to SS in JavaScript, so ß and ẞ are paired by hand.
    const strasse = [
      ["notes.md", 7, [{ start: 0, end: 6 }]],
      ["notes.md", 8, [{ start: 0, end: 6 }]],
    ];
    expect(yield* search("straße")).toEqual(strasse);
    expect(yield* search("STRAẞE")).toEqual(strasse);
    // A whole word is still found past 100 lines that hold it inside longer words.
    expect(yield* search("Über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    expect(yield* search("über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    // A slash inside one word is text, not a path filter.
    const school = [
      ["notes.md", 5, [{ start: 0, end: 7 }]],
      ["notes.md", 6, [{ start: 0, end: 7 }]],
    ];
    expect(yield* search("ÉCOLE/X")).toEqual(school);
    expect(yield* search("école/x")).toEqual(school);
    for (const query of [
      "src/ café",
      "src/ CAFÉ",
      "café src/",
      "CAFÉ src/",
      "*.rs café",
      "*.rs CAFÉ",
      "!notes.md café",
      "!notes.md CAFÉ",
      "src/*.RS CAFÉ",
    ]) {
      const result = yield* searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect({
        query,
        matches: result.matches.map(({ path, lineNumber }) => [path, lineNumber]),
      }).toEqual({
        query,
        matches: [
          ["src/notes.rs", 1],
          ["src/notes.rs", 2],
          ["src/notes.rs", 3],
          ["src/notes.rs", 4],
        ],
      });
    }
    for (const [query, expected] of [
      ["foo ÉCOLE/X", [["src/notes.rs", 5]]],
      ["foo école/x", [["src/notes.rs", 5]]],
      ["café  au", [["src/notes.rs", 4]]],
      ["é\n*foo", []],
      ["É\u00a0*FOO", [["notes.md", 10]]],
      // A lone word is text, so it finds the file it would leave out as a filter.
      [
        "!élan",
        [
          ["other.txt", 1],
          ["élan.txt", 1],
        ],
      ],
      ["élan !ÉLAN.TXT", [["other.txt", 1]]],
      ["FUNCIÓN {A,B}", [["other.txt", 3]]],
    ] as const) {
      const result = yield* searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(result.matches.map(({ path, lineNumber }) => [path, lineNumber]).toSorted()).toEqual(
        expected,
      );
    }
    for (const query of loneWords) {
      for (const caseSensitive of [false, true]) {
        const result = yield* searchIndex.searchContents({
          query,
          limit: 10,
          caseSensitive,
          wholeWord: false,
          useRegex: false,
        });
        const files = result.matches.map((match) => match.path).toSorted();
        expect({ query, caseSensitive, files }).toEqual({ query, caseSensitive, files: loneFiles });
      }
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("does not retry an unchanged literal fallback query", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-retry-guard-" });
    const grepAsync = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
        regexFallbackError: "invalid literal fallback",
      } satisfies GrepResult,
    }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: async () => ({ ok: true as const, value: true }),
      getScanProgressAsync: async () => ({ ok: true as const, value: { isScanning: false } }),
      watchAsync: async () => ({ ok: true as const, value: () => undefined }),
      grepAsync,
    } as unknown as FileFinder;
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content").pipe(
      Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
        ok: true,
        value: finder,
      })),
    );

    const result = yield* searchIndex.searchContents({
      query: "foo\\N",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });

    expect(result).toMatchObject({ matches: [], regexFallbackError: "invalid literal fallback" });
    expect(grepAsync).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "whole-word regex search finds a word past 100 lines that hold it inside longer words",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-regex-cap-" });
      yield* fileSystem.writeFileString(
        path.join(cwd, "words.ts"),
        `${"getUserName\n".repeat(110)}getUser\n`,
      );

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const result = yield* searchIndex.searchContents({
        query: "get[U]ser",
        limit: 10,
        caseSensitive: true,
        wholeWord: true,
        useRegex: true,
      });
      expect(result.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
        [111, [{ start: 0, end: 7 }]],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("maps fff content match ranges on non-UTF-8 lines", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-non-utf8-" });
    yield* fileSystem.writeFile(
      path.join(cwd, "latin1.ts"),
      Buffer.concat([
        Buffer.from("caf"),
        Buffer.of(0xe9),
        Buffer.from(" needle\r\ncaf"),
        Buffer.of(0xe9, 0xe9),
        Buffer.from(" needle needle\r\n"),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(
          Effect.map((result) =>
            result.matches.map((match) => [match.lineNumber, match.matchRanges]),
          ),
        );
    const expected = [
      [1, [{ start: 5, end: 11 }]],
      [
        2,
        [
          { start: 6, end: 12 },
          { start: 13, end: 19 },
        ],
      ],
    ];
    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual(expected);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "content search reports a file past the per-file match cap as truncated in both backends",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-content-file-cap-" });
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "out"));
      yield* fileSystem.writeFileString(path.join(cwd, "dense.ts"), "overcap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "exact.ts"), "exactcap\n".repeat(100));
      yield* fileSystem.writeFileString(
        path.join(cwd, "whole.ts"),
        `${"wordcap\n".repeat(100)}${"wordcapExtra\n".repeat(20)}`,
      );
      yield* fileSystem.writeFileString(
        path.join(cwd, "fields.ts"),
        `${"user.identity, user.name字段\n".repeat(110)}userXid, user.id, user.name\n`,
      );
      yield* fileSystem.writeFileString(path.join(cwd, "dashes.ts"), "xa-a-a\n");
      yield* fileSystem.writeFileString(path.join(cwd, "out/dense.ts"), "igncap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "other.ts"), "overcap\nexactcap\nigncap\n");

      const create = vi.spyOn(FileFinder, "create");
      const scanProgress = vi
        .spyOn(FileFinder.prototype, "getScanProgressAsync")
        .mockResolvedValue({
          ok: true,
          value: {
            scannedFilesCount: 0,
            isScanning: true,
            isWatcherReady: false,
            isWarmupComplete: false,
          },
        });
      const grep = vi.spyOn(FileFinder.prototype, "grepAsync");
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const search = (query: string, { wholeWord = false, useRegex = false } = {}) =>
        searchIndex.searchContents({
          query,
          limit: 500,
          caseSensitive: true,
          wholeWord,
          useRegex,
        });
      const runChecks = Effect.fn(function* () {
        const over = yield* search("overcap");
        expect(over.matches.filter((match) => match.path === "dense.ts")).toHaveLength(100);
        expect(over.matches).toHaveLength(101);
        expect(over.truncated).toBe(true);

        const exact = yield* search("exactcap");
        expect(exact.matches).toHaveLength(101);
        expect(exact.truncated).toBe(false);

        const whole = yield* search("wordcap", { wholeWord: true, useRegex: true });
        expect(whole.matches).toHaveLength(100);
        expect(whole.truncated).toBe(false);

        expect(yield* search("user.id", { wholeWord: true })).toMatchObject({
          matches: [{ lineNumber: 111, matchRanges: [{ start: 9, end: 16 }] }],
          truncated: false,
        });

        expect(yield* search("a-a", { wholeWord: true })).toMatchObject({
          matches: [{ path: "dashes.ts", matchRanges: [{ start: 3, end: 6 }] }],
        });

        const ignored = yield* search("igncap");
        expect(ignored.matches.map((match) => match.path)).toEqual(["other.ts"]);
        expect(ignored.truncated).toBe(false);
      });

      yield* runChecks();
      expect(grep).not.toHaveBeenCalled();
      scanProgress.mockRestore();
      const finder = create.mock.results[0]?.value;
      if (!finder?.ok) return yield* Effect.die("Could not get the native content index");
      expect(yield* Effect.promise(() => finder.value.waitForIndexReady(15_000))).toEqual({
        ok: true,
        value: true,
      });
      yield* runChecks();
      expect(grep).toHaveBeenCalled();
      expect(yield* search("user.name", { wholeWord: true })).toMatchObject({
        matches: [{ lineNumber: 111, matchRanges: [{ start: 18, end: 27 }] }],
        truncated: false,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("fills missing shared ancestors even when a listed parent follows its children", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-ancestors-" });
    const items = ["a/b/c/two", "a/b/c/one", "a/b/c/", "a/b/c/two", "a/b/d/one"].map(
      (relativePath) => ({
        type: relativePath.endsWith("/") ? "directory" : "file",
        item: { relativePath },
      }),
    );
    const finder = {
      destroy: () => undefined,
      waitForIndexReady: async () => ({ ok: true, value: true }),
      getScanProgressAsync: async () => ({ ok: true, value: { isScanning: false } }),
      watchAsync: async () => ({ ok: true, value: () => undefined }),
      directorySearchAsync: async () => ({ ok: true, value: { items: [] } }),
      mixedSearchAsync: async () => ({ ok: true, value: { items, totalMatched: items.length } }),
    } as unknown as FileFinder;
    const index = yield* WorkspaceSearchIndex.make(cwd).pipe(
      Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
        ok: true,
        value: finder,
      })),
    );
    expect(yield* index.list()).toEqual({
      entries: [
        { path: "a", kind: "directory" },
        { path: "a/b", kind: "directory" },
        { path: "a/b/c", kind: "directory" },
        { path: "a/b/c/one", kind: "file" },
        { path: "a/b/c/two", kind: "file" },
        { path: "a/b/d", kind: "directory" },
        { path: "a/b/d/one", kind: "file" },
      ],
      truncated: false,
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("restricts warmup regex ranges to matched literal paths and skips empty results", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcs = yield* VcsProcess.VcsProcess;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-regex-ranges-" });
    yield* vcs.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    yield* fs.writeFileString(path.join(cwd, "[a].txt"), "needle needle\nneedle\n");
    yield* fs.writeFileString(path.join(cwd, "a.txt"), "no hit\n");
    const finder = {
      destroy: () => undefined,
      getScanProgressAsync: async () => ({ ok: true, value: { isScanning: true } }),
      watchAsync: async () => ({ ok: true, value: () => undefined }),
    } as unknown as FileFinder;
    const calls: Array<ReadonlyArray<string>> = [];
    const index = yield* WorkspaceSearchIndex.make(cwd, "content").pipe(
      Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
        ok: true,
        value: finder,
      })),
      Effect.provideService(
        VcsProcess.VcsProcess,
        VcsProcess.VcsProcess.of({
          run: (input) => {
            if (input.args.includes("-o")) calls.push(input.args);
            return vcs.run(input);
          },
        }),
      ),
    );
    const search = (query: string) =>
      index.searchContents({
        query,
        caseSensitive: true,
        useRegex: true,
        wholeWord: false,
        limit: 10,
      });
    expect(yield* search("abse+nt")).toEqual({ matches: [], truncated: false });
    expect(calls).toHaveLength(0);
    const hits = yield* search("ne+dle");
    expect(hits.matches.map((hit) => hit.matchRanges.length)).toEqual([2, 1]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(-2)).toEqual(["--", ":(literal)[a].txt"]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

type WatchAttempt = PromiseWithResolvers<
  { ok: true; value: () => void } | { ok: false; error: string }
>;

const makeIndexWithPendingWatches = Effect.fn(function* (scope: Scope.Scope) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-" });
  // Only an attempt the test asked for stays pending; any extra one fails at once, so a
  // duplicate registration shows up in the call count instead of hanging the test.
  let awaited: PromiseWithResolvers<WatchAttempt> | undefined;
  const watchAsync = vi.fn(() => {
    if (!awaited) return Promise.resolve({ ok: false as const, error: "unexpected" });
    const attempt: WatchAttempt = Promise.withResolvers();
    awaited.resolve(attempt);
    awaited = undefined;
    return attempt.promise;
  });
  const finder = {
    destroy: () => undefined,
    waitForIndexReady: async () => ({ ok: true, value: true }),
    getScanProgressAsync: async () => ({
      ok: true,
      value: { isScanning: false, isWarmupComplete: true },
    }),
    watchAsync,
    grepAsync: async () => ({
      ok: true,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
      } satisfies GrepResult,
    }),
  } as unknown as FileFinder;
  const index = yield* WorkspaceSearchIndex.make(cwd, "content").pipe(
    Scope.provide(scope),
    Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
      ok: true,
      value: finder,
    })),
  );
  const search = () =>
    index.searchContents({
      query: "x",
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
      limit: 10,
    });
  const nextAttempt = () => {
    const next = Promise.withResolvers<WatchAttempt>();
    awaited = next;
    return Effect.promise(() => next.promise);
  };
  return { watchAsync, search, nextAttempt };
});

it.live("keeps one watcher subscription across concurrent and interrupted reads", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { watchAsync, search, nextAttempt } = yield* makeIndexWithPendingWatches(scope);

    const failing = nextAttempt();
    const concurrent = yield* Effect.forkChild(
      Effect.all([search(), search()], { concurrency: "unbounded" }),
    );
    (yield* failing).resolve({ ok: false, error: "watcher not ready" });
    yield* Fiber.join(concurrent);
    expect(watchAsync).toHaveBeenCalledTimes(1);

    const unwatch = vi.fn();
    const succeeding = nextAttempt();
    const interrupted = yield* Effect.forkChild(search());
    const attempt = yield* succeeding;
    yield* Fiber.interrupt(interrupted);
    attempt.resolve({ ok: true, value: unwatch });
    yield* search();
    expect(watchAsync).toHaveBeenCalledTimes(2);
    expect(unwatch).not.toHaveBeenCalled();

    yield* Scope.close(scope, Exit.void);
    expect(unwatch).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("releases a watcher subscription that arrives after the index closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { search, nextAttempt } = yield* makeIndexWithPendingWatches(scope);
    const started = nextAttempt();
    const pending = yield* Effect.forkChild(search());
    const attempt = yield* started;
    yield* Scope.close(scope, Exit.void);
    yield* Fiber.interrupt(pending);

    const unwatch = vi.fn();
    attempt.resolve({ ok: true, value: unwatch });
    yield* Effect.promise(() => attempt.promise.then(() => undefined));
    expect(unwatch).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// The test clock keeps each read waiting for its rescan instead of answering from the last one.
it.effect("rereads the folders that changed since the last symlink scan", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Folder times are real, and a scan relies on them only once they are a few seconds old.
    yield* TestClock.setTime(4_102_444_800_000);
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incremental-symlinks-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incremental-outside-" });
    const directories = ["late", "linked", "tree", "tree/sub"];
    for (const directory of directories.filter((directory) => directory !== "late")) {
      yield* fs.makeDirectory(path.join(cwd, directory));
    }
    // A past mtime makes adding the link change the stamp even on a coarse filesystem clock.
    yield* fs.utimes(path.join(cwd, "linked"), 0, 0);
    yield* fs.writeFileString(path.join(cwd, "target"), "target\n");
    yield* fs.writeFileString(path.join(cwd, "kept"), "kept\n");

    let emit: ((events: ReadonlyArray<WatchEvent>) => void) | undefined;
    const finder = {
      destroy: () => undefined,
      waitForIndexReady: async () => ({ ok: true, value: true }),
      getScanProgressAsync: async () => ({ ok: true, value: { isScanning: false } }),
      watchAsync: async (onBatch: (events: ReadonlyArray<WatchEvent>) => void) => {
        emit = onBatch;
        return { ok: true, value: () => undefined };
      },
      directorySearchAsync: async () => ({
        ok: true,
        value: { items: directories.map((relativePath) => ({ relativePath })) },
      }),
      mixedSearchAsync: async () => ({ ok: true, value: { items: [], totalMatched: 0 } }),
    } as unknown as FileFinder;
    const index = yield* WorkspaceSearchIndex.make(cwd).pipe(
      Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
        ok: true,
        value: finder,
      })),
    );
    // Every scan is started by an event for a file no link is near, as fff reports none for links.
    const listLinks = Effect.gen(function* () {
      emit?.([{ kind: "created", path: path.join(outside, "unrelated") }]);
      const { entries } = yield* index.list();
      return entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
    });

    // The index reads folders through node:fs/promises, whose ESM exports follow this object.
    const fsPromises: { readdir: (target: string, ...rest: Array<never>) => Promise<unknown> } =
      NodeModule.createRequire(import.meta.url)("node:fs/promises");
    const readdir = fsPromises.readdir;
    const readFolders: string[] = [];
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        fsPromises.readdir = (target, ...rest) => {
          const relative = path.relative(cwd, target);
          if (!relative.startsWith("..")) readFolders.push(relative.split(path.sep).join("/"));
          return readdir(target, ...rest);
        };
        NodeModule.syncBuiltinESMExports();
      }),
      () =>
        Effect.sync(() => {
          fsPromises.readdir = readdir;
          NodeModule.syncBuiltinESMExports();
        }),
    );

    expect(yield* listLinks).toEqual([]);
    expect(readFolders.toSorted()).toEqual(["", "late", "linked", "tree", "tree/sub"]);

    // The first scan's reads are reused: only the changed folder and the unreadable one are read.
    readFolders.length = 0;
    yield* fs.symlink(path.join(cwd, "target"), path.join(cwd, "linked/link"));
    expect(yield* listLinks).toEqual(["linked/link"]);
    expect(readFolders.toSorted(), "folders reread after one change").toEqual(["late", "linked"]);

    // A link's target changes outside the link's folder, and `late` could not be read before.
    yield* fs.remove(path.join(cwd, "target"));
    yield* fs.makeDirectory(path.join(cwd, "late"));
    yield* fs.symlink(path.join(cwd, "kept"), path.join(cwd, "late/link"));
    expect(yield* listLinks).toEqual(["late/link"]);

    // A tree holding nothing but a link is moved in over folders the last scans found empty.
    const staged = path.join(outside, "tree");
    yield* fs.makeDirectory(path.join(staged, "sub"), { recursive: true });
    yield* fs.symlink(path.join(cwd, "kept"), path.join(staged, "sub/link"));
    yield* fs.rename(path.join(cwd, "tree"), path.join(outside, "old-tree"));
    yield* fs.rename(staged, path.join(cwd, "tree"));
    expect(yield* listLinks).toEqual(["late/link", "tree/sub/link"]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
