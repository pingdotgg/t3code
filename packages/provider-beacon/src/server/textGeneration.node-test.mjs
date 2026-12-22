import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import {
  decodeCredentials,
  generateText,
  isManagedTextGeneration,
  textGenerationFailureMessage,
} from "./textGenerationProtocol.mjs";
import { BeaconError } from "./beaconPlatformProtocol.mjs";

const input = {
  instanceId: "aegis-beacon",
  enabled: true,
  config: {
    enabled: true,
    runtimeHome: "/synthetic/owned-home",
    cluster: "ade",
    customModels: ["custom-chat"],
  },
};
const request = {
  prompt: "Unchanged standard title prompt",
  modelSelection: { instanceId: "aegis-beacon", model: "custom-chat" },
};
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

function fixture(options = {}) {
  let credentials = {
    accessToken: "synthetic-old",
    refreshToken: "synthetic-refresh",
    expiresAt: options.expired ? 1 : Date.now() + 600000,
  };
  const calls = [];
  const writes = [];
  let removed = false;
  return {
    calls,
    writes,
    get removed() {
      return removed;
    },
    store: {
      load: async () => {
        if (options.noCredentials) throw new Error("private credential error");
        return credentials;
      },
      save: async (value) => {
        writes.push(value);
        credentials = value;
      },
      remove: async () => {
        removed = true;
      },
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const path = new URL(url).pathname;
      if (options.httpPath && path.endsWith(options.httpPath))
        return json({ error: "synthetic-private-token https://private.invalid" }, options.status);
      if (path.endsWith("/verifyToken")) {
        return json(
          options.refreshRejected ? { success: false } : { success: true, data: "synthetic-fresh" },
        );
      }
      if (path.endsWith("/user-clusters")) {
        return json({
          approved: true,
          username: "synthetic-user",
          clusters: ["ade"],
          config_data: {
            ade: `models:\n  - name: custom-chat\n    model: custom-chat\n    apiBase: https://gateway.ai-apps.kpit.com\n    apiKey: YOUR_API_KEY\n${options.maxTokens === undefined ? "" : `    defaultCompletionOptions:\n      maxTokens: ${options.maxTokens}\n`}`,
          },
        });
      }
      if (path.endsWith("/models")) {
        return json({ models: options.unentitled ? ["other-model"] : ["custom-chat"] });
      }
      if (path.endsWith("/api-key")) return json({ key: "synthetic-gateway-key" });
      if (path.endsWith("/chat/completions")) {
        if (options.failure) throw new Error("private secret gateway diagnostic");
        if (Object.hasOwn(JSON.parse(init.body), "tool_choice"))
          return json({ error: "tool_choice unsupported" }, 400);
        return json(
          options.reply ?? { choices: [{ message: { content: '{"title":"Useful title"}' } }] },
        );
      }
      throw new Error("Unexpected URL");
    },
  };
}

NodeTest.test(
  "managed Beacon sends only the supplied prompt to the entitled real custom model",
  async () => {
    const h = fixture();
    NodeAssert.equal(await generateText(input, request, h.store, h), '{"title":"Useful title"}');
    const call = h.calls.at(-1);
    NodeAssert.deepEqual(JSON.parse(call.init.body), {
      model: "custom-chat",
      messages: [{ role: "user", content: request.prompt }],
      max_tokens: 4096,
      stream: false,
    });
    NodeAssert.equal(call.init.redirect, "error");
    NodeAssert.equal(call.init.headers.Authorization, "Bearer synthetic-gateway-key");
    NodeAssert.ok(h.calls.every((call) => call.init.headers["X-Beacon-CLI-Version"] === "2.0.5"));
    NodeAssert.ok(call.init.signal instanceof AbortSignal);
    NodeAssert.ok(h.calls.every((call) => !call.url.includes("127.0.0.1")));
  },
);

NodeTest.test(
  "existing managed installs use effective enabled state despite legacy config enabled false",
  async () => {
    const candidate = { ...input, config: { ...input.config, enabled: false } };
    NodeAssert.equal(isManagedTextGeneration(candidate), true);
    const h = fixture();
    NodeAssert.equal(
      await generateText(candidate, request, h.store, h),
      '{"title":"Useful title"}',
    );
  },
);

NodeTest.test("output tokens respect the smaller model limit and remain bounded", async () => {
  for (const [maxTokens, expected] of [
    [512, 512],
    [8192, 4096],
  ]) {
    const h = fixture({ maxTokens });
    await generateText(input, request, h.store, h);
    NodeAssert.equal(JSON.parse(h.calls.at(-1).init.body).max_tokens, expected);
  }
});

NodeTest.test(
  "truncated structured output is rejected even when its JSON is complete",
  async () => {
    const h = fixture({
      reply: {
        choices: [{ finish_reason: "length", message: { content: '{"title":"Useful title"}' } }],
      },
    });
    await NodeAssert.rejects(
      generateText(input, request, h.store, h),
      /Beacon text generation failed/,
    );
  },
);

NodeTest.test(
  "external, disabled, missing managed home, mismatched instance/model and investigation fail before credential/network access",
  async () => {
    for (const [candidate, query] of [
      [{ ...input, instanceId: "external" }, request],
      [{ ...input, enabled: false }, request],
      [{ ...input, config: { ...input.config, runtimeHome: "" } }, request],
      [
        input,
        { ...request, modelSelection: { ...request.modelSelection, instanceId: "external" } },
      ],
      [input, { ...request, modelSelection: { ...request.modelSelection, model: "gpt-5" } }],
      [input, { ...request, investigate: { timeoutMs: 1 } }],
      [input, { ...request, attachments: [{ id: "attachment" }] }],
    ]) {
      const h = fixture({ noCredentials: true });
      await NodeAssert.rejects(
        generateText(candidate, query, h.store, h),
        /Beacon text generation failed/,
      );
      NodeAssert.equal(h.calls.length, 0);
    }
    NodeAssert.equal(
      isManagedTextGeneration({
        ...input,
        config: { ...input.config, runtimeHome: "C:\\synthetic\\home" },
      }),
      true,
    );
  },
);

