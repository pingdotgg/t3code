import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { CopilotClient } from "@microsoft/copilot-sdk";

import { GitHubCopilotSettings } from "../settings.ts";
import {
  generateCopilotText,
  type CopilotSdkClient,
  type CopilotSdkModelCatalog,
} from "./copilotSdkClient.ts";
import { makeGitHubCopilotTextGeneration } from "./textGeneration.ts";

const decodeSettings = Schema.decodeSync(GitHubCopilotSettings);
const settings = decodeSettings({ binaryPath: process.execPath });
const freeTitleSettings = decodeSettings({ binaryPath: process.execPath, freeThreadTitles: true });
const posixSettings = Schema.decodeSync(GitHubCopilotSettings)({
  binaryPath: process.execPath.replaceAll("\\", "/"),
});

it.layer(NodeServices.layer)("GitHub Copilot text generation", (it) => {
  it.effect("reads the model's JSON reply and sends the selected model", () =>
    Effect.gen(function* () {
      let model: string | undefined;
      let utility: ((reply: string) => Promise<boolean>) | undefined;
      const generation = makeGitHubCopilotTextGeneration({
        settings: freeTitleSettings,
        environment: {},
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        makeClient: () =>
          ({
            generateText: async (input: {
              readonly model: string;
              readonly utility?: (reply: string) => Promise<boolean>;
            }) => {
              model = input.model;
              utility = input.utility;
              return 'Here you go: {"title":"Fix the login flow"}';
            },
          }) as unknown as CopilotSdkClient,
      });

      const result = yield* generation.generateThreadTitle({
        cwd: "/repo",
        message: "the login is broken",
        modelSelection: {
          instanceId: ProviderInstanceId.make("githubCopilot"),
          model: "claude-haiku-4.5",
        },
      });

      assert.strictEqual(result.title, "Fix the login flow");
      assert.strictEqual(model, "claude-haiku-4.5");
      assert.isTrue(yield* Effect.promise(() => utility!('{"title":"Fix it"}')));
      assert.isFalse(yield* Effect.promise(() => utility!("Sure, here is a title: Fix it")));
    }),
  );

  it.effect("gives a review guide read access and the investigation time limit", () =>
    Effect.gen(function* () {
      let sent:
        | { readonly investigate?: boolean; readonly utility?: unknown; readonly timeoutMs: number }
        | undefined;
      const generation = makeGitHubCopilotTextGeneration({
        settings: posixSettings,
        environment: {},
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        makeClient: () =>
          ({
            generateText: async (input: NonNullable<typeof sent>) => {
              sent = input;
              return '{"stops":[]}';
            },
          }) as unknown as CopilotSdkClient,
      });

      yield* generation
        .generateReviewGuide({
          cwd: "/repo",
          projectCwd: "/repo",
          number: 1,
          title: "t",
          description: "",
          baseBranch: "main",
          baseCommit: "abc",
          settledReview: "",
          modelSelection: {
            instanceId: ProviderInstanceId.make("githubCopilot"),
            model: "claude-haiku-4.5",
          },
        })
        .pipe(Effect.ignore, Effect.provideService(HostProcess.Platform, "darwin"));

      assert.isTrue(sent?.investigate);
      assert.isUndefined(sent?.utility);
      assert.strictEqual(sent?.timeoutMs, 900_000);
    }),
  );

  it.effect("refuses review guides on Windows, where the read-only rules do not apply", () =>
    Effect.gen(function* () {
      const generation = makeGitHubCopilotTextGeneration({
        settings,
        environment: {},
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        makeClient: () => assert.fail("must not start the CLI"),
      });

      const failure = yield* generation
        .generateReviewGuide({
          cwd: "/repo",
          projectCwd: "/repo",
          number: 1,
          title: "t",
          description: "",
          baseBranch: "main",
          baseCommit: "abc",
          settledReview: "",
          modelSelection: {
            instanceId: ProviderInstanceId.make("githubCopilot"),
            model: "claude-haiku-4.5",
          },
        })
        .pipe(Effect.flip, Effect.provideService(HostProcess.Platform, "win32"));

      assert.include(failure.detail, "cannot investigate");
    }),
  );

  it.effect("force stops a CLI that never answers", () =>
    Effect.gen(function* () {
      let forced = false;
      const started = yield* Deferred.make<void>();
      const generation = makeGitHubCopilotTextGeneration({
        settings,
        environment: {},
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        makeClient: () =>
          ({
            generateText: () => {
              Deferred.doneUnsafe(started, Exit.void);
              return new Promise(() => undefined);
            },
            forceStop: async () => {
              forced = true;
            },
          }) as unknown as CopilotSdkClient,
      });

      const title = yield* generation
        .generateThreadTitle({
          cwd: "/repo",
          message: "the login is broken",
          modelSelection: {
            instanceId: ProviderInstanceId.make("githubCopilot"),
            model: "claude-haiku-4.5",
          },
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("210 seconds");

      const failure = yield* Fiber.join(title);
      assert.include(failure.detail, "did not respond");
      assert.isTrue(forced);
    }),
  );

  it.effect("asks a free model for titles only when the setting is on, for the set time", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sentWith = (extra: { freeThreadTitles?: boolean; freeThreadTitleTimeout?: string }) =>
        Effect.gen(function* () {
          let sent: { readonly utility?: unknown; readonly utilityTimeoutMs?: number } | undefined;
          yield* makeGitHubCopilotTextGeneration({
            settings: decodeSettings({ binaryPath: process.execPath, ...extra }),
            environment: {},
            fileSystem,
            path,
            makeClient: () =>
              ({
                generateText: async (input: typeof sent) => {
                  sent = input;
                  return '{"title":"Fix it"}';
                },
              }) as unknown as CopilotSdkClient,
          }).generateThreadTitle({
            cwd: "/repo",
            message: "the login is broken",
            modelSelection: {
              instanceId: ProviderInstanceId.make("githubCopilot"),
              model: "claude-haiku-4.5",
            },
          });
          return sent;
        });

      const off = yield* sentWith({});
      assert.isUndefined(off?.utility);
      assert.isUndefined(off?.utilityTimeoutMs);
      assert.strictEqual((yield* sentWith({ freeThreadTitles: true }))?.utilityTimeoutMs, 30_000);
      assert.strictEqual(
        (yield* sentWith({ freeThreadTitles: true, freeThreadTitleTimeout: "5" }))
          ?.utilityTimeoutMs,
        5_000,
      );
    }),
  );

  it.effect("keeps the chosen model's full reply time when a title's utility model times out", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<() => void>();
      const utilityAsked = yield* Deferred.make<(cause: Error) => void>();
      const chosenAsked = yield* Deferred.make<(reply: string) => void>();
      const asked: Array<{ readonly model: string | undefined; readonly timeoutMs: number }> = [];
      const client = {
        start: () =>
          new Promise<void>((resolve) => Deferred.doneUnsafe(started, Exit.succeed(resolve))),
        createSession: async (config: Parameters<CopilotClient["createSession"]>[0]) => ({
          sessionId: "title",
          sendAndWait: (_prompt: string, timeoutMs: number) => {
            asked.push({ model: config.model, timeoutMs });
            return new Promise((resolve, reject) =>
              config.model === "free"
                ? Deferred.doneUnsafe(utilityAsked, Exit.succeed(reject))
                : Deferred.doneUnsafe(
                    chosenAsked,
                    Exit.succeed((reply: string) => resolve({ data: { content: reply } })),
                  ),
            );
          },
          disconnect: async () => undefined,
        }),
        deleteSession: async () => undefined,
        stop: async () => [],
      } as unknown as Parameters<typeof generateCopilotText>[0];
      const generation = makeGitHubCopilotTextGeneration({
        settings: freeTitleSettings,
        environment: {},
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        makeClient: () =>
          ({
            generateText: ({ utility, ...input }) =>
              generateCopilotText(
                client,
                input,
                utility === undefined
                  ? undefined
                  : {
                      list: async () =>
                        ({ models: [{ id: "free", utility: true }] }) as CopilotSdkModelCatalog,
                      accept: utility,
                    },
              ),
            forceStop: async () => undefined,
          }) as Pick<CopilotSdkClient, "generateText" | "forceStop"> as CopilotSdkClient,
      });

      const title = yield* generation
        .generateThreadTitle({
          cwd: "/repo",
          message: "the login is broken",
          modelSelection: {
            instanceId: ProviderInstanceId.make("githubCopilot"),
            model: "claude-haiku-4.5",
          },
        })
        .pipe(Effect.result, Effect.forkChild);
      // The CLI takes 10 s to start, inside the 30 s startup allowance.
      const finishStart = yield* Deferred.await(started);
      yield* TestClock.adjust("10 seconds");
      finishStart();
      // The free model hangs until the SDK's 30 s reply timeout.
      const failUtility = yield* Deferred.await(utilityAsked);
      yield* TestClock.adjust("30 seconds");
      failUtility(new Error("Timeout after 30000ms waiting for session.idle"));
      // The chosen model answers after 171 s, inside its own 180 s reply timeout.
      const answer = yield* Deferred.await(chosenAsked);
      yield* TestClock.adjust("171 seconds");
      answer('{"title":"Fix the login flow"}');

      const result = yield* Fiber.join(title);
      assert.deepEqual(asked, [
        { model: "free", timeoutMs: 30_000 },
        { model: "claude-haiku-4.5", timeoutMs: 180_000 },
      ]);
      if (Result.isFailure(result)) assert.fail(result.failure.detail);
      assert.strictEqual(result.success.title, "Fix the login flow");
    }),
  );

  it.effect("force stops the CLI when generation is interrupted", () =>
    Effect.gen(function* () {
      let forced = false;
      const started = yield* Deferred.make<void>();
      const generation = makeGitHubCopilotTextGeneration({
        settings,
        environment: {},
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        makeClient: () =>
          ({
            generateText: () => {
              Deferred.doneUnsafe(started, Exit.void);
              return new Promise(() => undefined);
            },
            forceStop: async () => {
              forced = true;
            },
          }) as unknown as CopilotSdkClient,
      });

      const title = yield* generation
        .generateThreadTitle({
          cwd: "/repo",
          message: "the login is broken",
          modelSelection: {
            instanceId: ProviderInstanceId.make("githubCopilot"),
            model: "claude-haiku-4.5",
          },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(title);

      assert.isTrue(forced);
    }),
  );
});
