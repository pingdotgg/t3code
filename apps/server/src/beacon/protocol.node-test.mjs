import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import {
  BeaconClient,
  callbackGate,
  discoveryFailureMessage,
  gatewayUrl,
  openCodeConfig,
  requestJson,
} from "./protocol.mjs";

NodeTest.test(
  "login account discovery supports multiple clusters without a selection and ignores callback identity",
  async () => {
    const credentials = {
      accessToken: "test-token",
      refreshToken: "test-refresh",
      expiresAt: Date.now() + 600000,
    };
    const client = new BeaconClient({
      store: { load: async () => credentials, save: async () => {}, remove: async () => {} },
      fetchImpl: async (url, options) => {
        NodeAssert.equal(new URL(url).pathname, "/api/v1/user-clusters");
        if (options.headers["X-Beacon-CLI-Version"] !== "2.0.5")
          return new Response(null, { status: 426 });
        return new Response(
          JSON.stringify({
            username: "authenticated-user",
            clusters: ["cluster-a", "cluster-b", "cluster-a"],
            approved: true,
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      },
    });
    NodeAssert.deepEqual(await client.account(), {
      username: "authenticated-user",
      clusters: ["cluster-a", "cluster-b"],
      config_data: undefined,
    });
  },
);

NodeTest.test(
  "default discovery prefers entitled ade and refuses ambiguous or unentitled defaults",
  async () => {
    for (const clusters of [
      ["other", "ade"],
      ["other", "another"],
    ]) {
      const calls = [];
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-access",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) => {
          const url = new URL(value);
          calls.push(url.pathname);
          if (url.pathname.endsWith("user-clusters"))
            return Response.json({
              username: "user",
              clusters,
              config_data: {
                ade: JSON.stringify({
                  models: [
                    {
                      name: "Coding",
                      model: "coding-id",
                      apiBase: "https://gateway.ai-apps.kpit.com/v1",
                      capabilities: ["tool_use"],
                    },
                  ],
                }),
              },
            });
          NodeAssert.equal(url.pathname, "/api/v1/clusters/ade/models");
          return Response.json({ models: ["coding-id"] });
        },
      });
      if (clusters.includes("ade")) {
        const runtime = await client.discover();
        NodeAssert.equal(runtime.cluster, "ade");
        NodeAssert.deepEqual(
          runtime.models.map((model) => model.id),
          ["coding-id"],
        );
      } else {
        await NodeAssert.rejects(() => client.discover());
        await NodeAssert.rejects(() => client.discover({ cluster: "ade" }));
        NodeAssert.ok(calls.every((path) => path.endsWith("user-clusters")));
      }
    }
  },
);

NodeTest.test(
  "selected cluster discovery uses the verified cluster query and authenticated username",
  async () => {
    const cluster = "project / one";
    const calls = [];
    const yaml = JSON.stringify({
      defaults: { apiBase: "https://gateway.ai-apps.kpit.com/v1" },
      models: [{ name: "Coding", model: "coding-id", capabilities: ["tool_use"] }],
    });
    const client = new BeaconClient({
      store: {
        load: async () => ({
          accessToken: "synthetic-access",
          refreshToken: "synthetic-refresh",
          expiresAt: Date.now() + 600000,
        }),
        save: async () => {},
        remove: async () => {},
      },
      fetchImpl: async (value, options) => {
        const url = new URL(value);
        calls.push(url);
        NodeAssert.equal(options.redirect, "error");
        if (url.pathname.endsWith("user-clusters")) {
          NodeAssert.equal(url.searchParams.get("app_type"), "cli");
          NodeAssert.equal(url.searchParams.get("cluster"), cluster);
          return Response.json({
            username: "authenticated-user",
            clusters: { [cluster]: "Project" },
          });
        }
        NodeAssert.equal(url.searchParams.get("user"), "authenticated-user");
        NodeAssert.ok(url.pathname.startsWith(`/api/v1/clusters/${encodeURIComponent(cluster)}/`));
        if (url.pathname.endsWith("config")) return Response.json({ configYaml: yaml });
        if (url.pathname.endsWith("models")) return Response.json({ allowedModels: ["coding-id"] });
        throw new Error("Unexpected synthetic request");
      },
    });
    const result = await client.discover({ cluster });
    NodeAssert.equal(result.cluster, cluster);
    NodeAssert.deepEqual(
      result.models.map(({ id }) => id),
      ["coding-id"],
    );
    NodeAssert.equal(calls.length, 3);
    await NodeAssert.rejects(() => client.discover({ cluster: "" }));
    NodeAssert.equal(calls.length, 3);
  },
);

