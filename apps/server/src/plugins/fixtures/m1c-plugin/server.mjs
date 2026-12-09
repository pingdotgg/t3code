import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const defaultRoutes = {
  "/read-config": "config",
  "/config-mutation": "configMutation",
  "/start": "start",
  "/send": "send",
  "/interrupt": "interrupt",
  "/result": "result",
  "/abort-result": "abortResult",
  "/hold-replay": "holdReplay",
  "/replay-started": "replayStarted",
  "/release-replay": "releaseReplay",
  "/wait-started": "waitStarted",
  "/generate": "generate",
  "/register": "register",
  "/tool-calls": "toolCalls",
  "/dispose-tool": "disposeTool",
  "/activation": "activation",
  "/match": "match",
};

async function capture(call) {
  try {
    return { result: await call() };
  } catch (error) {
    return { error: error.message };
  }
}

export async function activate(ctx) {
  const replayGate = Promise.withResolvers();
  const replayStarted = Promise.withResolvers();
  const resultStarted = Promise.withResolvers();
  const scenario = JSON.parse(
    await NodeFSP.readFile(new URL("./scenario.json", import.meta.url), "utf8"),
  );
  const registrations = new Map();
  const toolCalls = new Map();
  const register = ({ behavior, ...definition }) => {
    const { exposedName, dispose } = ctx.tools.register({
      ...definition,
      handler: async (args, call) => {
        toolCalls.set(definition.name, (toolCalls.get(definition.name) ?? 0) + 1);
        if (behavior === "throw") throw new Error("Fixture tool failed.");
        if (behavior === "hang") return new Promise(() => {});
        return { json: { args, call } };
      },
    });
    registrations.set(exposedName, dispose);
    return { exposedName };
  };

  const activation = scenario.probeActivation
    ? {
        threads: await capture(() =>
          ctx.threads.send("fixture-thread", { key: "k1", prompt: "Hi" }),
        ),
        textGeneration: typeof ctx.textGeneration.generate,
        tools: await capture(() =>
          register({ name: "echo", description: "Echo input", inputSchema: { type: "object" } }),
        ),
      }
    : {};

  ctx.onDispose(() => NodeFSP.appendFile(NodePath.join(ctx.dataDir, "disposed"), "disposed\n"));
  if (scenario.hangDispose) ctx.onDispose(() => new Promise(() => {}));
  const configMutation = scenario.probeConfig
    ? await capture(() => {
        ctx.config.limit = 99;
      })
    : undefined;
  if (scenario.rejectLimit !== undefined && ctx.config.limit === scenario.rejectLimit) {
    throw new Error("Fixture rejected the configured limit.");
  }

  const handlers = {
    config: () => ctx.config,
    configMutation: () => configMutation,
    start: async (request) => ctx.threads.start(await request.json()),
    send: async (request) => {
      const { threadId, ...input } = await request.json();
      return ctx.threads.send(threadId, input);
    },
    interrupt: async (request) => {
      await ctx.threads.interrupt(await request.json());
      return true;
    },
    result: async (request) => {
      const result = ctx.threads.result(await request.json());
      resultStarted.resolve();
      return result;
    },
    abortResult: async (request) => {
      const turn = await request.json();
      const controller = new AbortController();
      const result = ctx.threads.result(turn, { signal: controller.signal });
      queueMicrotask(() => controller.abort());
      return result;
    },
    holdReplay: () => {
      replayStarted.resolve();
      return replayGate.promise;
    },
    replayStarted: () => replayStarted.promise,
    releaseReplay: () => replayGate.resolve(),
    waitStarted: async () => {
      await Promise.all([replayStarted.promise, resultStarted.promise]);
      return true;
    },
    generate: async (request) => ctx.textGeneration.generate(await request.json()),
    register: async (request) => register(await request.json()),
    toolCalls: () => Object.fromEntries(toolCalls),
    disposeTool: async (request) => {
      const { name } = await request.json();
      registrations.get(name)();
      return true;
    },
    activation: () => activation,
    lateRegistration: async () => {
      await Promise.resolve();
      return {
        route: await capture(() => ctx.registerHttpRoute("late", () => new Response())),
        dispose: await capture(() => ctx.onDispose(() => {})),
        tool: await capture(() =>
          register({ name: "late", description: "Late tool", inputSchema: { type: "object" } }),
        ),
      };
    },
    match: (request, match) => ({
      ...match,
      authorization: request.headers.get("authorization"),
      cookie: request.headers.get("cookie"),
      dpop: request.headers.get("dpop"),
    }),
  };
  for (const [pattern, action] of Object.entries(scenario.routes ?? defaultRoutes)) {
    ctx.registerHttpRoute(pattern, async (request, match) =>
      Response.json(await capture(() => handlers[action](request, match))),
    );
  }
  if (scenario.activationDelayMs !== undefined) {
    register({ name: "staged", description: "Staged tool", inputSchema: { type: "object" } });
    await NodeFSP.writeFile(NodePath.join(ctx.dataDir, "activation-started"), "");
    await NodeTimersPromises.setTimeout(scenario.activationDelayMs);
  }
}
