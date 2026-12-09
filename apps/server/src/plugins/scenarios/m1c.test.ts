// @effect-diagnostics nodeBuiltinImport:off -- S8 hosts a loopback model endpoint.
import * as NodeHttp from "node:http";
import {
  OrchestrationV2ShellHttpSnapshot,
  pluginConfigEndpointPath,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { openPluginThread } from "../../../../web/src/plugins/openThread.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { withHost } from "../host/host.testkit.ts";
import { validateManifest } from "../host/manifest.ts";

const fixture = { directory: PLUGIN_FIXTURES.m1c, id: "fixture.m1c" };
const route = (suffix: string) => `/api/plugins/${fixture.id}/${suffix}`;
const configEndpoint = pluginConfigEndpointPath(fixture.id);
const turnRequest = { projectId: "fixture-project", title: "Fixture", key: "k1", prompt: "Hi" };
const decodeShellSnapshot = Schema.decodeUnknownSync(OrchestrationV2ShellHttpSnapshot);

describe("M1c scenarios index", () => {
  it("exposes the capability facades during activation and passes exact route matches", () =>
    withHost(
      "0.1.0",
      [
        {
          ...fixture,
          manifest: { lifecycle: { activateTimeoutMs: 20_000 } },
          scenario: { probeActivation: true },
        },
      ],
      async ({ get }) => {
        const activation = await get(route("activation"));
        expect(activation.status).toBe(200);
        expect(await activation.json()).toEqual({
          result: {
            threads: { error: "ctx.threads.start: 未实现" },
            textGeneration: "function",
            tools: { error: "ctx.tools.register: 未实现" },
          },
        });
        expect(await (await get(route("match"))).json()).toEqual({
          result: { params: {}, authorization: null, cookie: null, dpop: null },
        });
      },
    ));

  it.fails("S1: activation reads filtered config with defaults", () =>
    withHost("0.1.0", [{ ...fixture, config: { limit: 5, stray: 1 } }], async ({ get }) => {
      expect(await (await get(route("read-config"))).json()).toEqual({
        result: { region: "cn", limit: 5 },
      });
    }));

  it.fails("S2: saving config reactivates the plugin with the new values", () =>
    withHost("0.1.0", [fixture], async ({ get, post }) => {
      await post(configEndpoint, { values: { limit: 9 } });
      expect(await (await get(route("read-config"))).json()).toMatchObject({
        result: { limit: 9 },
      });
    }));

  it.fails("S3: a failed reactivation withdraws the previous route", () =>
    withHost("0.1.0", [{ ...fixture, scenario: { rejectLimit: -1 } }], async ({ get, post }) => {
      await post(configEndpoint, { values: { limit: -1 } });
      expect((await get(route("read-config"))).status).toBe(404);
    }));

  it.fails("S4: manifest validation rejects an out-of-bounds activation timeout", () => {
    const manifest = validateManifest(
      {
        engines: { refresh: "^0.1.0" },
        refresh: {
          id: fixture.id,
          title: "M1c Fixture Plugin",
          slots: [],
          lifecycle: { activateTimeoutMs: 120_000 },
        },
      },
      "0.1.0",
    );
    expect(manifest.ok).toBe(false);
  });

  it("S5: dispatches plugin route patterns and rejects equivalent registrations", () =>
    withHost(
      "0.1.0",
      [
        {
          ...fixture,
          scenario: {
            routes: {
              items: "match",
              "items/:id": "match",
              "items/special": "match",
              "files/*": "match",
            },
          },
        },
        {
          ...fixture,
          id: "fixture.duplicate-routes",
          scenario: { routes: { "items/:id": "match", "items/:key": "match" } },
        },
      ],
      async ({ get }) => {
        for (const [path, match] of [
          ["items", { params: {} }],
          ["items/42", { params: { id: "42" } }],
          ["items/special", { params: {} }],
          ["files/a/b.txt", { params: {}, rest: "a/b.txt" }],
        ] as const) {
          const response = await get(route(path));
          expect(response.status, path).toBe(200);
          expect(await response.json(), path).toEqual({
            result: { ...match, authorization: null, cookie: null, dpop: null },
          });
        }
        expect((await get(route("items/42/x"))).status).toBe(404);
        expect((await get(route("items/42"), false)).status).toBe(401);
        expect((await get("/api/plugins/fixture.unknown/items/42")).status).toBe(404);

        expect(await (await get("/api/plugins")).json()).toMatchObject({
          plugins: expect.arrayContaining([
            expect.objectContaining({
              pluginId: "fixture.duplicate-routes",
              status: "safe_disabled",
              failureStage: "activation",
              lastError: expect.stringContaining("路由重复"),
            }),
          ]),
        });
        expect((await get("/api/plugins/fixture.duplicate-routes/items/42")).status).toBe(404);
      },
    ));

  it.fails("S6: start returns the native thread and turn identifiers", () =>
    withHost("0.1.0", [fixture], async ({ post }) => {
      expect(await (await post(route("start"), turnRequest)).json()).toMatchObject({
        result: { threadId: expect.any(String), turnId: expect.any(String) },
      });
    }));

  it.fails("S7: start rejects a missing project with a project error", () =>
    withHost("0.1.0", [fixture], async ({ post }) => {
      expect(
        await (await post(route("start"), { ...turnRequest, projectId: "missing-project" })).json(),
      ).toMatchObject({
        error: expect.stringMatching(/project.*not found|unknown project/iu),
      });
    }));

  it("S8: text generation forwards the prompt and uses the configured model without a thread", async () => {
    const prompt = "  把这句话分为 A 或 B：…\n";
    const instanceId = ProviderInstanceId.make("devReplay");
    const model = { instanceId, model: "showcase" };
    const requests: unknown[] = [];
    const failure = "Replay fixture generation failed";
    await using generator = NodeHttp.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.setHeader("content-type", "application/json");
      if (requests.length === 2) {
        response.writeHead(400).end(JSON.stringify({ error: { message: failure } }));
      } else {
        response.end(
          JSON.stringify({ choices: [{ message: { content: '{"transcription":"A"}' } }] }),
        );
      }
    });
    await new Promise<void>((resolve) => generator.listen(0, "127.0.0.1", resolve));
    const address = generator.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP port.");

    await withHost(
      "0.1.0",
      [fixture],
      async ({ get, post }) => {
        const readThreads = async () => {
          const response = await get("/api/orchestration/shell");
          expect(response.status).toBe(200);
          const { threads, archivedThreads } = decodeShellSnapshot(await response.json());
          return { threads, archivedThreads };
        };
        const before = await readThreads();
        expect(before).toEqual({ threads: [], archivedThreads: [] });

        const generate = async () => {
          const response = await post(route("generate"), { prompt });
          expect(response.status).toBe(200);
          return response.json();
        };
        expect(await generate()).toEqual({ result: { text: "A" } });
        expect(await generate()).toEqual({ error: expect.stringContaining(failure) });
        const expectedRequest = {
          model: model.model,
          messages: [{ role: "user", content: prompt }],
        };
        expect(requests).toEqual([expectedRequest, expectedRequest]);
        expect(await readThreads()).toEqual(before);
      },
      {
        settings: {
          textGenerationModelSelection: model,
          textGenerators: {
            [instanceId]: {
              kind: "openaiCompatible",
              label: "Replay (S8)",
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
              apiKey: "",
              enabled: true,
            },
          },
        },
      },
    );
  });

  it.fails("S9: tool registration returns a plugin-namespaced name", () =>
    withHost("0.1.0", [fixture], async ({ post }) => {
      const response = await post(route("register"), {
        name: "add_entry",
        description: "Adds an amount",
        inputSchema: {
          type: "object",
          properties: { amount: { type: "number" } },
          required: ["amount"],
        },
      });
      expect(await response.json()).toMatchObject({
        result: { exposedName: "plugin_fixture_m1c_add_entry" },
      });
    }));

  it.fails("S10: openThread resolves true for a known thread", async () => {
    await expect(openPluginThread("fixture-thread")).resolves.toBe(true);
  });
});

// S11 runs on the delivery commit through baseline/checkUpstreamBaseline.ts.
