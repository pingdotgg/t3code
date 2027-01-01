import { assert, describe, it } from "@effect/vitest";

import {
  rewriteMainWindowRequestHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "cabricode://app",
  mainWebContentsId: 42,
  isDevelopment: false,
};

describe("RemoteRequestHeaders", () => {
  it.each(["https://remote.example.com/.well-known/t3/environment"])(
    "strips Origin and Sec-Fetch-* on outbound main-window %s requests",
    (url) => {
      const headers = rewriteMainWindowRequestHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "cabricode://app",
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
    const headers = rewriteMainWindowRequestHeaders(packagedPolicy, {
      url: "wss://remote.example.com/ws",
      webContentsId: 42,
      frame: null,
      requestHeaders: {
        origin: "cabricode://app",
        "Sec-Fetch-Site": "cross-site",
        Upgrade: "websocket",
      },
    });

    assert.deepEqual(headers, {
      Upgrade: "websocket",
    });
  });

  it("never touches sandboxed iframes (Origin: null), subframes, or other webContents", () => {
    assert.isUndefined(
      rewriteMainWindowRequestHeaders(packagedPolicy, {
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
      rewriteMainWindowRequestHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: {} },
        requestHeaders: {
          Origin: "cabricode://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      rewriteMainWindowRequestHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 99,
        frame: { parent: null },
        requestHeaders: {
          Origin: "cabricode://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      rewriteMainWindowRequestHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: undefined,
        frame: null,
        requestHeaders: {
          Origin: "cabricode://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      rewriteMainWindowRequestHeaders(packagedPolicy, {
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
