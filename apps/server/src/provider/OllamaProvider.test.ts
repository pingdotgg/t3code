import { it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OllamaSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  buildOllamaClaudeEnvironment,
  checkOllamaProviderStatus,
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_LOCAL_DEFAULT_BASE_URL,
  resolveOllamaEndpoint,
  toLocalOllamaCloudSlug,
} from "./OllamaProvider.ts";

const decodeOllamaSettings = Schema.decodeSync(OllamaSettings);

const mockSpawner = (stdout: string, exitCode = 0) =>
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
    spawn: () =>
      Effect.succeed({
        pid: 12345 as never,
        stdin: {} as never,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(stdout)),
        exitCode: Effect.succeed(exitCode as never),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.void,
      } as never),
  } as never);

const mockHttpClient = (
  handler: (request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => { readonly status: number; readonly body: unknown } | Error,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const result = handler({
        method: request.method,
        url: request.url,
        headers: request.headers as Record<string, string>,
      });
      if (result instanceof Error) {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: result,
            }),
          }),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(result.body), {
            status: result.status,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  );

describe("toLocalOllamaCloudSlug", () => {
  it("appends :cloud for tagless slugs and -cloud for tagged slugs", () => {
    expect(toLocalOllamaCloudSlug("muse-spark-open")).toBe("muse-spark-open:cloud");
    expect(toLocalOllamaCloudSlug("gemma4:31b")).toBe("gemma4:31b-cloud");
    expect(toLocalOllamaCloudSlug("glm-5.4:cloud")).toBe("glm-5.4:cloud");
    expect(toLocalOllamaCloudSlug("gemma4:31b-cloud")).toBe("gemma4:31b-cloud");
  });
});

describe("resolveOllamaEndpoint", () => {
  it("uses ollama.com in cloud mode regardless of baseUrl", () => {
    expect(resolveOllamaEndpoint({ mode: "cloud", baseUrl: "http://127.0.0.1:9999" })).toEqual({
      ok: true,
      endpoint: {
        baseUrl: OLLAMA_CLOUD_BASE_URL,
        origin: OLLAMA_CLOUD_BASE_URL,
        tagsUrl: "https://ollama.com/api/tags",
        meUrl: "https://ollama.com/api/me",
      },
    });
  });

  it("defaults to localhost:11434 in local mode and normalizes /v1 or /api suffixes", () => {
    expect(resolveOllamaEndpoint({ mode: "local", baseUrl: "" })).toEqual({
      ok: true,
      endpoint: {
        baseUrl: OLLAMA_LOCAL_DEFAULT_BASE_URL,
        origin: OLLAMA_LOCAL_DEFAULT_BASE_URL,
        tagsUrl: "http://localhost:11434/api/tags",
        meUrl: "http://localhost:11434/api/me",
      },
    });
    expect(resolveOllamaEndpoint({ mode: "local", baseUrl: "http://10.0.0.5:11434/v1/" })).toEqual({
      ok: true,
      endpoint: {
        baseUrl: "http://10.0.0.5:11434",
        origin: "http://10.0.0.5:11434",
        tagsUrl: "http://10.0.0.5:11434/api/tags",
        meUrl: "http://10.0.0.5:11434/api/me",
      },
    });
  });

  it("rejects invalid schemes and embedded credentials", () => {
    expect(resolveOllamaEndpoint({ mode: "local", baseUrl: "file:///etc/passwd" }).ok).toBe(false);
    expect(
      resolveOllamaEndpoint({ mode: "local", baseUrl: "http://user:pass@localhost:11434" }).ok,
    ).toBe(false);
  });
});

