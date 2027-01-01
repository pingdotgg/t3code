import type {
  AgentOptions,
  FileSystem as SdkFileSystem,
  RunResult,
  SendOptions,
} from "@cursor/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { CursorSettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, vi } from "vite-plus/test";

import { makeCheckoutInvestigation } from "./checkoutInvestigation.ts";
import { makeCursorTextGeneration, runCursorTextGenerationInProcess } from "./textGeneration.ts";
import * as CursorSdk from "./CursorSdk.ts";

const cursorSdkMock = vi.hoisted(() => ({
  create: vi.fn<(options: unknown) => Promise<unknown>>(),
  send: vi.fn<(prompt: string, options?: SendOptions) => Promise<unknown>>(),
  fileSystems: {} as object,
  close: vi.fn(),
  cancel: vi.fn(async () => {}),
  storeOpen: vi.fn<(options: unknown) => Promise<unknown>>(),
  storeDispose: vi.fn(async () => {}),
  prompt: vi.fn<(prompt: string, options: unknown) => Promise<RunResult>>(async () => ({
    id: "run-cursor-text-generation-test",
    status: "finished",
    result:
      '{"subject":"Add generated commit message","body":"- verify cursor sdk text generation"}',
  })),
}));

vi.mock("./sdk.ts", () => ({
  loadCursorSdk: () => ({
    ...cursorSdkMock.fileSystems,
    Agent: { create: cursorSdkMock.create },
    createAgentPlatform: vi.fn(),
    emptyFs: () => ({}),
  }),
  loadCursorSqlite: () => ({ SqliteLocalAgentStore: { open: cursorSdkMock.storeOpen } }),
}));

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let hasCustomPolicy = false;
let customPolicyPaths: ReadonlySet<string> | undefined;
const layerFs = FileSystem.layerNoop({
  exists: (filePath) =>
    Effect.succeed(customPolicyPaths ? customPolicyPaths.has(filePath) : hasCustomPolicy),
  makeTempDirectoryScoped: () => Effect.succeed("/isolated-text-generation"),
  makeDirectory: () => Effect.void,
  readFile: (path) =>
    path.endsWith("screenshot") ? Effect.succeed(pngBytes) : FileSystem.makeNoop({}).readFile(path),
});
const layerTest = Layer.merge(CursorSdk.layer, TestProviderHost.layer()).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, Layer.merge(layerFs, Path.layer))),
);

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const cursorSettings = decodeCursorSettings({ enabled: true });

beforeEach(() => {
  hasCustomPolicy = false;
  customPolicyPaths = undefined;
  cursorSdkMock.fileSystems = {};
  cursorSdkMock.create.mockReset();
  cursorSdkMock.send.mockReset();
  cursorSdkMock.create.mockImplementation(async (options) => {
    cursorSdkMock.send.mockImplementation(async (prompt) => {
      const run = {
        status: "running",
        cancel: cursorSdkMock.cancel,
        wait: async () => {
          const result = await cursorSdkMock.prompt(prompt, options);
          run.status = result.status;
          return result;
        },
      };
      return run;
    });
    return {
      close: cursorSdkMock.close,
      [Symbol.asyncDispose]: async () => {
        cursorSdkMock.close();
      },
      send: cursorSdkMock.send,
    };
  });
  cursorSdkMock.close.mockClear();
  cursorSdkMock.cancel.mockClear();
  cursorSdkMock.storeDispose.mockClear();
  cursorSdkMock.storeOpen.mockReset();
  cursorSdkMock.storeOpen.mockResolvedValue({ dispose: cursorSdkMock.storeDispose });
  cursorSdkMock.prompt.mockReset();
  cursorSdkMock.prompt.mockResolvedValue({
    id: "run-cursor-text-generation-test",
    status: "finished",
    result:
      '{"subject":"Add generated commit message","body":"- verify cursor sdk text generation"}',
  });
});

