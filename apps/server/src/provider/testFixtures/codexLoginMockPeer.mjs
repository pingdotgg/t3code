// Mock `codex app-server` for Codex CLI sign-in tests. It ignores its arguments, appends each
// request to $T3_CODEX_LOGIN_LOG, writes its PID to $T3_CODEX_LOGIN_LOG.pid, and follows
// $T3_CODEX_LOGIN_SCENARIO: "complete" (default), "hang", "deviceCodeDisabled", "rejectApiKey",
// "redirect".
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeReadline from "node:readline";

const log = process.env.T3_CODEX_LOGIN_LOG;
const scenario = process.env.T3_CODEX_LOGIN_SCENARIO ?? "complete";
NodeFS.writeFileSync(`${log}.pid`, String(process.pid));

let signedIn = false;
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

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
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
        const start = (port) => {
          const authUrl = `https://auth.openai.com/oauth/authorize?state=s&redirect_uri=http://localhost:${port}/auth/callback`;
          write({ id, result: { type: "chatgpt", loginId: "login-browser", authUrl } });
        };
        if (scenario === "redirect") {
          const other = NodeHttp.createServer((_, res) => res.end("unexpected"))
            .listen(0, "127.0.0.1")
            .unref();
          const server = NodeHttp.createServer((req, res) => {
            const url = new URL(req.url, "http://localhost");
            if (url.pathname === "/success") {
              res.end("ok");
              server.close();
              return complete(null);
            }
            if (url.pathname !== "/auth/callback") return res.writeHead(404).end();
            const location =
              url.searchParams.get("code") === "external"
                ? `http://127.0.0.1:${other.address().port}/success`
                : "/success";
            res.writeHead(302, { location }).end();
          });
          return server.listen(0, "127.0.0.1", () => start(server.address().port)).unref();
        }
        start(1455);
        if (scenario === "complete") complete("login-browser");
        return;
      }
      if (params.type === "chatgptDeviceCode") {
        if (scenario === "deviceCodeDisabled")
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
      write({ id, result: { status: "canceled" } });
      return write({
        method: "account/login/completed",
        params: { loginId: params.loginId, success: false, error: "Login was not completed" },
      });
    case "account/logout":
      signedIn = false;
      return write({ id, result: {} });
    default:
      return write({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
