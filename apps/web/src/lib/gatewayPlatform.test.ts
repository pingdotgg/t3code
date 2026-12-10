import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { desktopGatewayPlatform } from "./gatewayPlatform";

type GatewayBridge = NonNullable<DesktopBridge["gateway"]>;
type HttpHandlers = Parameters<GatewayBridge["fetch"]>[1];
type SocketHandlers = Parameters<GatewayBridge["openSocket"]>[1];

/** The desktop host, as the page sees it: what it was asked, and a hand on each answer. */
function stubHost() {
  const http: Array<{
    readonly request: Parameters<GatewayBridge["fetch"]>[0];
    readonly handlers: HttpHandlers;
    acks: number;
    cancelled: boolean;
  }> = [];
  const awaited: Array<() => void> = [];
  const sockets: Array<{
    readonly request: Parameters<GatewayBridge["openSocket"]>[0];
    readonly handlers: SocketHandlers;
    readonly sent: Array<string | Uint8Array>;
    readonly closes: Array<readonly [number | undefined, string | undefined]>;
    acks: number;
  }> = [];
  const gateway = {
    begin: async () => "profile-1",
    present: async () => "returned" as const,
    discard: async () => undefined,
    list: async () => [],
    fetch: (request, handlers) => {
      const call = { request, handlers, acks: 0, cancelled: false };
      http.push(call);
      for (const settle of awaited.splice(0)) settle();
      return { ack: () => void (call.acks += 1), cancel: () => void (call.cancelled = true) };
    },
    openSocket: (request, handlers) => {
      const call = {
        request,
        handlers,
        sent: [] as Array<string | Uint8Array>,
        closes: [] as Array<readonly [number | undefined, string | undefined]>,
        acks: 0,
      };
      sockets.push(call);
      return {
        send: (data) => void call.sent.push(data),
        close: (code, reason) => void call.closes.push([code, reason]),
        ack: () => void (call.acks += 1),
      };
    },
  } satisfies GatewayBridge;
  vi.stubGlobal("window", { desktopBridge: { gateway } });
  /** The request the host was handed at `index`, once it has been. */
  const request = async (index: number) => {
    while (http[index] === undefined) await new Promise<void>((settle) => awaited.push(settle));
    return http[index];
  };
  return { http, request, sockets, platform: desktopGatewayPlatform()! };
}

const bytes = (text: string) => new TextEncoder().encode(text);

afterEach(() => vi.unstubAllGlobals());