NodeTest.test(
  "refresh is durably saved before gateway generation and revocation removes credentials",
  async () => {
    const h = fixture({ expired: true });
    await generateText(input, request, h.store, h);
    NodeAssert.equal(h.writes[0].accessToken, "synthetic-fresh");
    NodeAssert.equal(h.calls[1].init.headers.Authorization, "Bearer synthetic-fresh");
    const revoked = fixture({ expired: true, refreshRejected: true });
    await NodeAssert.rejects(
      generateText(input, request, revoked.store, revoked),
      /Beacon text generation failed/,
    );
    NodeAssert.equal(revoked.removed, true);
    NodeAssert.equal(revoked.calls.length, 1);
  },
);

NodeTest.test(
  "unentitled models, tool replies, empty replies and upstream diagnostics fail closed and sanitized",
  async () => {
    for (const options of [
      { unentitled: true },
      { failure: true },
      { reply: { choices: [{ message: { content: "", tool_calls: [{ id: "tool" }] } }] } },
      { reply: { choices: [{ message: { content: "" } }] } },
      { reply: { choices: [{ message: { content: "{}", function_call: {} } }] } },
    ]) {
      const h = fixture(options);
      await NodeAssert.rejects(generateText(input, request, h.store, h), (error) => {
        NodeAssert.match(error.message, /^Beacon text generation failed:/);
        NodeAssert.doesNotMatch(error.message, /private|secret|https?:|synthetic-/);
        NodeAssert.equal(textGenerationFailureMessage(error), error.message);
        NodeAssert.equal(error.cause, undefined);
        return true;
      });
      if (options.unentitled) {
        NodeAssert.ok(h.calls.every((call) => !call.url.endsWith("/chat/completions")));
      }
    }
  },
);

NodeTest.test("HTTP diagnostics retain only category, status and discovery stage", async () => {
  for (const [status, category] of [
    [400, "request rejected"],
    [401, "authentication rejected"],
    [403, "access denied"],
    [429, "rate limit or quota exceeded"],
  ]) {
    for (const httpPath of ["/chat/completions", "/models", "/user-clusters", "/api-key"]) {
      const h = fixture({ status, httpPath });
      await NodeAssert.rejects(generateText(input, request, h.store, h), (error) => {
        NodeAssert.equal(error.status, status);
        NodeAssert.ok(error.message.includes(`HTTP ${status}`));
        NodeAssert.ok(error.message.includes(category));
        NodeAssert.ok(
          error.message.includes(
            httpPath === "/chat/completions"
              ? "gateway completion"
              : httpPath === "/api-key"
                ? "key selection"
                : "Beacon",
          ),
        );
        NodeAssert.doesNotMatch(error.message, /synthetic|https?:|private/);
        NodeAssert.equal(error.cause, undefined);
        return true;
      });
    }
  }
  for (const error of [new Error("private"), new BeaconError("private"), { message: "private" }]) {
    NodeAssert.equal(
      textGenerationFailureMessage(error),
      "Beacon text generation failed. Check Beacon sign-in and the selected cluster model.",
    );
  }
});

NodeTest.test(
  "managed native IDs resolve through the published discovery name, never the native gateway ID",
  async () => {
    const candidate = {
      ...input,
      config: { ...input.config, customModels: [{ slug: "native-chat", name: "custom-chat" }] },
    };
    const query = {
      ...request,
      modelSelection: { ...request.modelSelection, model: "native-chat" },
    };
    const h = fixture();
    await generateText(candidate, query, h.store, h);
    NodeAssert.equal(JSON.parse(h.calls.at(-1).init.body).model, "custom-chat");
    const unknown = fixture();
    await NodeAssert.rejects(
      generateText(
        {
          ...candidate,
          config: {
            ...candidate.config,
            customModels: [{ slug: "native-chat", name: "not-entitled" }],
          },
        },
        query,
        unknown.store,
        unknown,
      ),
    );
    NodeAssert.ok(unknown.calls.every((call) => !call.url.endsWith("/chat/completions")));
    const ambiguous = fixture();
    const fetchImpl = async (url, init) => {
      const response = await ambiguous.fetchImpl(url, init);
      if (!new URL(url).pathname.endsWith("/user-clusters")) return response;
      const account = await response.json();
      account.config_data.ade += account.config_data.ade
        .replace("models:\n", "")
        .replace("model: custom-chat", "model: other-id");
      return json(account);
    };
    await NodeAssert.rejects(
      generateText(candidate, query, ambiguous.store, { fetchImpl }),
      /selected model could not be matched unambiguously/,
    );
    NodeAssert.ok(ambiguous.calls.every((call) => !call.url.endsWith("/chat/completions")));
  },
);

NodeTest.test("credential decoder refuses absent, malformed and unsafe token data", () => {
  for (const value of [
    null,
    {},
    { accessToken: "secret\nheader", refreshToken: "refresh", expiresAt: 1 },
    { accessToken: "access", refreshToken: "refresh", expiresAt: "tomorrow" },
  ]) {
    NodeAssert.throws(() => decodeCredentials(new TextEncoder().encode(JSON.stringify(value))));
  }
});