NodeTest.test(
  "selected cluster still fails closed when the authenticated response denies entitlement",
  async () => {
    let calls = 0;
    const client = new BeaconClient({
      store: {
        load: async () => ({
          accessToken: "synthetic-access",
          refreshToken: "synthetic-refresh",
          expiresAt: Date.now() + 600000,
        }),
        save: async () => {},
        remove: async () => {},
      },
      fetchImpl: async () => {
        calls++;
        return Response.json({ username: "authenticated-user", clusters: ["other-cluster"] });
      },
    });
    await NodeAssert.rejects(() => client.discover({ cluster: "selected-cluster" }));
    NodeAssert.equal(calls, 1);
  },
);

NodeTest.test(
  "authenticated account discovery rejects malformed identity and oversized cluster sets",
  async () => {
    for (const value of [
      { username: "secret\nidentity", clusters: ["one"] },
      { username: "valid", clusters: Array(129).fill("one") },
      { username: "valid", clusters: ["one"], approved: false },
    ]) {
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "test",
            refreshToken: "refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async () => new Response(JSON.stringify(value)),
      });
      await NodeAssert.rejects(() => client.account());
    }
  },
);

NodeTest.test(
  "expired token refresh and repeated unauthorized requests invalidate the store",
  async () => {
    for (const refresh of [
      new Response("", { status: 401 }),
      Response.json({ success: false }),
      Response.json({ success: true, data: "fresh" }),
    ]) {
      let credentials = {
        accessToken: "old",
        refreshToken: "refresh",
        expiresAt: Date.now() + 600000,
      };
      let removed = 0;
      const client = new BeaconClient({
        store: {
          load: async () => credentials,
          save: async (value) => {
            credentials = value;
          },
          remove: async () => {
            removed++;
          },
        },
        fetchImpl: async (url) =>
          new URL(url).pathname.endsWith("verifyToken")
            ? refresh
            : new Response("", { status: 401 }),
      });
      await NodeAssert.rejects(() => client.account());
      NodeAssert.equal(removed, 1);
    }
  },
);

NodeTest.test(
  "transient failures preserve credentials and request options forbid redirects",
  async () => {
    let removed = false;
    const client = new BeaconClient({
      store: {
        load: async () => ({ accessToken: "token", refreshToken: "refresh", expiresAt: 0 }),
        save: async () => {},
        remove: async () => {
          removed = true;
        },
      },
      fetchImpl: async (_url, options) => {
        NodeAssert.equal(options.redirect, "error");
        NodeAssert.ok(options.signal);
        return new Response("", { status: 503 });
      },
    });
    await NodeAssert.rejects(() => client.account());
    NodeAssert.equal(removed, false);
    await NodeAssert.rejects(() =>
      requestJson(
        "https://example.com",
        {},
        async () => new Response("x".repeat(4 * 1024 * 1024 + 1)),
      ),
    );
  },
);

NodeTest.test(
  "malformed refresh responses preserve credentials for a later valid refresh",
  async () => {
    for (const response of [{}, null, { success: true, data: {} }, { success: true, data: "" }]) {
      let credentials = {
        accessToken: "synthetic-old",
        refreshToken: "synthetic-refresh",
        expiresAt: 0,
      };
      let invalidResponse = true;
      let removed = false;
      const client = new BeaconClient({
        store: {
          load: async () => credentials,
          save: async (value) => {
            credentials = value;
          },
          remove: async () => {
            removed = true;
          },
        },
        now: () => 100,
        fetchImpl: async (url) =>
          new URL(url).pathname.endsWith("verifyToken")
            ? Response.json(invalidResponse ? response : { success: true, data: "synthetic-new" })
            : Response.json({ username: "user", clusters: ["one"] }),
      });
      await NodeAssert.rejects(() => client.account());
      NodeAssert.equal(removed, false);
      invalidResponse = false;
      NodeAssert.equal((await client.account()).username, "user");
      NodeAssert.equal(credentials.accessToken, "synthetic-new");
    }
  },
);

