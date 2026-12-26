// oxlint-disable effecttsgo/node-builtin-import -- Builds the zip Azure returns and stands in for az writing it.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import * as AzureDevOpsPullRequestProvider from "./AzureDevOpsPullRequestProvider.ts";

const mockedExecute = vi.fn<AzureDevOpsCli.AzureDevOpsCli["Service"]["execute"]>();

const layer = it.layer(
  AzureDevOpsPullRequestCli.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
          execute: mockedExecute,
        }),
        NodeServices.layer,
      ),
    ),
  ),
);

function output(stdout: string) {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

const VCS_DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;

function outputWithin(maxOutputBytes: number | undefined, response: string) {
  const ceiling = maxOutputBytes ?? VCS_DEFAULT_MAX_OUTPUT_BYTES;
  return ceiling >= Buffer.byteLength(response)
    ? output(response)
    : { ...output(response.slice(0, ceiling)), stdoutTruncated: true };
}

const json = (value: Record<string, unknown>) => JSON.stringify(value);

const pullRequestRow = {
  pullRequestId: 42,
  title: "Add the page",
  status: "active",
  sourceRefName: "refs/heads/feat/page",
  targetRefName: "refs/heads/main",
  creationDate: "2026-07-01T00:00:00Z",
  url: "https://dev.azure.com/acme/_apis/git/repositories/web/pullRequests/42",
  repository: { name: "web", project: { name: "platform" } },
};

const oneIteration = {
  value: [
    {
      id: 1,
      sourceRefCommit: { commitId: "a".repeat(40) },
      commonRefCommit: { commitId: "b".repeat(40) },
    },
  ],
};

function pullRequestRows(
  count: number,
  firstNumber: number,
): ReadonlyArray<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    pullRequestId: firstNumber + index,
    title: `Pull request ${firstNumber + index}`,
    status: "active",
    sourceRefName: "refs/heads/feat/page",
    targetRefName: "refs/heads/main",
    creationDate: "2026-07-01T00:00:00Z",
    repository: { name: "web", project: { name: "platform" } },
    url: `https://dev.azure.com/acme/_apis/git/repositories/web/pullRequests/${firstNumber + index}`,
  }));
}

function pullRequests(count: number, firstNumber: number): string {
  return JSON.stringify(pullRequestRows(count, firstNumber));
}

/** Entries as Azure streams them: data descriptors, with sizes only in the central directory. */
function streamedZip(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly data: Uint8Array;
    readonly stored?: true;
  }>,
): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const method = entry.stored ? 0 : 8;
    const body = entry.stored ? Buffer.from(entry.data) : NodeZlib.deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x0008, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(body.length, 8);
    descriptor.writeUInt32LE(entry.data.length, 12);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0008, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, name, body, descriptor);
    directory.push(central, name);
    offset += local.length + name.length + body.length + descriptor.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralDirectory, end]);
}

function argsOfCall(index: number): ReadonlyArray<string> {
  const call = mockedExecute.mock.calls[index];
  assert.isDefined(call);
  return call[0].args;
}

/** Read the body while az would: its file is gone once the write returns. */
function answerWrite(fileSystem: FileSystem.FileSystem, bodies: Array<unknown>) {
  mockedExecute.mockImplementationOnce((input) => {
    const file = input.args[input.args.indexOf("--in-file") + 1];
    assert.isDefined(file);
    return fileSystem.readFileString(file).pipe(
      Effect.map((text) => {
        bodies.push(JSON.parse(text));
        return output("{}");
      }),
      Effect.orDie,
    );
  });
}

function bodyFileOfCall(index: number): string {
  const args = argsOfCall(index);
  const file = args[args.indexOf("--in-file") + 1];
  assert.isDefined(file);
  return file;
}

const LOCATION = { project: "platform", repository: "web" };

afterEach(() => {
  mockedExecute.mockReset();
});

