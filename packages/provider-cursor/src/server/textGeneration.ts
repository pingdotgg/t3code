import * as FileSystem from "effect/FileSystem";

import type {
  AgentOptions,
  RunResult,
  SDKImage,
  SDKModel,
  SDKUserMessage,
  SendOptions,
} from "@cursor/sdk";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { CursorSettings } from "../settings.ts";

import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  checkoutInvestigationRequest,
  makeCheckoutInvestigation,
} from "./checkoutInvestigation.ts";
import { cursorSdkModelSelection } from "./sdkModel.ts";
import type { CursorAuth } from "./auth.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { cursorLimitKind } from "./limitFailure.ts";
import * as CursorSdk from "./CursorSdk.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { workerHomeDirectory } from "./workerEnvironment.ts";

const CURSOR_TIMEOUT_MS = 180_000;
// Each image adds latency, and a new worktree's agent waits at most 20 seconds for its branch name.
const MAX_IMAGES = 4;

const isTextGenerationError = Schema.is(TextGenerationError);

const TEXT_GENERATION_STAGE_DETAIL: Readonly<Record<string, string>> = {
  "textGenerate.load": "Cursor SDK could not be loaded.",
  "textGenerate.checkout": "Grok Build could not open the checkout to read it.",
  "textGenerate.store": "Cursor SDK agent store could not be opened.",
  "textGenerate.create": "Cursor SDK agent could not be created.",
  "textGenerate.dispose": "Cursor SDK agent could not be disposed.",
  "textGenerate.send": "Cursor SDK request could not be sent.",
  "textGenerate.cancel": "Cursor SDK run could not be cancelled.",
  "textGenerate.wait": "Cursor SDK run failed.",
};

function workerTextGenerationDetail(error: CursorAgentSdk.CursorAgentSdkRunnerError): string {
  return TEXT_GENERATION_STAGE_DETAIL[error.method] ?? "Cursor SDK text generation failed.";
}

function cursorSdkResultDetail(
  result: RunResult,
  limit: ReturnType<typeof cursorLimitKind>,
): string {
  switch (result.status) {
    case "cancelled":
      return "Cursor SDK request was cancelled.";
    case "error":
      switch (limit) {
        case "usage":
          return "Grok Build usage limit reached. Try again later or choose another text-generation provider.";
        case "rate":
          return "Grok Build is rate-limiting requests or temporarily out of capacity. Try again shortly or choose another text-generation provider.";
        case undefined:
          return "Cursor SDK request finished with an error.";
      }
    case "finished":
      return "Cursor SDK returned empty output.";
  }
}