NodeTest.test("callback enforces host/state, ignores identity and prevents replay", () => {
  const gate = callbackGate({
    state: "secret",
    host: "127.0.0.1:42",
    expiresAt: 100,
    now: () => 0,
  });
  const request = (url, host = "127.0.0.1:42") => ({ method: "GET", headers: { host }, url });
  NodeAssert.equal(
    gate(request("/auth/callback?state=secret&token=t&refreshToken=r", "evil")).status,
    400,
  );
  NodeAssert.equal(gate(request("/auth/callback?state=éééééé&token=t&refreshToken=r")).status, 400);
  NodeAssert.equal(
    gate(request("/auth/callback?state=secret&state=secret&token=t&refreshToken=r")).status,
    400,
  );
  const accepted = gate(
    request("/auth/callback?state=secret&token=t&refreshToken=r&userinfo=untrusted"),
  );
  NodeAssert.deepEqual(accepted.credentials, {
    accessToken: "t",
    refreshToken: "r",
    expiresAt: 600000,
  });
  NodeAssert.equal(gate(request("/auth/callback?state=secret&token=t&refreshToken=r")).status, 410);
});

NodeTest.test(
  "callback accepts identical token aliases and either single alias, but never conflicting or empty aliases",
  () => {
    const request = (query) => ({
      method: "GET",
      headers: { host: "127.0.0.1:42" },
      url: `/auth/callback?state=synthetic-state&refreshToken=synthetic-refresh&${query}`,
    });
    const createGate = () =>
      callbackGate({
        state: "synthetic-state",
        host: "127.0.0.1:42",
        expiresAt: 100,
        now: () => 0,
      });
    for (const query of [
      "token=synthetic-access",
      "accessToken=synthetic-access",
      "token=synthetic-access&accessToken=synthetic-access",
    ]) {
      const gate = createGate();
      const accepted = gate(request(query));
      NodeAssert.equal(accepted.status, 200);
      NodeAssert.deepEqual(accepted.credentials, {
        accessToken: "synthetic-access",
        refreshToken: "synthetic-refresh",
        expiresAt: 600000,
      });
      NodeAssert.equal(gate(request(query)).status, 410);
    }
    for (const query of [
      "token=synthetic-access&accessToken=conflicting-access",
      "token=&accessToken=synthetic-access",
      "token=synthetic-access&accessToken=",
      "token=&accessToken=",
    ]) {
      const gate = createGate();
      const rejected = gate(request(query));
      NodeAssert.equal(rejected.status, 400);
      NodeAssert.equal(rejected.credentials, undefined);
      NodeAssert.equal(rejected.error.message.includes("synthetic-access"), false);
      NodeAssert.equal(rejected.error.message.includes("conflicting-access"), false);
      NodeAssert.equal(gate(request("token=synthetic-access")).status, 410);
    }
    for (const query of [
      "token=synthetic-access&token=synthetic-access",
      "accessToken=synthetic-access&accessToken=synthetic-access",
    ]) {
      const rejected = createGate()(request(query));
      NodeAssert.equal(rejected.status, 400);
      NodeAssert.equal(rejected.credentials, undefined);
    }
  },
);

