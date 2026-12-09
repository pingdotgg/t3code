import { pluginConfigEndpointPath } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { openPluginThread } from "../../../../web/src/plugins/openThread.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { withHost } from "../host/host.testkit.ts";
import { validateManifest } from "../host/manifest.ts";

const fixture = { directory: PLUGIN_FIXTURES.m1c, id: "fixture.m1c" };
const route = (suffix: string) => `/api/plugins/${fixture.id}/${suffix}`;
const configEndpoint = pluginConfigEndpointPath(fixture.id);
const turnRequest = { projectId: "fixture-project", title: "Fixture", key: "k1", prompt: "Hi" };

describe("M1c scenarios index", () => {
  it("exposes the three capability stubs during activation and passes exact route matches", () =>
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
            textGeneration: { error: "ctx.textGeneration.generate: 未实现" },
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

  it.fails("S5: a wildcard route captures the remaining path", () =>
    withHost(
      "0.1.0",
      [{ ...fixture, scenario: { routes: { "/files/*": "match" } } }],
      async ({ get }) => {
        const response = await get(route("files/a/b.txt"));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ result: { params: {}, rest: "a/b.txt" } });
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

  it.fails("S8: text generation returns text", () =>
    withHost("0.1.0", [fixture], async ({ post }) => {
      expect(
        await (await post(route("generate"), { prompt: "Classify this as A or B." })).json(),
      ).toMatchObject({ result: { text: expect.stringMatching(/\S/u) } });
    }));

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