const runCursorTextGenerationWithStore = <E>(input: {
  readonly Agent: ReturnType<CursorSdk.CursorSdk["Service"]["load"]>["Agent"];
  readonly emptyFs: ReturnType<CursorSdk.CursorSdk["Service"]["load"]>["emptyFs"];
  readonly store: NonNullable<NonNullable<AgentOptions["local"]>["store"]>;
  readonly prompt: string;
  readonly images?: CursorAgentSdk.CursorAgentSdkTextGenerateInput["images"];
  readonly apiKey: string;
  readonly model: NonNullable<AgentOptions["model"]>;
  readonly cwd: string;
  readonly investigation?: Effect.Success<ReturnType<typeof makeCheckoutInvestigation>> | undefined;
  readonly mapError: (step: "create" | "dispose" | "send" | "cancel" | "wait", cause: unknown) => E;
  readonly logDisposeErrors?: boolean;
}): Effect.Effect<RunResult, E> => {
  const images = input.images ?? [];
  const message = images.length === 0 ? input.prompt : { text: input.prompt, images };
  const agentOptions = {
    apiKey: input.apiKey,
    mode: "agent",
    tools: input.investigation?.tools ?? [],
    model: input.model,
    local: {
      cwd: input.cwd,
      store: input.store,
      autoReview: false,
      sandboxOptions: { enabled: true },
      settingSources: [],
      enableAgentRetries: true,
      // The SDK saves a copy of each image in its project folder. A virtual file system keeps
      // those copies in memory for this run only, not under ~/.cursor/projects.
      ...(images.length === 0 ? {} : { fs: input.emptyFs() }),
      ...input.investigation?.local,
    },
  } satisfies AgentOptions;

  const createCursorAgent = (sandboxEnabled: boolean) =>
    Effect.tryPromise({
      try: (signal) =>
        input.Agent.create(
          sandboxEnabled
            ? agentOptions
            : {
                ...agentOptions,
                local: {
                  ...agentOptions.local,
                  sandboxOptions: { enabled: false },
                },
              },
        ).then((agent) => {
          if (signal.aborted) agent.close();
          return agent;
        }),
      catch: (cause) => input.mapError("create", cause),
    });

  const runPrompt = Effect.fn("CursorTextGeneration.runPrompt")(function* (
    sandboxEnabled: boolean,
  ) {
    const agent = yield* Effect.acquireRelease(
      createCursorAgent(sandboxEnabled),
      (agent) =>
        Effect.tryPromise({
          try: () => agent[Symbol.asyncDispose](),
          catch: (cause) => input.mapError("dispose", cause),
        }).pipe(
          Effect.timeout("5 seconds"),
          Effect.ignore(input.logDisposeErrors ? { log: true } : undefined),
        ),
      { interruptible: true },
    );
    // Untraced: runPrompt's span covers each send.
    const send = Effect.fnUntraced(function* (
      message: string | SDKUserMessage,
      outputSchema?: SendOptions["outputSchema"],
    ) {
      const run = yield* Effect.tryPromise({
        try: (signal) =>
          agent.send(message, outputSchema === undefined ? { signal } : { signal, outputSchema }),
        catch: (cause) => input.mapError("send", cause),
      });
      yield* Effect.addFinalizer(() =>
        run.status === "running"
          ? Effect.tryPromise({
              try: () => run.cancel(),
              catch: (cause) => input.mapError("cancel", cause),
            }).pipe(
              Effect.timeout("5 seconds"),
              Effect.ignore(input.logDisposeErrors ? { log: true } : undefined),
            )
          : Effect.void,
      );
      return yield* Effect.tryPromise({
        try: () => run.wait(),
        catch: (cause) => input.mapError("wait", cause),
      });
    });
    return yield* input.investigation === undefined
      ? send(message)
      : input.investigation.converse(input.prompt, send);
  }, Effect.scoped);

  // The SDK may reject sandboxing in create or lazily in send. Empty cwd and setting
  // sources isolate the unsandboxed retry from user projects.
  return runPrompt(true).pipe(
    Effect.catchIf(CursorAgentSdk.cursorSandboxUnsupported, () => runPrompt(false)),
  );
};

export const runCursorTextGenerationInProcess = Effect.fn("CursorTextGeneration.runInProcess")(
  function* (input: CursorAgentSdk.CursorAgentSdkTextGenerateInput) {
    const sdk = yield* CursorSdk.CursorSdk;
    const loaded = yield* Effect.try({
      try: sdk.load,
      catch: (cause) =>
        new CursorAgentSdk.CursorAgentSdkRunnerError({ method: "textGenerate.load", cause }),
    });
    const { Agent, emptyFs } = loaded;
    const store = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          sdk.loadSqlite().SqliteLocalAgentStore.open({
            workspaceRef: input.cwd,
            stateRoot: input.stateRoot,
          }),
        catch: (cause) =>
          new CursorAgentSdk.CursorAgentSdkRunnerError({ method: "textGenerate.store", cause }),
      }),
      (opened) =>
        Effect.tryPromise({
          try: () => opened.dispose(),
          catch: () => undefined,
        }).pipe(Effect.ignore),
    );
    const investigation =
      input.investigation === undefined
        ? undefined
        : yield* makeCheckoutInvestigation({
            sdk: loaded,
            request: input.investigation,
            scratch: input.cwd,
          });
    return yield* runCursorTextGenerationWithStore({
      Agent,
      emptyFs,
      investigation,
      store: Object.assign(store, { persistRunEvents: false }),
      prompt: input.prompt,
      images: input.images,
      apiKey: input.apiKey,
      model: input.model,
      cwd: input.cwd,
      mapError: (step, cause) =>
        new CursorAgentSdk.CursorAgentSdkRunnerError({ method: `textGenerate.${step}`, cause }),
    });
  },
  Effect.scoped,
);

