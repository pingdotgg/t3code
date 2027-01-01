import type { RunResult } from "@cursor/sdk";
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
import * as Schema from "effect/Schema";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, vi } from "vite-plus/test";

import { makeCursorTextGeneration, runCursorTextGenerationInProcess } from "./textGeneration.ts";
import * as CursorSdk from "./CursorSdk.ts";

const cursorSdkMock = vi.hoisted(() => ({
  create: vi.fn<(options: unknown) => Promise<unknown>>(),
  send: vi.fn<(prompt: string) => Promise<unknown>>(),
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
  Layer.provideMerge(Layer.merge(layerFs, Path.layer)),
);

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const cursorSettings = decodeCursorSettings({ enabled: true });

beforeEach(() => {
  hasCustomPolicy = false;
  customPolicyPaths = undefined;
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
    },
    {
      status: "error",
      error: { message: "Raw Cursor backend text", code: "internal" },
      detail: "Cursor SDK request finished with an error.",
    },
    { status: "cancelled", error: undefined, detail: "Cursor SDK request was cancelled." },
    { status: "finished", error: undefined, detail: "Cursor SDK returned empty output." },
  ] as const)(
    "does not retry an unsuccessful or empty $status Cursor SDK run ($error.code)",
    ({ status, error, detail }) =>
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
});
