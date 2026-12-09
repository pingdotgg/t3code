import { assert, describe, it } from "@effect/vitest";

import {
  installMainWindowRemoteRequestHeaderPolicy,
  stripDesktopOriginHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "t3code://app",
  mainWebContentsId: 42,
  clerkFrontendApiHostname: "clerk.t3.codes",
  isDevelopment: false,
};

describe("RemoteRequestHeaders", () => {
  it.each(["https://remote.example.com/.well-known/t3/environment"])(
    "strips Origin and Sec-Fetch-* on outbound main-window %s requests",
    (url) => {
      const headers = stripDesktopOriginHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Dest": "empty",
          "sec-fetch-user": "?1",
          Authorization: "Bearer secret",
          DPoP: "proof-jwt",
        },
      });

      assert.deepEqual(headers, {
        Authorization: "Bearer secret",
        DPoP: "proof-jwt",
      });
    },
  );

  it("strips lowercase origin headers and allows null frames (WebSocket upgrades and workers)", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "wss://remote.example.com/ws",
      webContentsId: 42,
      frame: null,
      requestHeaders: {
        origin: "t3code://app",
        "Sec-Fetch-Site": "cross-site",
        Upgrade: "websocket",
      },
    });

    assert.deepEqual(headers, {
      Upgrade: "websocket",
    });
  });

  it("preserves headers for Clerk frontend API requests", () => {
    for (const url of ["https://clerk.t3.codes/v1/client", "https://CLERK.T3.CODES./v1/client"]) {
      const headers = stripDesktopOriginHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.isUndefined(headers);
    }
  });

  it("never touches sandboxed iframes (Origin: null), subframes, or other webContents", () => {
    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "null",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: {} },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 99,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: undefined,
        frame: null,
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );
  });

  it("adds a gateway route's sign-in to the app window's own requests and keeps its cookies out of the window", async () => {
    type Reply = Record<string, unknown>;
    type Listener = (details: Record<string, unknown>, callback: (reply: Reply) => void) => void;
    const listeners = new Map<string, Listener | null>();
    const register = (name: string) => (first: unknown, second?: Listener) =>
      void listeners.set(
        name,
        typeof first === "function" ? (first as Listener) : (second ?? null),
      );
    const events: Array<string> = [];
    const detach = installMainWindowRemoteRequestHeaderPolicy(
      {
        webRequest: {
          onBeforeSendHeaders: register("send"),
          onHeadersReceived: register("receive"),
          onErrorOccurred: register("error"),
        },
      } as never,
      packagedPolicy,
      {
        owns: (url) => URL.parse(url)?.hostname === "box.corp.example",
        cookieHeaderFor: async () => "session=abc",
        storeCookies: async (_url, setCookies) => void events.push(`stored ${setCookies.join()}`),
      },
    );
    const ask = (name: "send" | "receive", details: Record<string, unknown>) =>
      new Promise<Reply>((resolve) =>
        listeners.get(name)!({ id: 1, method: "GET", ...details }, resolve),
      );
    const fromApp = { webContentsId: 42, frame: null };
    const requestHeaders = { Origin: "t3code://app", cookie: "from=page", DPoP: "proof" };

    // A socket upgrade from the app's frame rides the profile, and nothing the page set does.
    assert.deepStrictEqual(
      await ask("send", { ...fromApp, url: "wss://box.corp.example/ws", requestHeaders }),
      { requestHeaders: { DPoP: "proof", Cookie: "session=abc" } },
    );
    // Another host, a subframe and a preview tab get no sign-in.
    for (const other of [
      { ...fromApp, url: "https://remote.example.com/api" },
      { webContentsId: 42, frame: { parent: {} }, url: "https://box.corp.example/api" },
      { webContentsId: 7, frame: null, url: "https://box.corp.example/api" },
    ]) {
      const reply = await ask("send", { ...other, requestHeaders });
      assert.notProperty((reply.requestHeaders as object | undefined) ?? {}, "Cookie");
    }

    // What the gateway sets is stored before the response is released, and never reaches the page.
    const reply = await ask("receive", {
      ...fromApp,
      url: "https://box.corp.example/api",
      statusCode: 200,
      responseHeaders: { "Set-Cookie": ["session=def"], "Access-Control-Allow-Origin": ["*"] },
    });
    events.push("released");
    assert.deepStrictEqual(reply, {
      responseHeaders: { "Access-Control-Allow-Origin": ["*"] },
    });
    assert.deepStrictEqual(events, ["stored session=def", "released"]);
    assert.deepStrictEqual(
      await ask("receive", {
        webContentsId: 7,
        frame: null,
        url: "https://box.corp.example/api",
        statusCode: 200,
        responseHeaders: { "Set-Cookie": ["session=def"] },
      }),
      {},
    );

    detach();
    assert.deepStrictEqual([...listeners.values()], [null, null, null]);
  });
});
