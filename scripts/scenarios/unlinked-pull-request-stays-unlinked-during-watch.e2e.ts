import * as NodeNet from "node:net";
import { CommandId, ThreadId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const host = "forgejo.scenario.invalid";
const repository = "demo/review";
const number = 42;
const url = `https://${host}/${repository}/pulls/${number}`;

const forgejoCli = String.raw`
import { createConnection } from "node:net";

const args = process.argv.slice(2);
const user = { login: "scenario-user" };
if (args[0] === "auth") {
  console.log(JSON.stringify([{ host: "https://${host}", user: user.login, active: true }]));
  process.exit(0);
}
if (args[0] !== "api") process.exit(0);
const { pathname } = new URL(args.at(-1));
const repo = { full_name: "${repository}", permissions: { push: true, admin: true } };
const branch = { ref: "main", sha: "a".repeat(40), repo };
const date = "2026-10-01T00:00:00Z";
let body = [];
if (pathname === "/api/v1/user") body = user;
if (pathname === "/api/v1/repos/${repository}") body = repo;
if (pathname === "/api/v1/repos/${repository}/branches/main") body = {};
if (pathname === "/api/v1/repos/${repository}/pulls/${number}") {
  await new Promise((resolve, reject) => {
    const socket = createConnection(Number(process.env.WATCH_GATE_PORT), "127.0.0.1");
    socket.once("end", resolve);
    socket.once("error", reject);
    socket.resume();
  });
  body = {
    number: ${number}, title: "Publish release notes", body: "",
    html_url: "${url}", user, state: "open", merged: false,
    head: { ...branch, ref: "release-notes" }, base: branch, created_at: date, updated_at: date,
    closed_at: null, merged_at: null, labels: [],
  };
}
console.error("HTTP/1.1 200 OK");
console.log(JSON.stringify(body));
`;

test(
  "Unlinking a pull request while a watch starts keeps it unlinked",
  WEB,
  async ({ t3, app, browser, screen }) => {
    // The link's own sync reads the pull request first. Only the watch's read waits.
    const synced = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const waiting = new Set<NodeNet.Socket>();
    let armed = false;
    let released = false;
    const server = NodeNet.createServer((socket) => {
      if (!armed || released) {
        socket.end();
        synced.resolve();
      } else {
        waiting.add(socket);
        socket.once("close", () => waiting.delete(socket));
        reached.resolve();
      }
    });
    using _gate = {
      [Symbol.dispose]() {
        for (const socket of waiting) socket.destroy();
        server.close();
      },
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing host gate port");
    writeFakeCli({
      directory: `${T3_HOME}/bin`,
      name: "gt",
      source: forgejoCli,
      env: { WATCH_GATE_PORT: String(address.port) },
    });

    const project = await t3.project("demo");
    await runPromise(
      run("git", ["remote", "add", "origin", `https://${host}/${repository}.git`], {
        cwd: project,
      }),
    );
    const threadInput = {
      project,
      title: "Release notes",
      messages: ["Start"],
    };
    const thread = await t3.thread({ ...threadInput, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return t3.thread(threadInput);
    });
    const threadId = ThreadId.make(thread.threadId);
    const baseUrl = app.baseUrl ?? "";
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, baseUrl);
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`${threadId}-mode`),
          threadId,
          runtimeMode: "approval-required",
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`${threadId}-link`),
          threadId,
          host,
          repository,
          number,
          url,
          source: "manual",
        });
      }).pipe(Effect.scoped),
    );
    await synced.promise;
    armed = true;

    const { stdout } = await runPromise(
      makeState(T3_HOME).cli([
        "auth",
        "session",
        "issue",
        "--subject",
        "mcp-client",
        "--scope",
        "orchestration:read",
        "--scope",
        "orchestration:operate",
        "--token-only",
      ]),
    );
    let sessionId: string | null = null;
    const send = (message: object) =>
      runPromise(
        Effect.gen(function* () {
          const response = yield* HttpClient.execute(
            HttpClientRequest.post(`${baseUrl}/mcp`).pipe(
              HttpClientRequest.setHeaders({
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${stdout.trim()}`,
                ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
              }),
              HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
            ),
          );
          sessionId = response.headers["mcp-session-id"] ?? sessionId;
          const body = yield* response.text;
          if (response.status >= 300 || body.includes('"isError":true')) {
            throw new Error(`Fixture tool request failed: ${response.status} ${body}`);
          }
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      );
    await send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "scenario", version: "1" },
      },
    });
    await send({ method: "notifications/initialized" });
    const watching = send({
      id: 2,
      method: "tools/call",
      params: { name: "watch_pull_request", arguments: { threadId, url } },
    });
    await Promise.race([
      reached.promise,
      watching.then(() => {
        throw new Error("The watch request finished before its host read.");
      }),
    ]);

    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Linked items L", { exact: true }).tap();
    await screen.getByRole("link", /^#42 /).hover();
    await screen.getByRole("button", "Actions for #42", { exact: true }).tap();
    await screen.getByRole("menuitem", "Unlink from thread").tap();
    const empty = screen.getByText("No linked pull requests", { exact: true });
    await empty.waitFor();
    released = true;
    for (const socket of waiting) socket.end();
    await watching;
    await t3.open(thread);
    await screen.getByRole("region", "Workspace panel: Linked items").waitFor();

    try {
      await expect(empty).toBeVisible();
    } finally {
      await app.screenshot("linked-items-after-the-watch-loads");
    }
  },
);