NodeTest.test(
  "discovery diagnostics contain fixed stages only, never response or native error details",
  async () => {
    const yaml = JSON.stringify({
      defaults: { apiBase: "https://gateway.ai-apps.kpit.com/v1" },
      models: [{ name: "Coding", model: "coding-id", capabilities: ["tool_use"] }],
    });
    const cases = [
      [
        "account",
        { username: "invalid\nusername", clusters: ["one"] },
        { config: yaml },
        { models: ["coding-id"] },
      ],
      ["config", { username: "user", clusters: ["one"] }, null, { models: ["coding-id"] }],
      [
        "allowlist-empty",
        { username: "user", clusters: ["one"] },
        { config: yaml },
        { models: [] },
      ],
      [
        "runtime-yaml",
        { username: "user", clusters: ["one"] },
        { config: "models: [" },
        { models: ["coding-id"] },
      ],
      [
        "gateway",
        { username: "user", clusters: ["one"] },
        {
          config: yaml.replace("https://gateway.ai-apps.kpit.com/v1", "https://unapproved.example"),
        },
        { models: ["coding-id"] },
      ],
      [
        "models",
        { username: "user", clusters: ["one"] },
        { config: yaml },
        { models: ["other-id"] },
      ],
    ];
    for (const [stage, account, config, models] of cases) {
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-token",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) => {
          const path = new URL(value).pathname;
          if (path.endsWith("user-clusters")) return Response.json(account);
          if (path.endsWith("config")) {
            if (config === null) throw new Error("synthetic-secret-native-detail");
            return Response.json(config);
          }
          if (path.endsWith("models")) return Response.json(models);
          throw new Error("Unexpected synthetic request");
        },
      });
      await NodeAssert.rejects(
        () => client.discover({ cluster: "one" }),
        (error) => {
          NodeAssert.equal(error.discoveryStage, stage);
          const diagnostic = discoveryFailureMessage(error);
          NodeAssert.ok(
            /^(Beacon discovery failed:|Beacon models |Beacon runtime )/.test(diagnostic),
          );
          NodeAssert.equal(diagnostic.includes("synthetic"), false);
          NodeAssert.equal(error.message, "Beacon model discovery failed.");
          return true;
        },
      );
    }
    NodeAssert.equal(
      discoveryFailureMessage(new Error("synthetic-secret-native-detail")),
      "Beacon discovery failed: model discovery could not be completed.",
    );
    NodeAssert.equal(
      discoveryFailureMessage({ discoveryStage: "gateway", message: "synthetic-secret" }),
      "Beacon discovery failed: model discovery could not be completed.",
    );
  },
);

NodeTest.test(
  "model allowlist diagnostics distinguish HTTP, transport, format, empty and identifier failures safely",
  async () => {
    for (const [stage, response] of [
      ["allowlist-auth", 401],
      ["allowlist-denied", 403],
      ["allowlist-http", 503],
      ["allowlist-request", "network"],
      ["allowlist-request", "invalid-json"],
      ["allowlist-format", { unexpected: "synthetic-private-detail" }],
      ["allowlist-empty", { models: [] }],
      ["allowlist-identifiers", { models: [{ name: "synthetic-private-detail" }] }],
    ]) {
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-token",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) => {
          const path = new URL(value).pathname;
          if (path.endsWith("user-clusters"))
            return Response.json({
              username: "user",
              clusters: ["one"],
              config_data: { one: "models: []" },
            });
          if (path.endsWith("verifyToken"))
            return Response.json({ success: true, data: "synthetic-fresh" });
          if (path.endsWith("models")) {
            if (typeof response === "number")
              return new Response("synthetic-private-detail", { status: response });
            if (response === "network") throw new Error("synthetic-private-detail");
            if (response === "invalid-json") return new Response("synthetic-private-detail");
            return Response.json(response);
          }
          throw new Error("Unexpected synthetic request");
        },
      });
      await NodeAssert.rejects(
        () => client.discover({ cluster: "one" }),
        (error) => {
          NodeAssert.equal(error.discoveryStage, stage);
          NodeAssert.equal(
            discoveryFailureMessage(error).includes("synthetic-private-detail"),
            false,
          );
          NodeAssert.equal(JSON.stringify(error).includes("synthetic-private-detail"), false);
          return true;
        },
      );
    }
  },
);

