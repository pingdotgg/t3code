import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AnychatHttp from "./http.ts";

const SESSIONS: Readonly<Record<string, ReadonlyArray<AuthEnvironmentScope>>> = {
  "Bearer operator": [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  "Bearer viewer": [AuthOrchestrationReadScope],
};
const OPERATOR = { authorization: "Bearer operator" };
const CONFIGURED = {
  T3CODE_ANYCHAT_URL: "http://anychat.test/",
  T3CODE_ANYCHAT_TOKEN: "upstream-token",
  T3CODE_ANYCHAT_PROJECT: "t3",
};

interface Forwarded {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const serve = (
  environment: NodeJS.ProcessEnv,
  upstream: () => Response = () => Response.json({ ok: true }),
) => {
  const forwarded: Array<Forwarded> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : null;
      forwarded.push({ method: request.method, url: request.url, headers: request.headers, body });
      return HttpClientResponse.fromWeb(request, upstream());
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    AnychatHttp.layer.pipe(
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: (request) => {
            const ticket = new URL(request.url, "http://t3.test").searchParams.get("wsTicket");
            const scopes = SESSIONS[request.headers.authorization ?? ""];
            if (ticket === "media-ticket") {
              return Effect.succeed({
                sessionId: AuthSessionId.make("ticket"),
                subject: "ticket",
                method: "bearer-access-token",
                scopes: [AuthOrchestrationReadScope],
              });
            }
            return scopes === undefined
              ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError())
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes,
                });
          },
        }),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(Layer.succeed(HostProcess.Environment, environment)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  const request = (path: string, init?: RequestInit) =>
    handler(new Request(`http://t3.test${path}`, init));
  return { request, forwarded };
};

const MESSAGES = "/api/anychat/v1/projects/t3/threads/thread-1/messages";

describe("anychat status", () => {
  it("says whether Chat threads are on and names only the project", async () => {
    const on = serve(CONFIGURED);
    const response = await on.request("/api/anychat/status", { headers: OPERATOR });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true, project: "t3" });

    const off = serve({});
    expect(await (await off.request("/api/anychat/status", { headers: OPERATOR })).json()).toEqual({
      enabled: false,
      project: "",
    });
  });

  it("needs a session", async () => {
    const { request } = serve(CONFIGURED);
    expect((await request("/api/anychat/status")).status).toBe(401);
  });
});