layer("AzureDevOpsPullRequestCli.layer", (it) => {
  it.effect("reports the latest pushed source commit even while the trial merge is stale", () =>
    Effect.gen(function* () {
      const previousHead = "a".repeat(40);
      const latestHead = "c".repeat(40);
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(json({ ...pullRequestRow, lastMergeSourceCommit: { commitId: previousHead } })),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              json({
                value: [
                  {
                    id: 2,
                    sourceRefCommit: { commitId: latestHead },
                    commonRefCommit: { commitId: "b".repeat(40) },
                  },
                  ...oneIteration.value,
                ],
              }),
            ),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(output(json({ changeEntries: [] }))))
        .mockReturnValueOnce(Effect.succeed(output("[]")))
        .mockReturnValueOnce(
          Effect.succeed(output(json({ count: 1, value: [{ id: "4f1c", name: "release-1.0" }] }))),
        );
      const provider = yield* AzureDevOpsPullRequestProvider.make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "platform/web",
        host: "dev.azure.com",
        number: 42,
      });

      expect(detail.headSha).toBe(latestHead);
      expect(argsOfCall(2)).toContain("iterationId=2");
      expect(argsOfCall(4)).toContain("pullRequestLabels");
      expect(detail.labels).toEqual([{ name: "release-1.0", color: null }]);
      expect(mockedExecute).toHaveBeenCalledTimes(5);
    }),
  );

  it.effect("reads an Azure pull request page larger than the VCS default output limit", () =>
    Effect.gen(function* () {
      const rows = pullRequestRows(100, 1).map((row) => ({
        ...row,
        description: "x".repeat(10_000),
      }));
      const response = JSON.stringify(rows);
      expect(Buffer.byteLength(response)).toBeGreaterThan(1_000_000);

      mockedExecute.mockImplementationOnce((input) =>
        Effect.succeed(outputWithin(input.maxOutputBytes, response)),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "web",
        state: "merged",
        involvement: "all",
        viewer: "bilal@acme.dev",
        limit: 99,
      });

      assert.strictEqual(batch.items.length, 99);
      assert.isTrue(batch.truncated);
    }),
  );

  it.effect("steps over what it has already handed over, which is all Azure can be told", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequests(3, 1))));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.listPullRequests({
        cwd: "/w",
        repository: "web",
        state: "open",
        involvement: "all",
        viewer: "bilal@acme.dev",
        limit: 10,
        cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 20 },
      });

      const args = argsOfCall(0);
      expect(args).toContain("--skip");
      assert.strictEqual(args[args.indexOf("--skip") + 1], "20");
      expect(args).not.toContain("2026-07-02T00:00:00Z");
    }),
  );

  it.effect("asks Azure for the author's pull requests by creator", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequests(1, 1))));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.listPullRequests({
        cwd: "/w",
        repository: "web",
        state: "open",
        involvement: "reviewing",
        viewer: "bilal@acme.dev",
        limit: 10,
        author: "ana@acme.dev",
      });

      expect(argsOfCall(0)).toContain("--creator=ana@acme.dev");
      expect(argsOfCall(0)).toContain("--reviewer=bilal@acme.dev");
    }),
  );

  it.effect("sends a repository, viewer and author that look like `@path` as text", () =>
    Effect.gen(function* () {
      // az has one stdin; it reads each further value from a file that holds the text.
      const filed = new Map<string, string>();
      mockedExecute.mockImplementationOnce((input) =>
        Effect.sync(() => {
          for (const arg of input.args) {
            const match = /^(--\w+)=@(.+)$/u.exec(arg);
            if (match?.[1] === undefined || match[2] === undefined || match[2] === "-") continue;
            filed.set(match[1], NodeFS.readFileSync(match[2], "utf8"));
          }
          return output(pullRequests(1, 1));
        }),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.listPullRequests({
        cwd: "/w",
        repository: "@web",
        state: "open",
        involvement: "reviewing",
        viewer: "@bilal",
        limit: 10,
        author: "@ana",
      });

      expect(argsOfCall(0)).toContain("--repository=@-");
      assert.strictEqual(mockedExecute.mock.calls[0]?.[0].stdin, "@web");
      assert.deepStrictEqual(
        [...filed],
        [
          ["--reviewer", "@bilal"],
          ["--creator", "@ana"],
        ],
      );
      expect(argsOfCall(0).filter((arg) => arg.startsWith("@"))).toEqual([]);
    }),
  );

  it.effect("reads the signed-in account, which az reports as a bare value", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(JSON.stringify({ name: "bilal@acme.dev", type: "user" }))),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      const viewer = yield* cli.getViewer({ cwd: "/w" });

      assert.strictEqual(viewer, "bilal@acme.dev");
      expect(argsOfCall(0)).toEqual([
        "account",
        "show",
        "--query",
        "user",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }),
  );

  it.effect("sends a description that starts with a dash as one value, not as a flag", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output("{}")));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.updatePullRequest({
        cwd: "/w",
        number: 42,
        body: "- rewrote the page\n- kept the rest",
      });

      expect(argsOfCall(0)).toContain("--description=- rewrote the page\n- kept the rest");
    }),
  );

  it.effect(
    "sends a title or description that looks like `@path` as text, not as a file for az to read",
    () =>
      Effect.gen(function* () {
        mockedExecute.mockReturnValue(Effect.succeed(output("{}")));
        const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

        yield* cli.updatePullRequest({
          cwd: "/w",
          number: 42,
          title: "@notes.txt",
          body: "@notes.txt",
        });

        // az replaces an argument that starts with `@`, or whose text after the first `=` does, with that file's contents.
        const fileReads = argsOfCall(0).flatMap((arg) => {
          const value = arg.startsWith("@") ? arg : arg.slice(arg.indexOf("=") + 1);
          return (arg.startsWith("@") || arg.includes("=")) && value.startsWith("@")
            ? [value.slice(1)]
            : [];
        });
        expect(fileReads).not.toContain("notes.txt");
        // Each `@` value goes over stdin, which reaches az wherever it runs; one per call.
        expect(mockedExecute.mock.calls.map(([call]) => call.stdin)).toEqual([
          "@notes.txt",
          "@notes.txt",
        ]);
      }),
  );

  it.effect("names the head's blob as what a cleared file was cleared at", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify({
                pullRequestId: 42,
                title: "Add the page",
                status: "active",
                sourceRefName: "refs/heads/feat/page",
                targetRefName: "refs/heads/main",
                creationDate: "2026-07-01T00:00:00Z",
                url: "https://dev.azure.com/acme/_apis/git/repositories/web/pullRequests/42",
                repository: { name: "web", project: { name: "platform" } },
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify({
                value: [
                  {
                    id: 1,
                    sourceRefCommit: { commitId: "a".repeat(40) },
                    commonRefCommit: { commitId: "b".repeat(40) },
                  },
                  {
                    id: 2,
                    sourceRefCommit: { commitId: "c".repeat(40) },
                    commonRefCommit: { commitId: "b".repeat(40) },
                  },
                ],
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify({
                changeEntries: [
                  { changeType: "edit", item: { path: "/README.md", objectId: "8f80" } },
                  { changeType: "add", item: { path: "/DEMO.md", objectId: "0ca4" } },
                ],
              }),
            ),
          ),
        );
      const provider = yield* AzureDevOpsPullRequestProvider.make;

      assert.strictEqual(provider.capabilities.viewedFiles, "environment");
      assert.isDefined(provider.getFileRevisions);
      const answer = yield* provider.getFileRevisions({
        cwd: "/w",
        repository: "web",
        host: "dev.azure.com",
        number: 42,
        paths: ["README.md"],
      });

      expect(argsOfCall(2)).toContain("iterationId=2");
      expect([...answer.revisions]).toEqual([["README.md", "8f80"]]);
    }),
  );

  it.effect("takes Azure's own word on a file it will not spell out", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              json({
                pullRequestId: 42,
                title: "Add the page",
                status: "active",
                sourceRefName: "refs/heads/feat/page",
                targetRefName: "refs/heads/main",
                creationDate: "2026-07-01T00:00:00Z",
                url: "https://dev.azure.com/acme/_apis/git/repositories/web/pullRequests/42",
                repository: { name: "web", project: { name: "platform" } },
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              json({
                value: [
                  {
                    id: 1,
                    sourceRefCommit: { commitId: "a".repeat(40) },
                    commonRefCommit: { commitId: "b".repeat(40) },
                  },
                ],
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              json({
                changeEntries: [
                  { changeType: "add", item: { path: "/logo.png", objectId: "8f80" } },
                ],
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(json({ content: "iVBORw0KGgo=", contentMetadata: { isBinary: true } })),
          ),
        );
      const provider = yield* AzureDevOpsPullRequestProvider.make;

      const slice = yield* provider.getDiff({
        cwd: "/w",
        repository: "web",
        host: "dev.azure.com",
        number: 42,
      });

      expect(argsOfCall(3)).toContain("includeContentMetadata=true");
      expect(slice.patch).toContain("Binary files a/logo.png and b/logo.png differ");
      assert.isTrue(slice.truncated);
    }),
  );

  it.effect("tracks the threads to the push named, against the merge base", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(json({ value: [] }))));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.listThreads({ cwd: "/w", location: LOCATION, number: 42, iterationId: 3 });

      expect(argsOfCall(0)).toEqual([
        "devops",
        "invoke",
        "--detect",
        "true",
        "--area",
        "git",
        "--resource",
        "pullRequestThreads",
        "--api-version",
        "7.1",
        "--route-parameters",
        "project=platform",
        "repositoryId=web",
        "pullRequestId=42",
        "--query-parameters",
        "$iteration=3",
        "$baseIteration=0",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }),
  );

  it.effect("opens a thread on the conversation with its words in a file, never in argv", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodies: Array<unknown> = [];
      answerWrite(fileSystem, bodies);
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;
      const body = '- a bullet first, and "quotes"\n\nthen more';

      yield* cli.createThread({ cwd: "/w", location: LOCATION, number: 42, body });

      expect(argsOfCall(0)).toEqual([
        "devops",
        "invoke",
        "--detect",
        "true",
        "--area",
        "git",
        "--resource",
        "pullRequestThreads",
        "--api-version",
        "7.1",
        "--route-parameters",
        "project=platform",
        "repositoryId=web",
        "pullRequestId=42",
        "--http-method",
        "POST",
        "--in-file",
        bodyFileOfCall(0),
        "--only-show-errors",
        "--output",
        "json",
      ]);
      expect(argsOfCall(0).some((arg) => arg.includes("bullet"))).toBe(false);
      expect(bodies).toEqual([
        {
          comments: [{ parentCommentId: 0, content: body, commentType: "text" }],
          status: "active",
        },
      ]);
      // The file lives only as long as the request that reads it.
      expect(yield* fileSystem.exists(bodyFileOfCall(0))).toBe(false);
    }),
  );

  it.effect("pins a thread to one line, on the side of the diff it was written against", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodies: Array<unknown> = [];
      answerWrite(fileSystem, bodies);
      answerWrite(fileSystem, bodies);
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.createThread({
        cwd: "/w",
        location: LOCATION,
        number: 42,
        body: "Rename this.",
        anchor: { path: "src/app.ts", line: 12, side: "right" },
      });
      yield* cli.createThread({
        cwd: "/w",
        location: LOCATION,
        number: 42,
        body: "Why was this dropped?",
        anchor: { path: "src/old.ts", line: 3, side: "left" },
      });

      expect(bodies).toEqual([
        {
          comments: [{ parentCommentId: 0, content: "Rename this.", commentType: "text" }],
          status: "active",
          // In Azure's own spelling of the path, which leads with a slash.
          threadContext: {
            filePath: "/src/app.ts",
            rightFileStart: { line: 12, offset: 1 },
            rightFileEnd: { line: 12, offset: 1 },
          },
        },
        {
          comments: [{ parentCommentId: 0, content: "Why was this dropped?", commentType: "text" }],
          status: "active",
          threadContext: {
            filePath: "/src/old.ts",
            leftFileStart: { line: 3, offset: 1 },
            leftFileEnd: { line: 3, offset: 1 },
          },
        },
      ]);
    }),
  );

  it.effect("replies under the comment that opened the thread", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodies: Array<unknown> = [];
      answerWrite(fileSystem, bodies);
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.replyToThread({
        cwd: "/w",
        location: LOCATION,
        number: 42,
        threadId: "7",
        body: "Renamed.",
      });

      expect(argsOfCall(0)).toEqual([
        "devops",
        "invoke",
        "--detect",
        "true",
        "--area",
        "git",
        "--resource",
        "pullRequestThreadComments",
        "--api-version",
        "7.1",
        "--route-parameters",
        "project=platform",
        "repositoryId=web",
        "pullRequestId=42",
        "threadId=7",
        "--http-method",
        "POST",
        "--in-file",
        bodyFileOfCall(0),
        "--only-show-errors",
        "--output",
        "json",
      ]);
      expect(bodies).toEqual([{ content: "Renamed.", parentCommentId: 1, commentType: "text" }]);
    }),
  );

  it.effect("resolves a thread as fixed and reopens it as active", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodies: Array<unknown> = [];
      answerWrite(fileSystem, bodies);
      answerWrite(fileSystem, bodies);
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;
      const thread = { cwd: "/w", location: LOCATION, number: 42, threadId: "7" };

      yield* cli.setThreadResolution({ ...thread, resolved: true });
      yield* cli.setThreadResolution({ ...thread, resolved: false });

      expect(argsOfCall(0)).toEqual([
        "devops",
        "invoke",
        "--detect",
        "true",
        "--area",
        "git",
        "--resource",
        "pullRequestThreads",
        "--api-version",
        "7.1",
        "--route-parameters",
        "project=platform",
        "repositoryId=web",
        "pullRequestId=42",
        "threadId=7",
        "--http-method",
        "PATCH",
        "--in-file",
        bodyFileOfCall(0),
        "--only-show-errors",
        "--output",
        "json",
      ]);
      expect(bodies).toEqual([{ status: "fixed" }, { status: "active" }]);
    }),
  );

  it.effect(
    "reads a batch of files from one blobs zip, keeping only what Azure's read would say",
    () =>
      Effect.gen(function* () {
        const id = (digit: string) => digit.repeat(40);
        const utf8 = (text: string) => new TextEncoder().encode(text);
        let sent = "";
        mockedExecute.mockImplementationOnce((input) =>
          Effect.sync(() => {
            const flag = (name: string) => input.args[input.args.indexOf(name) + 1] ?? "";
            sent = NodeFS.readFileSync(flag("--in-file"), "utf8");
            NodeFS.writeFileSync(
              flag("--out-file"),
              streamedZip([
                { name: id("a"), data: utf8("plain text\n") },
                { name: id("b"), data: utf8("\uFEFFcafé ✓\n") },
                { name: id("c"), data: Uint8Array.of(0x89, 0x50, 0x00, 0x01) },
                // Windows-1252 "café" and UTF-16: Azure decodes these itself.
                { name: id("d"), data: Uint8Array.of(0x63, 0x61, 0x66, 0xe9) },
                { name: id("e"), data: Uint8Array.of(0xff, 0xfe, 0x68, 0x00) },
                { name: id("f"), data: utf8("stored\n"), stored: true },
                { name: id("9"), data: utf8("never asked for\n") },
              ]),
            );
            return output("");
          }),
        );
        const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

        const blobs = yield* cli.readBlobs({
          cwd: "/w",
          location: { project: "platform", repository: "web" },
          objectIds: [id("A"), id("b"), id("C"), id("d"), id("e"), id("f"), id("a"), "../etc"],
        });

        expect(JSON.parse(sent)).toEqual([id("A"), id("b"), id("C"), id("d"), id("e"), id("f")]);
        expect(argsOfCall(0)).toEqual(
          expect.arrayContaining(["blobs", "POST", "application/zip", "project=platform"]),
        );
        expect(Object.fromEntries(blobs)).toEqual({
          [id("a")]: { contents: "plain text\n", isBinary: false },
          [id("b")]: { contents: "café ✓\n", isBinary: false },
          [id("c")]: { contents: "", isBinary: true },
          [id("f")]: { contents: "stored\n", isBinary: false },
        });
      }),
  );

  it.effect("refuses a reviewer az would read as a flag, before running anything", () =>
    Effect.gen(function* () {
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      const error = yield* Effect.flip(
        cli.setPullRequestReviewers({
          cwd: "/w",
          number: 42,
          reviewers: ["--query"],
          requested: true,
        }),
      );

      assert.strictEqual(error._tag, "AzureDevOpsReviewerNameError");
      assert.strictEqual(mockedExecute.mock.calls.length, 0);
    }),
  );

  it.effect("completes a rebase merge with a rebase strategy", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output(json(pullRequestRow))));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.runPullRequestAction({
        cwd: "/w",
        number: 42,
        action: "merge",
        mergeMethod: "rebase",
      });

      expect(JSON.stringify(mockedExecute.mock.calls)).toContain("rebase");
    }),
  );

  it.effect.each([
    { action: "merge", allowed: { allowRebase: true, allowRebaseMerge: true }, strategy: "rebase" },
    { action: "merge", allowed: { allowRebaseMerge: true }, strategy: "rebaseMerge" },
    {
      action: "enable-auto-merge",
      allowed: { allowRebaseMerge: true },
      strategy: "rebaseMerge",
    },
  ] as const)("$action rebases with $strategy where the branch allows $allowed", (scenario) =>
    Effect.gen(function* () {
      const sent: unknown[] = [];
      mockedExecute.mockImplementation(({ args }) =>
        Effect.sync(() => {
          if (args.includes("policy")) {
            return output(
              JSON.stringify([
                {
                  status: "rejected",
                  configuration: {
                    isBlocking: true,
                    type: { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab" },
                    settings: scenario.allowed,
                  },
                },
              ]),
            );
          }
          const file = args[args.indexOf("--in-file") + 1];
          if (args.includes("--in-file") && file !== undefined) {
            expect(args).toContain("repositoryId=web/pullRequests/42");
            sent.push(JSON.parse(NodeFS.readFileSync(file, "utf8")));
          }
          if (args.includes("--auto-complete")) {
            expect(args).not.toContain("--squash");
            sent.push("auto-complete");
          }
          return output(
            json({
              ...pullRequestRow,
              lastMergeSourceCommit: { commitId: "a".repeat(40) },
              completionOptions: { deleteSourceBranch: true, mergeCommitMessage: null },
            }),
          );
        }),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      yield* cli.runPullRequestAction({
        cwd: "/w",
        number: 42,
        action: scenario.action,
        mergeMethod: "rebase",
      });

      // Azure replaces the options as a whole, so the ones already set go along.
      const completionOptions = { deleteSourceBranch: true, mergeStrategy: scenario.strategy };
      expect(sent).toEqual(
        scenario.action === "merge"
          ? [
              {
                status: "completed",
                lastMergeSourceCommit: { commitId: "a".repeat(40) },
                completionOptions,
              },
            ]
          : [{ completionOptions }, "auto-complete"],
      );
    }),
  );
});