NodeTest.test(
  "models 404 uses only the authenticated entitled-cluster configuration model list",
  async () => {
    const yaml = JSON.stringify({
      defaults: { apiBase: "https://gateway.ai-apps.kpit.com/v1", apiKey: "synthetic-gateway-key" },
      models: [
        { name: "Coding", model: "coding-id", capabilities: ["tool_use"] },
        { name: "Chat", model: "chat-id" },
        { name: "kgpt-text-embedding", model: "kgpt-text-embedding" },
      ],
    });
    for (const inline of [true, false]) {
      const calls = [];
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-token",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) => {
          const url = new URL(value);
          calls.push(url.pathname);
          if (url.pathname.endsWith("user-clusters"))
            return Response.json({
              username: "user",
              clusters: ["one"],
              ...(inline ? { config_data: { one: yaml } } : {}),
            });
          NodeAssert.equal(url.searchParams.get("user"), "user");
          if (url.pathname.endsWith("config")) return Response.json({ config: yaml });
          if (url.pathname.endsWith("models"))
            return new Response("synthetic-private-body", { status: 404 });
          throw new Error("Unexpected synthetic request");
        },
      });
      NodeAssert.deepEqual(
        (await client.discover({ cluster: "one" })).models.map(({ id }) => id),
        ["coding-id", "chat-id"],
      );
      NodeAssert.equal(
        (await client.selected({ cluster: "one", model: "coding-id" })).id,
        "coding-id",
      );
      await NodeAssert.rejects(() => client.selected({ cluster: "one", model: "unlisted-id" }));
      NodeAssert.equal(
        calls.some((path) => path.endsWith("api-key")),
        false,
      );
    }
  },
);

NodeTest.test(
  "models 404 fallback rejects invalid, empty, ambiguous or unsafe cluster configuration",
  async () => {
    for (const config of [
      "models: [",
      JSON.stringify({ models: [] }),
      JSON.stringify({ models: [{ name: "kgpt-text-embedding", model: "kgpt-text-embedding" }] }),
      JSON.stringify({
        defaults: { apiBase: "https://gateway.ai-apps.kpit.com" },
        models: [{ model: "same" }, { model: "same" }],
      }),
      JSON.stringify({
        defaults: { apiBase: "https://unapproved.example" },
        models: [{ model: "coding-id" }],
      }),
    ]) {
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-token",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) =>
          new URL(value).pathname.endsWith("user-clusters")
            ? Response.json({ username: "user", clusters: ["one"], config_data: { one: config } })
            : new Response("synthetic-private-body", { status: 404 }),
      });
      await NodeAssert.rejects(() => client.discover({ cluster: "one" }));
    }
  },
);

NodeTest.test(
  "runtime YAML supports bounded aliases, trimmed names and verified key placeholders",
  async () => {
    for (const placeholder of [
      "{{ apiKey }}",
      "${api_key}",
      "<api-key>",
      "placeholder",
      "changeme",
      "replace_me",
    ]) {
      const yaml = `defaults: &defaults\n  apiBase: https://gateway.ai-apps.kpit.com/v1\n  apiKey: "${placeholder}"\nmodels:\n  - <<: *defaults\n    name: "  Coding  "\n    model: coding-id\n    capabilities: [tool_use, image_input]\n    defaultCompletionOptions:\n      contextLength: 32000\n      maxTokens: 4000\n`;
      let keyRequests = 0;
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-token",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) => {
          const path = new URL(value).pathname;
          if (path.endsWith("user-clusters"))
            return Response.json({
              username: "user",
              clusters: ["one"],
              config_data: { one: yaml },
            });
          if (path.endsWith("models")) return new Response("", { status: 404 });
          if (path.endsWith("api-key")) {
            keyRequests++;
            return Response.json({ apiKey: "synthetic-gateway-key" });
          }
          throw new Error("Unexpected synthetic request");
        },
      });
      const discovered = await client.discover({ cluster: "one" });
      NodeAssert.equal(discovered.models[0].name, "Coding");
      NodeAssert.equal(discovered.models[0].context, 32000);
      NodeAssert.equal(discovered.models[0].toolUse, true);
      NodeAssert.equal(keyRequests, 0);
      NodeAssert.equal(
        (await client.selected({ cluster: "one", model: "coding-id" })).key,
        "synthetic-gateway-key",
      );
      NodeAssert.equal(keyRequests, 1);
    }
  },
);

