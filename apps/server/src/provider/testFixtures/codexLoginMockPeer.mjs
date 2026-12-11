// Mock `codex app-server` for Codex CLI sign-in tests. It ignores its arguments, appends each
// request to $T3_CODEX_LOGIN_LOG, writes its PID to $T3_CODEX_LOGIN_LOG.pid, and follows
// $T3_CODEX_LOGIN_SCENARIO: "complete" (default), "hang", "deviceCodeDisabled",
// "deviceCodeDisabledLoopback", "loopbackCallback", or "rejectApiKey".
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeReadline from "node:readline";

const log = process.env.T3_CODEX_LOGIN_LOG;
const scenario = process.env.T3_CODEX_LOGIN_SCENARIO ?? "complete";
NodeFS.writeFileSync(`${log}.pid`, String(process.pid));

let signedIn = false;
let activeCallbackServer = null;
const closeCallbackServer = () => {
  if (!activeCallbackServer) return;
  activeCallbackServer.closeAllConnections?.();
  activeCallbackServer.close();
  activeCallbackServer = null;
};
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const complete = (loginId) => {
  // A completion for another login comes first; the client must ignore it.
  write({
    method: "account/login/completed",
    params: { loginId: "other-login", success: false, error: "x" },
  });
  signedIn = true;
  write({ method: "account/login/completed", params: { loginId, success: true, error: null } });
};

const rl = NodeReadline.createInterface({ input: process.stdin });
rl.on("close", () => closeCallbackServer());
rl.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === undefined) return;
  NodeFS.appendFileSync(log, `${JSON.stringify({ method, params })}\n`);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return write({
        id,
        result: {
          userAgent: "mock-codex/0.174.0",
          codexHome: "/tmp",
          platformFamily: "unix",
          platformOs: "linux",
        },
      });
    case "account/read":
      return write({
        id,
        result: {
          account: signedIn ? { type: "chatgpt", email: "a@example.com", planType: "pro" } : null,
          requiresOpenaiAuth: true,
        },
      });
    case "account/login/start":
      if (params.type === "chatgpt") {
        if (scenario === "loopbackCallback" || scenario === "deviceCodeDisabledLoopback") {
          const state = "c".repeat(43);
          closeCallbackServer();
          const server = NodeHttp.createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (
              req.method === "GET" &&
              url.pathname === "/auth/callback" &&
              url.searchParams.get("state") === state &&
              Boolean(url.searchParams.get("code"))
            ) {
              res.writeHead(200, { "content-type": "text/plain" }).end("ok");
              closeCallbackServer();
              complete("login-browser");
              return;
            }
            res.writeHead(400).end("bad");
          });
          activeCallbackServer = server;
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const authUrl = new URL("https://auth.openai.com/oauth/authorize");
            authUrl.search = new URLSearchParams({
              response_type: "code",
              client_id: "app_test",
              redirect_uri: `http://127.0.0.1:${addr.port}/auth/callback`,
              code_challenge: "b".repeat(43),
              code_challenge_method: "S256",
              state,
            }).toString();
            write({
              id,
              result: {
                type: "chatgpt",
                loginId: "login-browser",
                authUrl: authUrl.toString(),
              },
            });
          });
          return;
        }
        write({
          id,
          result: {
            type: "chatgpt",
            loginId: "login-browser",
            authUrl: "https://auth.openai.com/oauth/authorize?state=s",
          },
        });
        if (scenario === "complete") complete("login-browser");
        return;
      }
      if (params.type === "chatgptDeviceCode") {
        if (scenario === "deviceCodeDisabled" || scenario === "deviceCodeDisabledLoopback")
          return write({
            id,
            error: {
              code: -32603,
              message:
                "failed to request device code: device code login is not enabled for this Codex server. Use the browser login or verify the server URL.",
            },
          });
        write({
          id,
          result: {
            type: "chatgptDeviceCode",
            loginId: "login-device",
            verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
          },
        });
        if (scenario === "complete") complete("login-device");
        return;
      }
      if (params.type === "apiKey") {
        if (scenario === "rejectApiKey")
          return write({ id, error: { code: -32603, message: `bad key ${params.apiKey}` } });
        signedIn = true;
        return write({ id, result: { type: "apiKey" } });
      }
      return write({ id, error: { code: -32602, message: "unsupported login type" } });
    case "account/login/cancel":
      closeCallbackServer();
      return write({ id, result: { status: "canceled" } });
    case "account/logout":
      signedIn = false;
      return write({ id, result: {} });
    default:
      return write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
