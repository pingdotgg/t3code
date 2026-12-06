import { describe, expect, it } from "@effect/vitest";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { t3OrchestrationPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { VibeAppServerRequestError } from "@t3tools/vibe-app-server/errors";

import { VibeSettings } from "../settings.ts";
import {
  applyVibeHistoryPatch,
  serveVibeFileTool,
  stripT3PromptInstructions,
  vibeMcpServers,
  buildVibeEnvironment,
  vibeAgentForRuntimeMode,
  vibeModelPickError,
  VIBE_PROVIDER,
} from "./appServerSupport.ts";

const decodeSettings = Schema.decodeSync(VibeSettings);

describe("buildVibeEnvironment", () => {
  it("injects VIBE_PROVIDERS/VIBE_MODELS for a local OpenAI-compatible endpoint", () => {
    const env = buildVibeEnvironment(
      decodeSettings({
        localModelEnabled: true,
        localModelBaseUrl: "http://localhost:8000/v1",
        localModelId: "devstral",
      }),
      { HOME: "/home/u" },
    );
    const providers = JSON.parse(env?.VIBE_PROVIDERS ?? "[]") as Array<Record<string, unknown>>;
    const models = JSON.parse(env?.VIBE_MODELS ?? "[]") as Array<Record<string, unknown>>;
    expect(providers[0]?.api_base).toBe("http://localhost:8000/v1");
    expect(providers[0]?.api_style).toBe("openai");
    expect(models[0]?.name).toBe("devstral");
    expect(models[0]?.provider).toBe("local");
    expect(env?.HOME).toBe("/home/u");
  });
});

describe("vibeAgentForRuntimeMode", () => {
  it("maps T3 runtime modes onto Vibe agents", () => {
    expect(vibeAgentForRuntimeMode("approval-required")).toEqual({
      agent: "ask",
      autoApprove: false,
    });
    expect(vibeAgentForRuntimeMode("auto-accept-edits")).toEqual({
      agent: "accept-edits",
      autoApprove: false,
    });
    expect(vibeAgentForRuntimeMode("auto")).toEqual({ agent: "ask", autoApprove: false });
    expect(vibeAgentForRuntimeMode("full-access")).toEqual({
      agent: "accept-edits",
      autoApprove: true,
    });
    expect(vibeAgentForRuntimeMode("approval-required", "plan")).toEqual({
      agent: "ask",
      autoApprove: false,
      enabledTools: ["grep", "read_file"],
    });
  });
});

describe("vibeModelPickError", () => {
  it("shows the user that Vibe rejected the selected model, and hides other write failures", () => {
    const failureMessage = (detail: string, code: string) =>
      makeProviderFailure({
        cause: Cause.fail(
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: VIBE_PROVIDER,
            threadId: ThreadId.make("thread:vibe-model"),
            providerThreadId: ProviderThreadId.make("provider-thread:vibe-model"),
            runId: RunId.make("run:vibe-model"),
            cause: vibeModelPickError(
              "mistral-large-4-0-3",
              new VibeAppServerRequestError({
                method: "config/model/write",
                code,
                detail: "Vibe rejected the request.",
                cause: { code, message: detail },
              }),
            ),
          }),
        ),
      }).message;

    expect(
      failureMessage(
        "Unknown model: mistral-large-4-0-3. Available: devstral-small, mistral-medium-3.5",
        "invalid_params",
      ),
    ).toBe(
      'Vibe can\'t run the model "mistral-large-4-0-3" on your Mistral account right now. Choose another Vibe model, then retry.',
    );
    expect(
      failureMessage(
        "This configuration runs mistral-large-4-0, so mistral-large-4-0-3 cannot be picked for one session",
        "invalid_params",
      ),
    ).toContain('Vibe can\'t run the model "mistral-large-4-0-3"');
    const rawConflict = "The session's workspace could not be prepared";
    const conflictMessage = failureMessage(rawConflict, "conflict");
    expect(conflictMessage).not.toContain(rawConflict);
    expect(conflictMessage).not.toContain("mistral-large-4-0-3");
  });
});

describe("applyVibeHistoryPatch", () => {
  it("copies a patch field as own data without changing the entry prototype", () => {
    const entry = applyVibeHistoryPatch({}, [{ op: "add", path: "/__proto__", value: "metadata" }]);
    expect(Object.getPrototypeOf(entry)).toBe(Object.prototype);
    expect(Object.hasOwn(entry, "__proto__")).toBe(true);
    expect(entry["__proto__"]).toBe("metadata");
  });

  it("leaves the stored entry untouched while sharing what the patch did not reach", () => {
    const untouched = { type: "text", text: "kept" };
    const stored = {
      content: [untouched, { type: "text", text: "a" }],
      state: { outputText: "x" },
    };
    const entry = applyVibeHistoryPatch(stored, [
      { op: "append", path: "/content/1/text", value: "b" },
      { op: "append", path: "/state/outputText", value: "y" },
      { op: "append", path: "/state/outputText", value: "z" },
    ]);
    expect(stored).toEqual({
      content: [untouched, { type: "text", text: "a" }],
      state: { outputText: "x" },
    });
    expect(entry).toEqual({
      content: [untouched, { type: "text", text: "ab" }],
      state: { outputText: "xyz" },
    });
    expect((entry["content"] as unknown[])[0]).toBe(untouched);
  });

  it("inserts into arrays for `add`, including the `-` end marker", () => {
    const entry = applyVibeHistoryPatch({ content: [{ type: "text", text: "a" }] }, [
      { op: "add", path: "/content/-", value: { type: "text", text: "c" } },
      { op: "add", path: "/content/1", value: { type: "text", text: "b" } },
    ]);
    expect(entry["content"]).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "b" },
      { type: "text", text: "c" },
    ]);
  });
});

describe("serveVibeFileTool", () => {
  it.effect("writes regular files in the checkout and refuses other targets", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const write = (path: string) =>
        serveVibeFileTool("clientTool/writeTextFile", { path, content: "new" }, root, false);
      yield* fs.writeFileString(`${root}/note.txt`, "old");
      yield* write("note.txt");
      yield* write("created.txt");
      expect(yield* fs.readFileString(`${root}/note.txt`)).toBe("new");
      expect(yield* fs.readFileString(`${root}/created.txt`)).toBe("new");
      expect(yield* Effect.flip(write("."))).toMatchObject({
        code: "invalid_params",
        detail: "path must identify a regular file",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("vibeMcpServers", () => {
  it("passes the thread's T3 MCP endpoint as an authorized streamable-http server", () => {
    expect(vibeMcpServers(undefined)).toEqual([]);
    expect(
      vibeMcpServers({ endpoint: "http://127.0.0.1:1/mcp", authorizationHeader: "Bearer t" }),
    ).toEqual([
      {
        transport: "streamable-http",
        name: "t3-code",
        url: "http://127.0.0.1:1/mcp",
        headers: { Authorization: "Bearer t" },
      },
    ]);
  });
});

describe("stripT3PromptInstructions", () => {
  it("recovers the user's text from T3's prompt envelope and leaves plain text alone", () => {
    const prompt = t3OrchestrationPrompt({
      prompt: "fix the bug\n\nplease",
      hasT3Mcp: true,
      hasDeviceTools: true,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
    });
    expect(stripT3PromptInstructions(prompt)).toBe("fix the bug\n\nplease");
    expect(stripT3PromptInstructions("plain")).toBe("plain");
  });
});