describe("CursorTextGeneration", () => {
  it.effect("resolves the browser credential for every request after an account change", () =>
    Effect.gen(function* () {
      let apiKey = "first-browser-key";
      const generation = yield* makeCursorTextGeneration(
        cursorSettings,
        {},
        Effect.sync(() => apiKey),
      );
      const input = {
        cwd: process.cwd(),
        branch: "feature/cursor",
        stagedSummary: "M file.ts",
        stagedPatch: "diff",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "auto"),
      };
      yield* generation.generateCommitMessage(input);
      expect(cursorSdkMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "first-browser-key" }),
      );
      apiKey = "second-browser-key";
      yield* generation.generateCommitMessage(input);
      expect(cursorSdkMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "second-browser-key" }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("recovers invalid output after the SDK cannot sandbox", () =>
    Effect.gen(function* () {
      // The SDK checks sandbox support lazily, so create succeeds and send rejects.
      cursorSdkMock.create.mockImplementationOnce(async () => ({
        close: cursorSdkMock.close,
        [Symbol.asyncDispose]: async () => {
          cursorSdkMock.close();
        },
        send: async () => {
          throw new Error(
            "Local SDK sandboxing was requested, but sandboxing is not supported in this environment. Disable local.sandboxOptions.enabled or remove ~/.cursor/sandbox.json to run without sandboxing.",
          );
        },
      }));
      cursorSdkMock.prompt.mockResolvedValueOnce({
        id: "invalid-output-after-sandbox-fallback",
        status: "finished",
        result: "Not JSON",
      });
      const textGeneration = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      });

      const generated = yield* textGeneration.generateCommitMessage({
        cwd: process.cwd(),
        branch: "feature/cursor-text-generation",
        stagedSummary: "M apps/server/src/textGeneration/CursorTextGeneration.ts",
        stagedPatch: "diff --git a/apps/server/src/textGeneration/CursorTextGeneration.ts",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2"),
      });

      expect(generated.subject).toBe("Add generated commit message");
      expect(cursorSdkMock.create).toHaveBeenCalledTimes(3);
      for (const [options] of cursorSdkMock.create.mock.calls) {
        expect(options).toMatchObject({ mode: "agent", tools: [] });
      }
      expect(cursorSdkMock.prompt).toHaveBeenCalledTimes(2);
      expect(cursorSdkMock.close).toHaveBeenCalledTimes(3);
      expect(cursorSdkMock.create.mock.calls[0]?.[0]).toMatchObject({
        local: { sandboxOptions: { enabled: true } },
      });
      expect(cursorSdkMock.create.mock.calls[1]?.[0]).toMatchObject({
        local: {
          cwd: "/isolated-text-generation",
          store: { dispose: cursorSdkMock.storeDispose },
          autoReview: false,
          sandboxOptions: { enabled: false },
          settingSources: [],
          enableAgentRetries: true,
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("accepts json objects with extra assistant text around them", () =>
    Effect.gen(function* () {
      cursorSdkMock.prompt.mockResolvedValueOnce({
        id: "run-cursor-text-generation-test",
        status: "finished",
        result:
          'Sure, here is the JSON:\n```json\n{\n  "subject": "Update README dummy comment with attribution and date",\n  "body": ""\n}\n```\nDone.',
      });
      const textGeneration = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      });

      const generated = yield* textGeneration.generateCommitMessage({
        cwd: process.cwd(),
        branch: "feature/cursor-noisy-json",
        stagedSummary: "M README.md",
        stagedPatch: "diff --git a/README.md b/README.md",
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2",
        },
      });

      expect(generated.subject).toBe("Update README dummy comment with attribution and date");
      expect(generated.body).toBe("");
      expect(cursorSdkMock.prompt).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([{ name: "invalid JSON", result: "Add a generated commit message" }])(
    "retries $name with a fresh agent before returning a commit message",
    ({ result }) =>
      Effect.gen(function* () {
        cursorSdkMock.prompt
          .mockResolvedValueOnce({ id: "invalid-output", status: "finished", result })
          .mockImplementationOnce(async () => {
            expect(cursorSdkMock.close).toHaveBeenCalledOnce();
            return {
              id: "valid-output",
              status: "finished",
              result: '{"subject":"Add generated commit message","body":""}',
            };
          });
        const generation = yield* makeCursorTextGeneration(cursorSettings, {
          CURSOR_API_KEY: "test-cursor-key",
        });
        const generated = yield* generation.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/cursor",
          stagedSummary: "M file.ts",
          stagedPatch: "diff",
          modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "auto"),
        });

        expect(generated).toEqual({
          subject: "Add generated commit message",
          body: "",
        });
        expect(cursorSdkMock.create).toHaveBeenCalledTimes(2);
        expect(cursorSdkMock.close).toHaveBeenCalledTimes(2);
        expect(cursorSdkMock.storeDispose).toHaveBeenCalledOnce();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      status: "error",
      error: { message: "Raw Cursor usage text", code: "PRO_USER_USAGE_LIMIT" },
      detail:
        "Grok Build usage limit reached. Try again later or choose another text-generation provider.",
      usageLimit: true,
    },
    {
      status: "error",
      error: { message: "You've hit your usage limit", code: "RATE_LIMITED_CHANGEABLE" },
      detail:
        "Grok Build usage limit reached. Try again later or choose another text-generation provider.",
      usageLimit: true,
    },
    {
      status: "error",
      error: { message: "Raw Cursor throttle text", status: 429 },
      detail:
        "Grok Build is rate-limiting requests or temporarily out of capacity. Try again shortly or choose another text-generation provider.",
      usageLimit: false,
    },
    {
      status: "error",
      error: { message: "Raw Cursor backend text", code: "internal" },
      detail: "Cursor SDK request finished with an error.",
      usageLimit: false,
    },
    {
      status: "cancelled",
      error: undefined,
      detail: "Cursor SDK request was cancelled.",
      usageLimit: false,
    },
    {
      status: "finished",
      error: undefined,
      detail: "Cursor SDK returned empty output.",
      usageLimit: false,
    },
  ] as const)(
    "does not retry an unsuccessful or empty $status Cursor SDK run ($error.code)",
    ({ status, error, detail, usageLimit }) =>
      Effect.gen(function* () {
        const promptResult = {
          id: "run-cursor-partial-title-test",
          status,
          result: status === "finished" ? "   " : '{"title":"Partial title from a failed run."}',
          ...(error ? { error } : {}),
        } satisfies RunResult;
        cursorSdkMock.prompt.mockResolvedValueOnce(promptResult);
        const generation = yield* makeCursorTextGeneration(cursorSettings, {
          CURSOR_API_KEY: "test-cursor-key",
        });
        const failure = yield* Effect.flip(
          generation.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix the reconnect spinner after a resumed session.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("cursor"),
              model: "composer-2",
            },
          }),
        );
        expect(failure).toBeInstanceOf(TextGenerationError);
        expect(failure.operation).toBe("generateThreadTitle");
        expect(failure.detail).toBe(detail);
        expect(failure.usageLimit).toBe(usageLimit);
        expect(failure.message).not.toContain("Raw Cursor");
        expect(failure.cause).toBe(error);
        expect(cursorSdkMock.close).toHaveBeenCalledOnce();
        expect(cursorSdkMock.prompt).toHaveBeenCalledOnce();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails closed when ambient sandbox policy can expand write access", () =>
    Effect.gen(function* () {
      hasCustomPolicy = true;
      const generation = yield* makeCursorTextGeneration(cursorSettings, { CURSOR_API_KEY: "key" });
      const failure = yield* Effect.flip(
        generation.generateThreadTitle({
          cwd: "/real-workspace",
          message: "Title",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
        }),
      );
      expect(failure.detail).toContain("custom ~/.cursor/sandbox.json");
      expect(cursorSdkMock.prompt).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("sends readable image attachments to the SDK", () =>
    Effect.gen(function* () {
      cursorSdkMock.prompt.mockResolvedValueOnce({
        id: "run-image-title",
        status: "finished",
        result: JSON.stringify({ title: "Image title" }),
      });
      const sdk = yield* CursorSdk.CursorSdk;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const generation = yield* makeCursorTextGeneration(
        cursorSettings,
        { CURSOR_API_KEY: "test-cursor-key" },
        undefined,
        undefined,
        undefined,
        undefined,
        {
          open: () => Effect.die("unused"),
          assertComplete: Effect.void,
          textGenerate: (input) =>
            runCursorTextGenerationInProcess(input).pipe(
              Effect.provideService(CursorSdk.CursorSdk, sdk),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
        },
      );
      const image = (id: string, mimeType: string) =>
        ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(id),
          name: id,
          mimeType,
          sizeBytes: pngBytes.length,
        });
      yield* generation.generateThreadTitle({
        cwd: process.cwd(),
        message: "",
        attachments: [
          image("missing", "image/png"),
          image("screenshot", "image/svg+xml"),
          image("screenshot", "image/jpeg"),
        ],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2"),
      });
      expect(cursorSdkMock.send.mock.calls[0]?.[0]).toEqual({
        text: expect.any(String),
        images: [{ data: pngBytes.toString("base64"), mimeType: "image/png" }],
      });
      expect(cursorSdkMock.create).toHaveBeenCalledWith(
        expect.objectContaining({ local: expect.objectContaining({ fs: {} }) }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delegates to sdkRunner.textGenerate without loading the in-process SDK", () =>
    Effect.gen(function* () {
      const textGenerate = vi.fn(() =>
        Effect.succeed({
          id: "run-worker-title",
          status: "finished",
          result: JSON.stringify({ title: "Worker title" }),
        } satisfies RunResult),
      );
      const generation = yield* makeCursorTextGeneration(
        cursorSettings,
        { CURSOR_API_KEY: "test-cursor-key" },
        undefined,
        undefined,
        undefined,
        undefined,
        {
          open: () => Effect.die("unused"),
          assertComplete: Effect.void,
          textGenerate,
        },
      );
      const result = yield* generation.generateThreadTitle({
        cwd: process.cwd(),
        message: "Run text generation out of process",
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2",
        },
      });
      expect(result.title).toBe("Worker title");
      expect(textGenerate).toHaveBeenCalledOnce();
      expect(cursorSdkMock.create).not.toHaveBeenCalled();
      expect(cursorSdkMock.storeOpen).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "checks the worker instance home for custom sandbox.json before running in worker",
    () =>
      Effect.gen(function* () {
        const workerHome = "/instance-home";
        customPolicyPaths = new Set([`${workerHome}/.cursor/sandbox.json`]);
        const textGenerate = vi.fn(() =>
          Effect.succeed({
            id: "run-worker-title",
            status: "finished",
            result: JSON.stringify({ title: "Should not run" }),
          } satisfies RunResult),
        );
        const generation = yield* makeCursorTextGeneration(
          cursorSettings,
          { CURSOR_API_KEY: "test-cursor-key", HOME: workerHome, USERPROFILE: workerHome },
          undefined,
          undefined,
          undefined,
          undefined,
          {
            open: () => Effect.die("unused"),
            assertComplete: Effect.void,
            textGenerate,
          },
        );
        const failure = yield* Effect.flip(
          generation.generateThreadTitle({
            cwd: "/real-workspace",
            message: "Title",
            modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
          }),
        );
        expect(failure.detail).toContain("custom ~/.cursor/sandbox.json");
        expect(textGenerate).not.toHaveBeenCalled();
      }).pipe(Effect.provide(layerTest)),
  );

  describe("investigating a checkout", () => {
    const guide = { stops: [] };
    const finished = { id: "run-guide", status: "finished", result: '{"stops":[]}' } as const;

    const makeCheckout = Effect.gen(function* () {
      const actual = yield* Effect.promise(() =>
        vi.importActual<typeof import("./sdk.ts")>("./sdk.ts"),
      );
      const sdk = actual.loadCursorSdk();
      cursorSdkMock.fileSystems = sdk;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cursor-investigation-" });
      const checkout = path.join(root, "checkout");
      const git = (...args: ReadonlyArray<string>) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
              { cwd: checkout },
            ),
          )
          .pipe(Effect.map((output) => output.trim()));
      yield* fs.makeDirectory(path.join(checkout, "src"), { recursive: true });
      yield* git("init");
      yield* fs.writeFileString(path.join(checkout, "src", "a.ts"), "const a = 1;\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "first");
      const base = yield* git("rev-parse", "HEAD");
      yield* fs.writeFileString(path.join(checkout, "src", "a.ts"), "const a = 2;\n");
      yield* git("commit", "-am", "second");
      const generation = yield* makeCursorTextGeneration(cursorSettings, {
        CURSOR_API_KEY: "test-cursor-key",
      });
      const generate = (model: string) =>
        generation.generateReviewGuide({
          cwd: checkout,
          projectCwd: checkout,
          number: 1,
          title: "Change a",
          description: "",
          baseBranch: "main",
          baseCommit: base,
          settledReview: "",
          modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), model),
        });
      return { root, checkout, base, git, generate, sdk };
    });

    const layerInvestigation = Layer.merge(CursorSdk.layer, TestProviderHost.layer()).pipe(
      Layer.provideMerge(NodeServices.layer),
    );

    it.live("reads committed files and history and refuses writes and injected commands", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, checkout, base, git, generate } = yield* makeCheckout;
        const canary = path.join(root, "canary").replaceAll("\\", "/");
        yield* fs.writeFileString(path.join(root, "outside.txt"), "outside");
        yield* fs.writeFileString(path.join(checkout, ".gitattributes"), "* diff=canary\n");
        yield* git("add", ".gitattributes");
        yield* git("commit", "-m", "attributes");
        yield* git("config", "diff.external", `echo ran > "${canary}"`);
        yield* git("config", "diff.canary.textconv", `echo ran > "${canary}"; cat`);

        const seen: Record<string, unknown> = {};
        cursorSdkMock.prompt.mockImplementationOnce(async (_prompt, created) => {
          const options = created as AgentOptions;
          const tree = options.local?.fs as SdkFileSystem;
          const tool = options.local?.customTools?.git;
          const run = async (...args: Array<string>) => {
            const result = await tool?.execute({ args }, {});
            return typeof result === "string" ? result : "refused";
          };
          seen.tools = options.tools;
          seen.cwd = options.local?.cwd;
          seen.file = new TextDecoder().decode((await tree.read("/repo/src/a.ts")) as Uint8Array);
          seen.grep = await Array.fromAsync(tree.grep({ pattern: "a = \\d", glob: "*.ts" }));
          seen.write = await tree.write("/repo/src/a.ts", "changed").catch(() => "refused");
          seen.outside = await tree.read(path.join(root, "outside.txt")).catch(() => "refused");
          seen.diff = await run("diff", `${base}...HEAD`, "--", "src/a.ts");
          seen.log = await run("log", "--oneline", `${base}..HEAD`);
          seen.show = await run("show", `${base}:src/a.ts`);
          seen.refused = await Promise.all([
            run("diff", `--output=${canary}`, base, "HEAD"),
            run("log", "-n", `--output=${canary}`),
            run("log", `HEAD; echo ran > ${canary}`),
            run("diff", path.join(root, "outside.txt"), path.join(checkout, ".gitattributes")),
            run("show", "HEAD:../outside.txt"),
            run("commit", "--allow-empty", "-m", "x"),
          ]);
          return finished;
        });

        expect(yield* generate("grok-4.7")).toEqual(guide);
        expect(seen.tools).toEqual(["read", "grep", "glob", "ls", "mcp"]);
        expect(seen.cwd).not.toBe(checkout);
        expect(seen.file).toBe("const a = 2;\n");
        expect(seen.grep).toEqual([
          { path: "/repo/src/a.ts", lineNumber: 1, line: "const a = 2;" },
        ]);
        expect(seen.write).toBe("refused");
        expect(seen.outside).toBe("refused");
        expect(seen.diff).toContain("+const a = 2;");
        expect(seen.log).toContain("second");
        expect(seen.show).toBe("const a = 1;\n");
        expect(seen.refused).toEqual(Array(6).fill("refused"));
        expect(yield* fs.exists(canary)).toBe(false);
        expect(yield* fs.readFileString(path.join(checkout, "src", "a.ts"))).toBe("const a = 2;\n");
      }).pipe(Effect.scoped, Effect.provide(layerInvestigation)),
    );

    it.live("searches with POSIX expressions when git has no PCRE", () =>
      Effect.gen(function* () {
        const { root, checkout, sdk } = yield* makeCheckout;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const withoutPcre = ChildProcessSpawner.make((command) =>
          spawner.spawn(command).pipe(
            Effect.map((child) =>
              ChildProcess.isStandardCommand(command) && command.args.includes("--perl-regexp")
                ? {
                    ...child,
                    stdout: Stream.empty,
                    stderr: Stream.encodeText(
                      Stream.make(
                        "fatal: cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE\n",
                      ),
                    ),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
                  }
                : child,
            ),
          ),
        );
        const { local } = yield* makeCheckoutInvestigation({
          sdk,
          scratch: root,
          request: { checkout, outputSchema: {}, enforceOutputSchema: false },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, withoutPcre));
        const count = (pattern: string) =>
          Effect.promise(() =>
            Array.fromAsync(local.fs.grep({ pattern })).then(
              (matches) => matches.length,
              () => "refused",
            ),
          );

        expect(
          yield* Effect.forEach(
            ["const a", String.raw`\bconst\s+\w\s*=\s*[\d];?$`, "(?=a)a"],
            count,
          ),
        ).toEqual([1, 1, "refused"]);
      }).pipe(Effect.scoped, Effect.provide(layerInvestigation)),
    );

    it.live("asks for plain JSON when the model cannot enforce the output schema", () =>
      Effect.gen(function* () {
        const { generate } = yield* makeCheckout;
        cursorSdkMock.prompt.mockResolvedValue(finished);
        yield* generate("composer-2.5");
        cursorSdkMock.prompt.mockResolvedValueOnce({
          id: "run-refused",
          status: "error",
          error: {
            code: "invalid_argument",
            message:
              "outputSchema is not supported for model grok-x. Use a Claude, GPT or Grok model.",
          },
        });
        expect(yield* generate("grok-4.7")).toEqual(guide);

        const sends = cursorSdkMock.send.mock.calls.map(([prompt, options]) => ({
          enforced: options?.outputSchema !== undefined,
          described: prompt.includes('"additionalProperties":false'),
        }));
        expect(sends).toEqual([
          { enforced: false, described: true },
          { enforced: true, described: false },
          { enforced: false, described: true },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerInvestigation)),
    );
  });
});
