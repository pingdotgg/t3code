import { assert, describe, it } from "@effect/vitest";

import {
  rewriteMainWindowRequestHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

const ELECTRON_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code/0.1.18 Chrome/146.0.0.0 Electron/44.0.0 Safari/537.36";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "t3code://app",
  mainWebContentsId: 42,
  appVersion: "0.1.18",
  clerkFrontendApiHostname: "clerk.t3.codes",
  isDevelopment: false,
};

describe("RemoteRequestHeaders", () => {
  it.each(["https://remote.example.com/.well-known/t3/environment"])(
    "strips Origin and Sec-Fetch-* on outbound main-window %s requests without changing User-Agent",
    (url) => {
      const headers = rewriteMainWindowRequestHeaders(packagedPolicy, {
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
          "User-Agent": ELECTRON_USER_AGENT,
        },
      });

      assert.deepEqual(headers, {
        Authorization: "Bearer secret",
        DPoP: "proof-jwt",
        "User-Agent": ELECTRON_USER_AGENT,
      });
    },
  );

  it("strips lowercase origin headers and allows null frames (WebSocket upgrades and workers)", () => {
    const headers = rewriteMainWindowRequestHeaders(packagedPolicy, {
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

  it("identifies T3 Code in User-Agent while preserving Origin and Sec-Fetch-* for Clerk frontend API requests", () => {
    for (const url of ["https://clerk.t3.codes/v1/client", "https://CLERK.T3.CODES./v1/client"]) {
      const headers = rewriteMainWindowRequestHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
          "User-Agent": ELECTRON_USER_AGENT,
        },
      });
      assert.deepEqual(headers, {
        Origin: "t3code://app",
        "Sec-Fetch-Site": "cross-site",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 T3Code/0.1.18",
      });
    }
  });

  it("rewrites case-insensitive User-Agent on Clerk simple GET requests without an Origin header", () => {
    const headers = rewriteMainWindowRequestHeaders(packagedPolicy, {
      url: "https://clerk.t3.codes/v1/environment",
      webContentsId: 42,
      frame: { parent: null },
      requestHeaders: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) T3Code/0.1.18 Chrome/146.0.0.0 Electron/44.0.0 Safari/537.36",
      },
    });

    assert.deepEqual(headers, {
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Gecko/20100101 T3Code/0.1.18",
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
          "User-Agent": ELECTRON_USER_AGENT,
        },
      }),
    );

    for (const url of ["https://remote.example.com/api/test", "https://clerk.t3.codes/v1/client"]) {
      assert.isUndefined(
        rewriteMainWindowRequestHeaders(packagedPolicy, {
          url,
          webContentsId: 42,
          frame: { parent: {} },
          requestHeaders: {
            Origin: "t3code://app",
            "Sec-Fetch-Site": "cross-site",
            "User-Agent": ELECTRON_USER_AGENT,
          },
        }),
      );

      assert.isUndefined(
        rewriteMainWindowRequestHeaders(packagedPolicy, {
          url,
          webContentsId: 99,
          frame: { parent: null },
          requestHeaders: {
            Origin: "t3code://app",
            "Sec-Fetch-Site": "cross-site",
            "User-Agent": ELECTRON_USER_AGENT,
          },
        }),
      );

      assert.isUndefined(
        rewriteMainWindowRequestHeaders(packagedPolicy, {
          url,
          webContentsId: undefined,
          frame: null,
          requestHeaders: {
            Origin: "t3code://app",
            "Sec-Fetch-Site": "cross-site",
            "User-Agent": ELECTRON_USER_AGENT,
          },
        }),
      );
    }

    assert.isUndefined(
      rewriteMainWindowRequestHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          "Sec-Fetch-Site": "cross-site",
          "User-Agent": ELECTRON_USER_AGENT,
        },
      }),
    );
  });
});