NodeTest.test(
  "runtime diagnostics distinguish missing YAML, model structures and malformed fields",
  async () => {
    for (const [stage, config] of [
      ["runtime-missing", ""],
      ["runtime-yaml", "models: ["],
      [
        "runtime-yaml",
        `anchor: &value [coding-id]\nmodels: [${Array(101).fill("*value").join(", ")}]`,
      ],
      ["runtime-models", "models: {}"],
      ["runtime-models", "models: []"],
      [
        "runtime-fields",
        JSON.stringify({ models: [{ model: "coding-id", capabilities: "tool_use" }] }),
      ],
      [
        "runtime-fields",
        JSON.stringify({ models: [{ model: "coding-id", defaultCompletionOptions: [] }] }),
      ],
      [
        "runtime-limit",
        JSON.stringify({ models: Array.from({ length: 1001 }, () => ({ model: "coding-id" })) }),
      ],
    ]) {
      const client = new BeaconClient({
        store: {
          load: async () => ({
            accessToken: "synthetic-token",
            refreshToken: "synthetic-refresh",
            expiresAt: Date.now() + 600000,
          }),
          save: async () => {},
          remove: async () => {},
        },
        fetchImpl: async (value) => {
          const path = new URL(value).pathname;
          if (path.endsWith("user-clusters"))
            return Response.json({
              username: "user",
              clusters: ["one"],
              config_data: { one: config },
            });
          if (path.endsWith("config")) return Response.json({});
          return new Response("", { status: 404 });
        },
      });
      await NodeAssert.rejects(
        () => client.discover({ cluster: "one" }),
        (error) => {
          NodeAssert.equal(error.discoveryStage, stage);
          NodeAssert.ok(discoveryFailureMessage(error).startsWith("Beacon runtime"));
          return true;
        },
      );
    }
  },
);

NodeTest.test("discovery filters entitlements and config pins both OpenCode models", async () => {
  const yaml = JSON.stringify({
    models: [
      {
        model: "allowed",
        name: "Allowed",
        apiBase: "https://gateway.ai-apps.kpit.com",
        apiKey: "YOUR_API_KEY",
        capabilities: ["tool_use", "image_input"],
      },
      { model: "denied", name: "Denied" },
      { model: "kgpt-text-embedding", name: "Embedding" },
    ],
  });
  const client = new BeaconClient({
    store: {
      load: async () => ({
        accessToken: "token",
        refreshToken: "refresh",
        expiresAt: Date.now() + 600000,
      }),
      save: async () => {},
      remove: async () => {},
    },
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("user-clusters"))
        return Response.json({ username: "user", clusters: ["one"], config_data: { one: yaml } });
      if (path.endsWith("models"))
        return Response.json({ models: ["allowed", "kgpt-text-embedding"] });
      if (path.endsWith("api-key")) return Response.json({ apiKey: "gateway-secret" });
      throw new Error("Unexpected request");
    },
  });
  NodeAssert.equal((await client.discover({ cluster: "one" })).models.length, 1);
  const selected = await client.selected({ cluster: "one", model: "allowed" });
  NodeAssert.equal(selected.key, "gateway-secret");
  const config = openCodeConfig(selected);
  NodeAssert.equal(config.model, "beacon/allowed");
  NodeAssert.equal(config.small_model, config.model);
  NodeAssert.deepEqual(config.enabled_providers, ["beacon"]);
  await NodeAssert.rejects(() => client.selected({ cluster: "one", model: "denied" }));
  for (const url of [
    "http://gateway.ai-apps.kpit.com",
    "https://evil.example",
    "https://user:pass@gateway.ai-apps.kpit.com",
    "https://gateway.ai-apps.kpit.com/%2e%2e",
  ])
    NodeAssert.throws(() => gatewayUrl(url));
});