describe("buildOllamaClaudeEnvironment", () => {
  it.effect("strips host Anthropic and Claude state and isolates CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const env = yield* buildOllamaClaudeEnvironment({
        configDir: "/tmp/cue-state/provider/ollama/ollama-cloud",
        endpointBaseUrl: OLLAMA_CLOUD_BASE_URL,
        mode: "cloud",
        apiKey: "ollama-cloud-secret",
        instanceEnvironment: undefined,
        hostEnvironment: {
          PATH: "/usr/bin",
          HOME: "/Users/example",
          ANTHROPIC_API_KEY: "sk-ant-host-secret",
          ANTHROPIC_AUTH_TOKEN: "host-auth-token",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
          CLAUDE_CONFIG_DIR: "/Users/example/.claude",
          CLAUDE_CODE_OAUTH_TOKEN: "host-oauth",
          CLAUDECODE: "1",
          ELECTRON_RUN_AS_NODE: "1",
        },
      });

      expect(env.PATH).toBe("/usr/bin");
      expect(env.CLAUDE_CONFIG_DIR).toBe("/tmp/cue-state/provider/ollama/ollama-cloud");
      expect(env.ANTHROPIC_BASE_URL).toBe("https://ollama.com");
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ollama-cloud-secret");
      expect(env.ANTHROPIC_API_KEY).toBe("");
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
      expect(env.DISABLE_TELEMETRY).toBe("1");
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.CLAUDECODE).toBeUndefined();
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    }),
  );

  it.effect(
    "uses placeholder 'ollama' auth token in local mode and never sends a saved cloud API key",
    () =>
      Effect.gen(function* () {
        const env = yield* buildOllamaClaudeEnvironment({
          configDir: "/tmp/cue-state/provider/ollama/ollama",
          endpointBaseUrl: OLLAMA_LOCAL_DEFAULT_BASE_URL,
          mode: "local",
          apiKey: "leftover-cloud-api-key",
          instanceEnvironment: undefined,
          hostEnvironment: { PATH: "/usr/bin" },
        });

        expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost:11434");
        expect(env.ANTHROPIC_AUTH_TOKEN).toBe("ollama");
        expect(env.ANTHROPIC_API_KEY).toBe("");
      }),
  );
});