describe("anychat proxy", () => {
  it("forwards a post with the upstream token and without the client's credentials", async () => {
    const { request, forwarded } = serve(CONFIGURED);
    const response = await request(MESSAGES, {
      method: "POST",
      headers: {
        ...OPERATOR,
        cookie: "t3_session=secret",
        origin: "http://t3.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "hi", session_id: "thread-1" }),
    });
    expect(response.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    const [sent] = forwarded;
    expect(sent?.method).toBe("POST");
    expect(sent?.url).toBe("http://anychat.test/v1/projects/t3/threads/thread-1/messages");
    expect(sent?.headers.authorization).toBe("Bearer upstream-token");
    expect(sent?.headers.cookie).toBeUndefined();
    expect(sent?.headers.origin).toBeUndefined();
    expect(JSON.parse(sent?.body ?? "")).toEqual({ text: "hi", session_id: "thread-1" });
  });

  it("drops the media ticket from the upstream query", async () => {
    const { request, forwarded } = serve(CONFIGURED);
    const response = await request(`${MESSAGES}?wsTicket=media-ticket&limit=5`);
    expect(response.status).toBe(200);
    expect(forwarded[0]?.url).toBe(
      "http://anychat.test/v1/projects/t3/threads/thread-1/messages?limit=5",
    );
  });

  it("needs operate scope to write and a session to read", async () => {
    const { request, forwarded } = serve(CONFIGURED);
    expect((await request(MESSAGES)).status).toBe(401);
    const write = await request(MESSAGES, {
      method: "POST",
      headers: { authorization: "Bearer viewer", "content-type": "application/json" },
      body: "{}",
    });
    expect(write.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  it.each(["text/plain", "application/jsonp"])(
    "refuses a write sent as %s",
    async (contentType) => {
      const { request, forwarded } = serve(CONFIGURED);
      const response = await request(MESSAGES, {
        method: "POST",
        headers: { ...OPERATOR, "content-type": contentType },
        body: "{}",
      });
      expect(response.status).toBe(415);
      expect(forwarded).toEqual([]);
    },
  );

  it("accepts JSON in any letter case with parameters", async () => {
    const { request, forwarded } = serve(CONFIGURED);
    const response = await request(MESSAGES, {
      method: "POST",
      headers: { ...OPERATOR, "content-type": "Application/JSON; charset=utf-8" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  it("refuses a chunked write over 1 MiB without reaching the upstream", async () => {
    const { request, forwarded } = serve(CONFIGURED);
    const chunk = new Uint8Array(256 * 1024).fill(0x20);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Far past the cap, so a reader without one would buffer it all.
        if (sent >= 64) return controller.close();
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const response = await request(MESSAGES, {
      method: "POST",
      headers: { ...OPERATOR, "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(64);
    expect(forwarded).toEqual([]);
  });

  it("leaves the upstream Content-Length out, since the body it measured may be compressed", async () => {
    const { request } = serve(
      CONFIGURED,
      () =>
        new Response("{}", {
          headers: { "content-type": "application/json", "content-length": "999" },
        }),
    );
    const response = await request(MESSAGES, { headers: OPERATOR });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).not.toBe("999");
    expect(await response.text()).toBe("{}");
  });

  it.each([
    "/api/anychat/v1/projects/other/threads/thread-1/messages",
    "/api/anychat/v1/projects/t3/threads/thread-1/unknown",
    "/api/anychat/v1/projects/t3/threads",
    "/api/anychat/v1/projects/t3/threads/%2E%2E/messages",
    "/api/anychat/v1/projects/t3/threads/thread-1/files/..%2F..%2Fsecret",
    "/api/anychat/v1/projects/t3/threads/thread-1/files/a%5Cb",
    "/api/anychat/v1/health",
  ])("answers 404 for %s without reaching the upstream", async (path) => {
    const { request, forwarded } = serve(CONFIGURED);
    expect((await request(path, { headers: OPERATOR })).status).toBe(404);
    expect(forwarded).toEqual([]);
  });

  it("answers 405 for a method the endpoint does not take", async () => {
    const { request, forwarded } = serve(CONFIGURED);
    const response = await request("/api/anychat/v1/projects/t3/threads/thread-1/events", {
      method: "POST",
      headers: { ...OPERATOR, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(405);
    expect(forwarded).toEqual([]);
  });

  it("answers 503 when no anychat server is configured", async () => {
    const { request, forwarded } = serve({});
    expect((await request(MESSAGES, { headers: OPERATOR })).status).toBe(503);
    expect(forwarded).toEqual([]);
  });

  it("serves files sandboxed", async () => {
    const { request } = serve(
      CONFIGURED,
      () =>
        new Response("<script>alert(1)</script>", {
          headers: { "content-type": "text/html", "set-cookie": "upstream=1" },
        }),
    );
    const response = await request(
      "/api/anychat/v1/projects/t3/threads/thread-1/files/page.html?wsTicket=media-ticket",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("streams events as they arrive", async () => {
    const encoder = new TextEncoder();
    let close = () => {};
    const { request } = serve(
      CONFIGURED,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: ready\ndata: {"busy":false}\n\n'));
              close = () => controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream; charset=utf-8" } },
        ),
    );
    const response = await request(
      "/api/anychat/v1/projects/t3/threads/thread-1/events?wsTicket=media-ticket",
    );
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const reader = response.body!.getReader();
    // The upstream stream is still open, so this chunk arrived unbuffered.
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('event: ready\ndata: {"busy":false}\n\n');
    close();
    await reader.cancel();
  });
});