describe("the desktop gateway platform", () => {
  it("is absent where there is no desktop host", () => {
    expect(desktopGatewayPlatform()).toBeUndefined();
  });

  it("hands a request to the host and streams its answer, asking for more only as it is read", async () => {
    const host = stubHost();
    const pending = host.platform.fetch("profile-1", "https://box.corp.example/api/projects", {
      method: "POST",
      headers: { authorization: "DPoP token" },
      body: "{}",
    });
    const call = await host.request(0);
    expect({ ...call.request, body: new TextDecoder().decode(call.request.body) }).toMatchObject({
      profileId: "profile-1",
      url: "https://box.corp.example/api/projects",
      method: "POST",
      body: "{}",
    });
    expect(call.request.headers).toContainEqual(["authorization", "DPoP token"]);

    call.handlers.onHead({
      status: 200,
      statusText: "OK",
      headers: [["content-type", "text/plain"]],
    });
    const response = await pending;
    expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/plain"]);

    // Nothing is acknowledged until it is read, so a reader that stops holds the host back.
    for (let sent = 0; sent < 20; sent += 1) call.handlers.onChunk(bytes("x"));
    expect(call.acks).toBe(0);
    call.handlers.onEnd();
    expect(await response.text()).toBe("x".repeat(20));
    expect(call.acks).toBe(20);
  });

  it("reports a redirect as its status, a failure as a failed fetch, and cancels on abort", async () => {
    const host = stubHost();
    const redirected = host.platform.fetch("profile-1", "https://box.corp.example/");
    (await host.request(0)).handlers.onHead({ status: 302, statusText: "", headers: [] });
    expect((await redirected).status).toBe(302);

    const failed = host.platform.fetch("profile-1", "https://box.corp.example/");
    (await host.request(1)).handlers.onError();
    await expect(failed).rejects.toBeInstanceOf(TypeError);

    const abort = new AbortController();
    const aborted = host.platform.fetch("profile-1", "https://box.corp.example/", {
      signal: abort.signal,
    });
    const sent = await host.request(2);
    abort.abort();
    expect(sent.cancelled).toBe(true);
    // The host answers a cancel by ending the request.
    sent.handlers.onError();
    await expect(aborted).rejects.toBe(abort.signal.reason);

    // Aborted after the host had sent everything: what is unread is still not read.
    const late = new AbortController();
    const finished = host.platform.fetch("profile-1", "https://box.corp.example/", {
      signal: late.signal,
    });
    const done = await host.request(3);
    done.handlers.onHead({ status: 200, statusText: "OK", headers: [] });
    done.handlers.onChunk(bytes("unread"));
    done.handlers.onEnd();
    const body = (await finished).body!.getReader();
    late.abort();
    await expect(body.read()).rejects.toBe(late.signal.reason);

    // Aborted before it left, a request never reaches the host.
    await expect(
      host.platform.fetch("profile-1", "https://box.corp.example/", { signal: abort.signal }),
    ).rejects.toBe(abort.signal.reason);
    expect(host.http).toHaveLength(4);
  });

  it("relays a socket, and holds what a paused reader is not ready for", () => {
    const host = stubHost();
    const socket = host.platform.openWebSocket(
      "profile-1",
      "wss://box.corp.example/ws",
      "v1",
    ) as ReturnType<typeof host.platform.openWebSocket> & {
      pause(): void;
      resume(): void;
    };
    const call = host.sockets[0]!;
    expect(call.request).toEqual({
      profileId: "profile-1",
      url: "wss://box.corp.example/ws",
      protocols: ["v1"],
    });
    const events: Array<unknown> = [];
    socket.addEventListener("open", () => events.push("open"));
    socket.addEventListener("message", (event) => events.push(event.data));
    socket.addEventListener("error", () => events.push("error"));
    socket.addEventListener("close", (event) => events.push(["close", event.code, event.reason]));

    call.handlers.onOpen("v1");
    call.handlers.onMessage("one");
    expect([socket.readyState, events, call.acks]).toEqual([1, ["open", "one"], 1]);

    // Paused: nothing is delivered or acknowledged, which is what pauses the socket on the host.
    socket.pause();
    call.handlers.onMessage("two");
    call.handlers.onMessage(Uint8Array.of(3));
    expect([events.length, call.acks]).toEqual([2, 1]);
    socket.resume();
    expect([events.slice(2), call.acks]).toEqual([["two", Uint8Array.of(3)], 3]);

    // A close behind held messages waits for them: what was sent before it is still read.
    const ending = host.platform.openWebSocket(
      "profile-1",
      "wss://box.corp.example/ws",
    ) as typeof socket;
    const last: Array<unknown> = [];
    ending.addEventListener("message", (event) => last.push(event.data));
    ending.addEventListener("close", (event) => last.push(["close", event.code]));
    host.sockets[1]!.handlers.onOpen("");
    ending.pause();
    host.sockets[1]!.handlers.onMessage("last words");
    host.sockets[1]!.handlers.onClose(1000, "");
    expect(last).toEqual([]);
    ending.resume();
    expect(last).toEqual(["last words", ["close", 1000]]);

    socket.send("ping");
    socket.close(1000, "done");
    expect([call.sent, call.closes]).toEqual([["ping"], [[1000, "done"]]]);
    call.handlers.onClose(1000, "done");
    expect([socket.readyState, events.at(-1)]).toEqual([3, ["close", 1000, "done"]]);

    // A socket the gateway refused never opened: it fails, as a browser's does, then closes.
    const refused = host.platform.openWebSocket("profile-1", "wss://box.corp.example/ws");
    const refusal: Array<string> = [];
    refused.addEventListener("error", () => refusal.push("error"));
    refused.addEventListener("close", () => refusal.push("close"));
    host.sockets[2]!.handlers.onClose(1006, "");
    expect(refusal).toEqual(["error", "close"]);
  });
});