describe("checkOllamaProviderStatus", () => {
  it.effect(
    "defaults to local Ollama app, uses its signed-in account, and merges cloud models without an API key",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<{
          readonly method: string;
          readonly url: string;
          readonly auth: string | undefined;
        }> = [];
        const result = yield* checkOllamaProviderStatus(
          decodeOllamaSettings({
            enabled: true,
            apiKey: "leftover-cloud-key-must-not-be-sent",
            baseUrl: "http://127.0.0.1:11434",
          }),
          { PATH: "/usr/bin" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              mockSpawner("2.1.100 (Claude Code)\n"),
              mockHttpClient((request) => {
                seenRequests.push({
                  method: request.method,
                  url: request.url,
                  auth: request.headers.authorization,
                });
                if (request.url === "http://127.0.0.1:11434/api/tags") {
                  return {
                    status: 200,
                    body: {
                      models: [
                        { name: "qwen3-coder:latest" },
                        {
                          name: "deepseek-v4.1-flash:cloud",
                          model: "deepseek-v4.1-flash:cloud",
                          remote_model: "deepseek-v4.1-flash:1017",
                        },
                      ],
                    },
                  };
                }
                if (request.url === "http://127.0.0.1:11434/api/me") {
                  return {
                    status: 200,
                    body: {
                      id: "user-1",
                      email: "luke@example.com",
                      name: "luke",
                      plan: "max",
                    },
                  };
                }
                if (request.url === "https://ollama.com/api/tags") {
                  return {
                    status: 200,
                    body: {
                      models: [
                        { name: "deepseek-v4.1-flash" },
                        { name: "deepseek-v4.1-flash:1017" },
                        { name: "gemma4:31b" },
                        { name: "muse-spark-open" },
                      ],
                    },
                  };
                }
                return new Error(`Unexpected request: ${request.method} ${request.url}`);
              }),
            ),
          ),
        );

        expect(seenRequests).toEqual([
          { method: "GET", url: "http://127.0.0.1:11434/api/tags", auth: undefined },
          { method: "POST", url: "http://127.0.0.1:11434/api/me", auth: undefined },
          { method: "GET", url: "https://ollama.com/api/tags", auth: undefined },
        ]);
        expect(result.status).toBe("ready");
        expect(result.auth).toMatchObject({
          status: "authenticated",
          type: "customEndpoint",
          label: "Ollama app",
          email: "luke@example.com",
          endpoint: "http://127.0.0.1:11434",
        });
        expect(result.models.map((model) => model.slug)).toEqual([
          "deepseek-v4.1-flash:cloud",
          "gemma4:31b-cloud",
          "muse-spark-open:cloud",
          "qwen3-coder:latest",
        ]);
      }),
  );

  it.effect(
    "stays ready with local models when local Ollama is signed out and skips cloud catalog",
    () =>
      Effect.gen(function* () {
        const seenUrls: Array<string> = [];
        const result = yield* checkOllamaProviderStatus(
          decodeOllamaSettings({ enabled: true, mode: "local", baseUrl: "http://127.0.0.1:11434" }),
          { PATH: "/usr/bin" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              mockSpawner("2.1.100 (Claude Code)\n"),
              mockHttpClient((request) => {
                seenUrls.push(request.url);
                if (request.url === "http://127.0.0.1:11434/api/tags") {
                  return { status: 200, body: { models: [{ name: "qwen3-coder:latest" }] } };
                }
                if (request.url === "http://127.0.0.1:11434/api/me") {
                  return { status: 401, body: { error: "unauthorized" } };
                }
                return new Error(`Unexpected URL ${request.url}`);
              }),
            ),
          ),
        );

        expect(seenUrls).toEqual([
          "http://127.0.0.1:11434/api/tags",
          "http://127.0.0.1:11434/api/me",
        ]);
        expect(result.status).toBe("ready");
        expect(result.auth).toMatchObject({
          status: "authenticated",
          label: "Local Ollama",
          endpoint: "http://127.0.0.1:11434",
        });
        expect(result.auth.email).toBeUndefined();
        expect(result.models.map((model) => model.slug)).toEqual(["qwen3-coder:latest"]);
      }),
  );

  it.effect(
    "stays ready with local models when signed-in Ollama app cannot reach ollama.com catalog offline",
    () =>
      Effect.gen(function* () {
        const result = yield* checkOllamaProviderStatus(
          decodeOllamaSettings({ enabled: true, mode: "local" }),
          { PATH: "/usr/bin" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              mockSpawner("2.1.100 (Claude Code)\n"),
              mockHttpClient((request) => {
                if (request.url === "http://localhost:11434/api/tags") {
                  return { status: 200, body: { models: [{ name: "laya:latest" }] } };
                }
                if (request.url === "http://localhost:11434/api/me") {
                  return { status: 200, body: { id: "u1", email: "luke@example.com" } };
                }
                return new Error("offline");
              }),
            ),
          ),
        );

        expect(result.status).toBe("ready");
        expect(result.models.map((model) => model.slug)).toEqual(["laya:latest"]);
      }),
  );

  it.effect(
    "reports unauthenticated without making an HTTP request when Ollama Cloud has no API key",
    () =>
      Effect.gen(function* () {
        let called = false;
        const result = yield* checkOllamaProviderStatus(
          decodeOllamaSettings({ enabled: true, mode: "cloud", apiKey: "" }),
          { PATH: "/usr/bin" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              mockSpawner("2.1.100 (Claude Code)\n"),
              mockHttpClient(() => {
                called = true;
                return { status: 200, body: { models: [] } };
              }),
            ),
          ),
        );

        expect(called).toBe(false);
        expect(result.status).toBe("error");
        expect(result.auth.status).toBe("unauthenticated");
        expect(result.models).toEqual([]);
      }),
  );

  it.effect("rejects an Ollama Cloud API key with spaces without making an HTTP request", () =>
    Effect.gen(function* () {
      let called = false;
      const result = yield* checkOllamaProviderStatus(
        decodeOllamaSettings({ enabled: true, mode: "cloud", apiKey: "not a valid api key" }),
        { PATH: "/usr/bin" },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            mockSpawner("2.1.100 (Claude Code)\n"),
            mockHttpClient(() => {
              called = true;
              return { status: 200, body: { models: [] } };
            }),
          ),
        ),
      );

      expect(called).toBe(false);
      expect(result.status).toBe("error");
      expect(result.auth.status).toBe("unauthenticated");
      expect(result.message).toContain("spaces or line breaks");
    }),
  );

  it.effect(
    "verifies Ollama Cloud API key via POST /api/me and discovers models via /api/tags",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<{
          readonly method: string;
          readonly url: string;
          readonly auth: string | undefined;
        }> = [];
        const result = yield* checkOllamaProviderStatus(
          decodeOllamaSettings({
            enabled: true,
            mode: "cloud",
            apiKey: "test-ollama-key",
            customModels: ["custom-coder:cloud"],
          }),
          { PATH: "/usr/bin" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              mockSpawner("2.1.100 (Claude Code)\n"),
              mockHttpClient((request) => {
                seenRequests.push({
                  method: request.method,
                  url: request.url,
                  auth: request.headers.authorization,
                });
                if (request.url === "https://ollama.com/api/me") {
                  return {
                    status: 200,
                    body: { ID: "user-1", Email: "cloud@example.com", Name: "cloud-user" },
                  };
                }
                return {
                  status: 200,
                  body: {
                    models: [
                      { name: "qwen3-coder:480b-cloud", model: "qwen3-coder:480b-cloud" },
                      { name: "glm-4.7:cloud", model: "glm-4.7:cloud" },
                    ],
                  },
                };
              }),
            ),
          ),
        );

        expect(seenRequests).toEqual([
          { method: "POST", url: "https://ollama.com/api/me", auth: "Bearer test-ollama-key" },
          { method: "GET", url: "https://ollama.com/api/tags", auth: "Bearer test-ollama-key" },
        ]);
        expect(result.status).toBe("ready");
        expect(result.auth).toMatchObject({
          status: "authenticated",
          type: "customEndpoint",
          label: "Ollama Cloud",
          email: "cloud@example.com",
          endpoint: "https://ollama.com",
        });
        expect(result.models.map((model) => model.slug)).toEqual([
          "glm-4.7:cloud",
          "qwen3-coder:480b-cloud",
          "custom-coder:cloud",
        ]);
      }),
  );

  it.effect(
    "reports unauthenticated when POST /api/me rejects the API key with 401 even if /api/tags is public",
    () =>
      Effect.gen(function* () {
        const result = yield* checkOllamaProviderStatus(
          decodeOllamaSettings({ enabled: true, mode: "cloud", apiKey: "bad-key" }),
          { PATH: "/usr/bin" },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              mockSpawner("2.1.100 (Claude Code)\n"),
              mockHttpClient((request) =>
                request.url === "https://ollama.com/api/me"
                  ? { status: 401, body: { error: "invalid credentials" } }
                  : { status: 200, body: { models: [{ name: "glm-5.4" }] } },
              ),
            ),
          ),
        );

        expect(result.status).toBe("error");
        expect(result.auth.status).toBe("unauthenticated");
        expect(result.message).toContain("rejected the API key");
      }),
  );
});

describe("makeClaudeQueryOptions Ollama alias pinning", () => {
  it("maps internal Claude model aliases to the selected Ollama model unless overridden", () => {
    const options = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("ollama"),
        model: "qwen3-coder:480b-cloud",
      },
      modelCatalog: { models: [] },
      nativeThreadId: "session-1",
      resume: false,
      cwd: "/tmp/repo",
      environment: {
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "custom-fast:cloud",
      },
      pinModelAliasesToSelectedModel: true,
    });

    expect(options.model).toBe("qwen3-coder:480b-cloud");
    expect(options.settings).toMatchObject({
      env: {
        ANTHROPIC_DEFAULT_SONNET_MODEL: "qwen3-coder:480b-cloud",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "qwen3-coder:480b-cloud",
        ANTHROPIC_SMALL_FAST_MODEL: "qwen3-coder:480b-cloud",
      },
    });
    expect(
      (options.settings as { readonly env?: Record<string, string> }).env
        ?.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    ).toBeUndefined();
  });

  it("uses the ollama driver kind distinctly from claudeAgent", () => {
    expect(ProviderDriverKind.make("ollama")).not.toBe(ProviderDriverKind.make("claudeAgent"));
  });
});
