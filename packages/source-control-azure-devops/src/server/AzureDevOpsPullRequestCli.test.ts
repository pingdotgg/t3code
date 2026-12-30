// oxlint-disable effecttsgo/node-builtin-import -- Builds the zip Azure returns and stands in for az writing it.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, expect, it, vi } from "@effect/vitest";
import { SettingsSecretUnresolvedError } from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsCredentials from "./AzureDevOpsCredentials.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import * as AzureDevOpsPullRequestProvider from "./AzureDevOpsPullRequestProvider.ts";
import * as AzureDevOpsRest from "./AzureDevOpsRest.ts";

const mockedExecute = vi.fn<AzureDevOpsCli.AzureDevOpsCli["Service"]["execute"]>();
const mockedGetJson = vi.fn<AzureDevOpsRest.AzureDevOpsRest["Service"]["getJson"]>(
  () => Effect.succeedNone,
);
const ACME_REMOTE = "https://dev.azure.com/acme/platform/_git/web";
const SAVED_ACME = Redacted.make("acme-pat");
const mockedResolveCheckoutRemote = vi.fn<
  AzureDevOpsCli.AzureDevOpsCli["Service"]["resolveCheckoutRemote"]
>(() => Effect.succeed(ACME_REMOTE));
const mockedReadDefaults = vi.fn<AzureDevOpsCli.AzureDevOpsCli["Service"]["readDefaults"]>(() =>
  Effect.succeed(null),
);
const mockedSavedToken = vi.fn<
  AzureDevOpsCredentials.AzureDevOpsCredentials["Service"]["savedToken"]
>(() => Effect.succeedNone);

const layer = it.layer(
  AzureDevOpsPullRequestCli.layer.pipe(
    Layer.provide(
      Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
        execute: mockedExecute,
        resolveCheckoutRemote: mockedResolveCheckoutRemote,
        readDefaults: mockedReadDefaults,
        prepareCommand: (input) =>
          Effect.succeed({
            organization: undefined,
            run: Effect.suspend(() => mockedExecute(input)),
          }),
      }),
    ),
    Layer.provide(Layer.mock(AzureDevOpsRest.AzureDevOpsRest)({ getJson: mockedGetJson })),
    Layer.provide(
      Layer.mock(AzureDevOpsCredentials.AzureDevOpsCredentials)({
        savedToken: mockedSavedToken,
      }),
    ),
    Layer.provide(NodeServices.layer),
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

