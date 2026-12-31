import { assert, describe, it } from "@effect/vitest";

import type * as Electron from "electron";

import {
  installMainWindowRemoteRequestHeaderPolicy,
  stripDesktopOriginHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

type BeforeSendHeadersListener = (
  details: Electron.OnBeforeSendHeadersListenerDetails,
  callback: (response: Electron.BeforeSendResponse) => void,
) => void;
type CompletedListener = (details: Electron.OnCompletedListenerDetails) => void;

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

  it("sends a host's next preflight the other way after the host refuses one", () => {
    let beforeSendHeaders: BeforeSendHeadersListener | undefined;
    let completed: CompletedListener | undefined;
    const session = {
      webRequest: {
        onBeforeSendHeaders: (_filter: unknown, listener: BeforeSendHeadersListener) => {
          beforeSendHeaders = listener;
        },
        onCompleted: (_filter: unknown, listener: CompletedListener) => {
          completed = listener;
        },
        onErrorOccurred: () => {},
      },
    } as unknown as Pick<Electron.Session, "webRequest">;
    installMainWindowRemoteRequestHeaderPolicy(session, packagedPolicy);

    let nextId = 0;
    const preflight = (url: string, statusCode: number) => {
      const id = ++nextId;
      let sent: Electron.BeforeSendResponse | undefined;
      beforeSendHeaders?.(
        {
          id,
          url,
          method: "OPTIONS",
          webContentsId: 42,
          frame: { parent: null },
          requestHeaders: {
            Origin: "t3code://app",
            "Sec-Fetch-Site": "cross-site",
            "Access-Control-Request-Method": "POST",
          },
        } as unknown as Electron.OnBeforeSendHeadersListenerDetails,
        (response) => {
          sent = response;
        },
      );
      completed?.({ id, statusCode } as Electron.OnCompletedListenerDetails);
      return sent?.requestHeaders === undefined ? "kept Origin" : "stripped";
    };

    const url = "https://remote.example.com/api/auth/websocket-ticket/rpc";
    assert.equal(preflight(url, 401), "stripped");
    assert.equal(preflight(url, 200), "kept Origin");
    assert.equal(preflight(url, 200), "kept Origin");
    assert.equal(preflight("https://other.example.com/x", 200), "stripped");
    assert.equal(preflight(url, 403), "kept Origin");
    assert.equal(preflight(url, 200), "stripped");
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
});