export const makeCursorTextGeneration = Effect.fn("makeCursorTextGeneration")(function* (
  cursorSettings: CursorSettings,
  environment?: NodeJS.ProcessEnv,
  resolveApiKey?: Effect.Effect<string, ProviderSetupError>,
  withAccess?: CursorAuth["withAccess"],
  getModels?: () => ReadonlyArray<ServerProviderModel>,
  getSdkModels?: () => ReadonlyArray<SDKModel>,
  sdkRunner?: CursorAgentSdk.CursorAgentSdkRunner["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const sdk = yield* CursorSdk.CursorSdk;
  const { resolveAttachmentPath } = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolvedEnvironment = environment ?? process.env;

  const resolveCursorApiKey = Effect.fn("CursorTextGeneration.resolveCursorApiKey")(function* (
    operation: TextGenerationOperations.Operation,
  ) {
    if (!cursorSettings.enabled) {
      return yield* new TextGenerationError({
        operation,
        detail: "Grok Build is disabled in T3 Code settings.",
      });
    }

    const apiKey = resolveApiKey
      ? yield* resolveApiKey
      : resolvedEnvironment.CURSOR_API_KEY?.trim();
    if (!apiKey) {
      return yield* new TextGenerationError({
        operation,
        detail: "Sign in with Grok Build or add CURSOR_API_KEY in provider settings.",
      });
    }

    return apiKey;
  });

  // A missing image is left out, so the request still gets an answer from its text.
  const readImages = Effect.fn("CursorTextGeneration.readImages")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    const images: Array<SDKImage> = [];
    for (const attachment of attachments ?? []) {
      if (images.length === MAX_IMAGES) break;
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = resolveAttachmentPath(attachment);
      if (path === null) continue;
      const bytes = yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => null));
      if (bytes === null) continue;
      images.push({
        data: Buffer.from(bytes).toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
      });
    }
    return images;
  });

  const runCursorJson: TextGenerationOperations.Runner = Effect.fn(
    "CursorTextGeneration.runCursorJson",
  )(
    function* (input) {
      const { operation, prompt, modelSelection } = input;

      const apiKey = yield* resolveCursorApiKey(operation);
      const sdkFailure = (detail: string) => (cause: unknown) =>
        new TextGenerationError({
          operation,
          detail,
          cause,
          usageLimit: cursorLimitKind(cause) === "usage",
        });
      const runInWorker = sdkRunner?.textGenerate;
      const sandboxHome =
        runInWorker !== undefined
          ? yield* workerHomeDirectory(environment)
          : yield* HostProcess.HomeDirectory;
      // sandbox.json expands writable paths independently of settingSources; the public API cannot override it.
      if (yield* fs.exists(`${sandboxHome}/.cursor/sandbox.json`)) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "Grok Build text generation cannot enforce workspace isolation with a custom ~/.cursor/sandbox.json. Use another text-generation provider.",
        });
      }
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cursor-text-" });
      // Only store disposal releases SDK SQLite handles; keep state outside the empty workspace.
      const stateRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cursor-text-state-" });
      const resolvedModel = cursorSdkModelSelection(
        modelSelection,
        getModels?.() ?? [],
        getSdkModels?.() ?? [],
      );
      const images = yield* readImages(input.attachments);
      const investigation =
        input.investigate === undefined
          ? undefined
          : checkoutInvestigationRequest({
              checkout: input.cwd,
              outputSchema: input.outputSchema,
              modelId: resolvedModel.id,
              sdkModels: getSdkModels?.() ?? [],
            });
      // Investigations share the worker's runner, so each attempt sets up inside the timeout.
      const runTextGeneration =
        runInWorker ??
        (investigation === undefined
          ? undefined
          : (request: CursorAgentSdk.CursorAgentSdkTextGenerateInput) =>
              runCursorTextGenerationInProcess(request).pipe(
                Effect.provideService(CursorSdk.CursorSdk, sdk),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              ));
      let executePrompt: Effect.Effect<RunResult, TextGenerationError>;
      if (runTextGeneration !== undefined) {
        executePrompt = runTextGeneration({
          prompt,
          images,
          apiKey,
          model: resolvedModel,
          cwd,
          stateRoot,
          ...(investigation === undefined ? {} : { investigation }),
        }).pipe(Effect.mapError((error) => sdkFailure(workerTextGenerationDetail(error))(error)));
      } else {
        const { Agent, emptyFs } = yield* Effect.try({
          try: sdk.load,
          catch: sdkFailure("Cursor SDK could not be loaded."),
        });
        const store = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              sdk.loadSqlite().SqliteLocalAgentStore.open({ workspaceRef: cwd, stateRoot }),
            catch: sdkFailure("Cursor SDK agent store could not be opened."),
          }),
          (store) =>
            Effect.tryPromise({
              try: () => store.dispose(),
              catch: sdkFailure("Cursor SDK agent store could not be disposed."),
            }).pipe(Effect.ignore({ log: true })),
        );
        const textGenerationErrorDetail = {
          create: "Cursor SDK agent could not be created.",
          dispose: "Cursor SDK agent could not be disposed.",
          send: "Cursor SDK request could not be sent.",
          cancel: "Cursor SDK run could not be cancelled.",
          wait: "Cursor SDK run failed.",
        } as const;
        executePrompt = runCursorTextGenerationWithStore({
          Agent,
          emptyFs,
          store: Object.assign(store, { persistRunEvents: false }),
          prompt,
          images,
          apiKey,
          model: resolvedModel,
          cwd,
          mapError: (step, cause) => sdkFailure(textGenerationErrorDetail[step])(cause),
          logDisposeErrors: true,
        });
      }
      const request = Effect.gen(function* () {
        const promptResult = yield* executePrompt;
        const rawResult = promptResult.result?.trim() ?? "";
        if (promptResult.status !== "finished" || !rawResult) {
          const limit =
            promptResult.status === "error" ? cursorLimitKind(promptResult.error) : undefined;
          return yield* new TextGenerationError({
            operation,
            detail: cursorSdkResultDetail(promptResult, limit),
            usageLimit: limit === "usage",
            ...(promptResult.error ? { cause: promptResult.error } : {}),
          });
        }

        return yield* TextGenerationOperations.decodeJsonReply(input, "Cursor SDK", rawResult);
      }).pipe(
        Effect.retry({
          times: 1,
          while: (cause) => isTextGenerationError(cause) && Schema.isSchemaError(cause.cause),
        }),
      );
      return yield* request.pipe(
        Effect.timeoutOrElse({
          duration: input.investigate?.timeoutMs ?? CURSOR_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "Cursor SDK request timed out.",
              }),
            ),
        }),
      );
    },
    (effect, input) => {
      const { operation } = input;
      return effect.pipe(
        Effect.scoped,
        (effect) => (withAccess ? withAccess(effect) : effect),
        Effect.scoped,
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Cursor SDK text generation failed.",
                cause,
              }),
        ),
      );
    },
  );

  return TextGenerationOperations.fromRunner("CursorTextGeneration", runCursorJson);
});