afterEach(() => {
  mockedExecute.mockReset();
  mockedGetJson.mockReset();
  mockedGetJson.mockImplementation(() => Effect.succeedNone);
  mockedSavedToken.mockReset();
  mockedResolveCheckoutRemote.mockClear();
  mockedReadDefaults.mockClear();
  mockedSavedToken.mockImplementation(() => Effect.succeedNone);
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

  it.effect("names the saved token's account even when it has no pull requests of its own", () =>
    Effect.gen(function* () {
      mockedSavedToken.mockReturnValue(Effect.succeedSome(SAVED_ACME));
      mockedGetJson.mockReturnValue(
        Effect.succeedSome(
          JSON.stringify({
            authenticatedUser: { properties: { Account: { $value: "pat@acme.dev" } } },
          }),
        ),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      assert.strictEqual(yield* cli.getViewer({ cwd: "/w" }), "pat@acme.dev");
      expect(mockedGetJson).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://dev.azure.com/acme/_apis/connectionData",
          apiVersion: "7.1-preview",
        }),
      );
      // Neither the az login account nor a pull request search.
      expect(mockedExecute).not.toHaveBeenCalled();
    }),
  );

  it.effect("names the saved token's account by its pull requests when Azure does not say", () =>
    Effect.gen(function* () {
      mockedSavedToken.mockReturnValue(Effect.succeedSome(SAVED_ACME));
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify([{ ...pullRequestRow, createdBy: { uniqueName: "pat@acme.dev" } }]),
          ),
        ),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      assert.strictEqual(yield* cli.getViewer({ cwd: "/w" }), "pat@acme.dev");
      expect(mockedExecute).toHaveBeenCalledTimes(1);
      expect(mockedExecute.mock.calls[0]?.[0].remoteUrl).toBe(ACME_REMOTE);
      expect(argsOfCall(0)).toEqual(expect.arrayContaining(["--creator", "me"]));
    }),
  );

  it.effect("returns an unknown viewer when a saved token lists no authored pull requests", () =>
    Effect.gen(function* () {
      mockedSavedToken.mockReturnValue(Effect.succeedSome(SAVED_ACME));
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("[]")));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      assert.isNull(yield* cli.getViewer({ cwd: "/w" }));
      expect(mockedExecute).toHaveBeenCalledTimes(1);
      expect(argsOfCall(0)).toEqual(expect.arrayContaining(["--creator", "me"]));
    }),
  );

  it.effect.each(["Environment Project", undefined])(
    "uses the effective CLI default organization and project %s for saved-token viewer lookup",
    (project) =>
      Effect.gen(function* () {
        mockedResolveCheckoutRemote.mockReturnValueOnce(Effect.succeed(null));
        mockedReadDefaults.mockReturnValueOnce(
          Effect.succeed({
            organization: "https://dev.azure.com/globex",
            ...(project === undefined ? {} : { project }),
          }),
        );
        mockedSavedToken.mockReturnValueOnce(Effect.succeedSome(Redacted.make("globex-pat")));
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify([
                { ...pullRequestRow, createdBy: { uniqueName: "viewer@globex.example" } },
              ]),
            ),
          ),
        );
        const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

        assert.strictEqual(yield* cli.getViewer({ cwd: "/w" }), "viewer@globex.example");
        expect(mockedSavedToken).toHaveBeenCalledWith("dev.azure.com/globex");
        expect(mockedGetJson).toHaveBeenCalledWith(
          expect.objectContaining({
            url: "https://dev.azure.com/globex/_apis/connectionData",
          }),
        );
        const args = argsOfCall(0);
        expect(args).toEqual(
          expect.arrayContaining([
            "--detect",
            "false",
            "--organization",
            "https://dev.azure.com/globex",
            "--creator",
            "me",
          ]),
        );
        expect(args.filter((arg) => arg.startsWith("--project="))).toEqual(
          project === undefined ? [] : [`--project=${project}`],
        );
      }),
  );

  it.effect(
    "uses the selected project remote for the viewer even when checkout detection selects another organization",
    () =>
      Effect.gen(function* () {
        const remoteUrl = "https://dev.azure.com/globex/platform/_git/web";
        mockedSavedToken.mockReturnValueOnce(Effect.succeedSome(Redacted.make("globex-pat")));
        mockedGetJson.mockReturnValueOnce(
          Effect.succeedSome(
            JSON.stringify({
              authenticatedUser: { properties: { Account: { $value: "pat@globex.dev" } } },
            }),
          ),
        );
        const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

        assert.strictEqual(yield* cli.getViewer({ cwd: "/w", remoteUrl }), "pat@globex.dev");
        expect(mockedResolveCheckoutRemote).not.toHaveBeenCalled();
        expect(mockedReadDefaults).not.toHaveBeenCalled();
        expect(mockedSavedToken).toHaveBeenCalledWith("dev.azure.com/globex");
        expect(mockedGetJson).toHaveBeenCalledWith(
          expect.objectContaining({
            url: "https://dev.azure.com/globex/_apis/connectionData",
          }),
        );
      }),
  );

  it.effect("names no viewer when the organization's saved token cannot be read", () =>
    Effect.gen(function* () {
      mockedSavedToken.mockReturnValue(
        Effect.fail(new SettingsSecretUnresolvedError({ provider: "Keychain" })),
      );
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      const error = yield* Effect.flip(cli.getViewer({ cwd: "/w" }));

      assert.strictEqual(error._tag, "AzureDevOpsSavedTokenUnreadableError");
      expect(mockedExecute).not.toHaveBeenCalled();
    }),
  );

  it.effect("fails when no sign-in can read pull requests", () =>
    Effect.gen(function* () {
      const signedOut = new AzureDevOpsCli.AzureDevOpsCliAuthenticationError({
        operation: "execute",
        command: "az",
        cwd: "/w",
        argumentCount: 7,
        cause: new Error("signed out"),
      });
      mockedExecute.mockReturnValue(Effect.fail(signedOut));
      const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

      const error = yield* Effect.flip(cli.getViewer({ cwd: "/w" }));

      assert.strictEqual(error._tag, "AzureDevOpsCliAuthenticationError");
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

  it.effect(
    "reads a file over REST when the repository gave its API URL, without starting az",
    () =>
      Effect.gen(function* () {
        mockedGetJson.mockReturnValueOnce(Effect.succeedSome(json({ content: "x" })));
        const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

        const item = yield* cli.readItemContent({
          cwd: "/w",
          location: {
            project: "platform",
            repository: "web",
            apiUrl: "https://dev.azure.com/acme/p1/_apis/git/repositories/r1",
          },
          path: "docs/C#/a&b.md",
          commit: "a".repeat(40),
        });

        assert.strictEqual(item.contents, "x");
        expect(mockedExecute).not.toHaveBeenCalled();
        expect(mockedGetJson.mock.calls[0]?.[0].url).toBe(
          "https://dev.azure.com/acme/p1/_apis/git/repositories/r1/items" +
            "?path=%2Fdocs%2FC%23%2Fa%26b.md&versionDescriptor.versionType=commit" +
            `&versionDescriptor.version=${"a".repeat(40)}` +
            "&includeContent=true&includeContentMetadata=true&$format=json",
        );
      }),
  );

  it.effect.each(["unavailable", "invalid"] as const)(
    "returns CLI comments when REST is %s",
    (rest) =>
      Effect.gen(function* () {
        if (rest === "invalid") mockedGetJson.mockReturnValueOnce(Effect.succeedSome("not-json"));
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(
            output(
              json({
                value: [
                  {
                    id: 19,
                    comments: [
                      {
                        id: 3,
                        content: "Check this branch",
                        publishedDate: "2026-07-01T00:00:00Z",
                      },
                    ],
                  },
                ],
              }),
            ),
          ),
        );
        const cli = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;

        const threads = yield* cli.listThreads({
          cwd: "/w",
          location: {
            project: "platform",
            repository: "web",
            apiUrl: "https://dev.azure.com/acme/p1/_apis/git/repositories/r1",
          },
          number: 42,
        });

        expect(threads.map(({ id, body }) => ({ id, body }))).toEqual([
          { id: "19:3", body: "Check this branch" },
        ]);
        expect(mockedGetJson.mock.calls[0]?.[0].url).toBe(
          "https://dev.azure.com/acme/p1/_apis/git/repositories/r1/pullRequests/42/threads",
        );
        expect(argsOfCall(0)).toContain("pullRequestThreads");
        expect(mockedExecute).toHaveBeenCalledTimes(1);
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
