import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeEvents from "node:events";
import { beforeEach, vi } from "vite-plus/test";

const { fromPartition, sessions } = vi.hoisted(() => ({
  fromPartition: vi.fn(),
  sessions: new Map<
    string,
    {
      readonly clearCache: ReturnType<typeof vi.fn>;
      readonly clearStorageData: ReturnType<typeof vi.fn>;
      readonly closeAllConnections: ReturnType<typeof vi.fn>;
      readonly storagePath: string | null;
      readonly getUserAgent: ReturnType<typeof vi.fn<() => string>>;
      readonly setPermissionRequestHandler: ReturnType<typeof vi.fn>;
      readonly setPermissionCheckHandler: ReturnType<typeof vi.fn>;
      readonly setUserAgent: ReturnType<typeof vi.fn>;
      readonly getSpellCheckerLanguages: ReturnType<typeof vi.fn<() => string[]>>;
      readonly availableSpellCheckerLanguages: string[];
      readonly setSpellCheckerLanguages: ReturnType<typeof vi.fn>;
      readonly webRequest: { readonly onBeforeSendHeaders: ReturnType<typeof vi.fn> };
    }
  >(),
}));

const storage = vi.hoisted(() => ({ root: "" }));

const { fromWebContents } = vi.hoisted(() => ({
  fromWebContents: vi.fn<(webContents: unknown) => unknown>(() => null),
}));

const { appListeners } = vi.hoisted(() => ({
  appListeners: new Map<string, (...args: unknown[]) => void>(),
}));

const { getMediaAccessStatus, askForMediaAccess } = vi.hoisted(() => ({
  getMediaAccessStatus: vi.fn<(device: string) => string>(() => "granted"),
  askForMediaAccess: vi.fn<(device: string) => Promise<boolean>>(() => Promise.resolve(true)),
}));

const electronApp = vi.hoisted(() => ({
  userAgentFallback: "",
  preferredSystemLanguages: [] as string[],
}));
const defaultSession = vi.hoisted(() => ({ setUserAgent: vi.fn() }));

vi.mock("electron", () => ({
  app: {
    get userAgentFallback() {
      return electronApp.userAgentFallback;
    },
    set userAgentFallback(value: string) {
      electronApp.userAgentFallback = value;
    },
    on: (eventName: string, listener: (...args: unknown[]) => void) => {
      appListeners.set(eventName, listener);
    },
    removeListener: (eventName: string) => {
      appListeners.delete(eventName);
    },
    getPreferredSystemLanguages: () => electronApp.preferredSystemLanguages,
  },
  BrowserWindow: { fromWebContents },
  session: {
    defaultSession,
    fromPartition,
  },
  systemPreferences: { getMediaAccessStatus, askForMediaAccess },
}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as BrowserSession from "./BrowserSession.ts";

const { showMessageBox, showErrorBox } = vi.hoisted(() => ({
  showMessageBox: vi.fn<
    (
      options: Electron.MessageBoxOptions,
      owner?: Electron.BrowserWindow,
    ) => number | Promise<number>
  >(() => 1),
  showErrorBox: vi.fn<(title: string, content: string) => void>(),
}));
const layerDialog = Layer.succeed(ElectronDialog.ElectronDialog, {
  pickFolder: () => Effect.die("unused"),
  pickFiles: () => Effect.die("unused"),
  showMessageBox: (options, owner) =>
    Effect.promise(async () => ({
      response: await showMessageBox(options, owner),
      checkboxChecked: false,
    })),
  showErrorBox: (title, content) => Effect.sync(() => showErrorBox(title, content)),
});
const layer = BrowserSession.layer.pipe(
  Layer.provide(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerDialog, ElectronApp.layer),
  ),
);

const layerDarwin = BrowserSession.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      layerDialog,
      ElectronApp.layer,
      Layer.succeed(HostProcess.Platform, "darwin"),
    ),
  ),
);

const selfSignedCertificate = {
  fingerprint: "sha256/self-signed",
  subjectName: "localhost",
  issuerName: "localhost",
  validStart: 1_735_776_000,
  validExpiry: 1_807_056_000,
} as Electron.Certificate;

/** Raises Electron's `certificate-error` for a preview guest in `browserSession`. */
const certificateError = (
  browserSession: unknown,
  input: {
    readonly url: string;
    readonly certificate?: Electron.Certificate;
    readonly isMainFrame?: boolean;
  },
) => {
  const listener = appListeners.get("certificate-error");
  assert.isDefined(listener, "preview sessions should handle certificate errors");
  const guest = Object.assign(new NodeEvents.EventEmitter(), {
    session: browserSession,
    hostWebContents: null,
    isDestroyed: () => false,
  });
  const event = { preventDefault: vi.fn() };
  const decision = Deferred.makeUnsafe<boolean>();
  const callback = vi.fn((trusted: boolean) => {
    Deferred.doneUnsafe(decision, Effect.succeed(trusted));
  });
  listener(
    event,
    guest,
    input.url,
    "net::ERR_CERT_AUTHORITY_INVALID",
    input.certificate ?? selfSignedCertificate,
    callback,
    input.isMainFrame ?? true,
  );
  return { guest, event, callback, trusted: Deferred.await(decision) };
};

/** Answers the certificate prompt with its "Trust…" button. */
const trustCertificateButton = (options: Electron.MessageBoxOptions): number => {
  const index = (options.buttons ?? []).findIndex((label) => label.startsWith("Trust"));
  assert.notStrictEqual(index, -1, "the certificate prompt should offer to trust");
  return index;
};

describe("BrowserSession", () => {
  beforeEach(() => {
    sessions.clear();
    appListeners.clear();
    storage.root = "";
    showErrorBox.mockReset();
    fromPartition.mockReset();
    fromPartition.mockImplementation((partition: string) => {
      const browserSession = {
        clearCache: vi.fn(() => Promise.resolve()),
        clearStorageData: vi.fn(() => Promise.resolve()),
        closeAllConnections: vi.fn(() => Promise.resolve()),
        // Like Electron, only a `persist:` partition has storage on disk.
        storagePath:
          storage.root !== "" && partition.startsWith("persist:")
            ? `${storage.root}/Partitions/${partition}`
            : null,
        getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/0.0.27"),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        setUserAgent: vi.fn(),
        // Like Electron, a new session starts on the packaged en-US dictionary.
        getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
        availableSpellCheckerLanguages: ["de-DE", "en-GB", "en-US", "fr-FR"],
        setSpellCheckerLanguages: vi.fn(),
        webRequest: { onBeforeSendHeaders: vi.fn() },
      };
      sessions.set(partition, browserSession);
      return browserSession;
    });
  });

  it.effect("derives deterministic partitions and memoizes sessions", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;

      const partition = yield* browserSessions.getPartition("scope-a");
      const first = yield* browserSessions.getSession("scope-a");
      const second = yield* browserSessions.getSession("scope-a");

      assert.strictEqual(partition, "persist:t3code-preview-f051bb2c68cb7b2fe969");
      assert.strictEqual(first, second);
      assert.strictEqual(fromPartition.mock.calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps scopes that differ only by a lone surrogate in separate partitions", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;

      const loneSurrogate = yield* browserSessions.getPartition("p\ud800");
      const replacementChar = yield* browserSessions.getPartition("p\ufffd");
      assert.notStrictEqual(loneSurrogate, replacementChar);

      const literal = yield* browserSessions.getPartition("p\\ud800");
      assert.notStrictEqual(literal, loneSurrogate);

      assert.strictEqual(
        yield* browserSessions.getPartition("scope-a"),
        "persist:t3code-preview-f051bb2c68cb7b2fe969",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps legacy defaults disjoint from nondefault profile partitions", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;

      const legacyDefault = yield* browserSessions.getPartition("a::b");
      const nondefaultProfile = yield* browserSessions.getPartition("a::b", true, "profile");

      assert.strictEqual(legacyDefault, "persist:t3code-preview-78f0be89237d77f7a70e");
      assert.strictEqual(nondefaultProfile, "persist:t3code-preview-profile-78f0be89237d77f7a70e");
      assert.notStrictEqual(nondefaultProfile, legacyDefault);
      assert.isTrue(browserSessions.isPartition(legacyDefault));
      assert.isTrue(browserSessions.isPartition(nondefaultProfile));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("spellchecks preview pages in the OS languages off macOS, like the app window", () =>
    Effect.gen(function* () {
      electronApp.preferredSystemLanguages = ["en-GB", "de-DE"];
      const browserSessions = yield* BrowserSession.BrowserSession;
      yield* browserSessions.getSession("scope-a");
      yield* browserSessions.getSession("scope-b", false);
      assert.strictEqual(sessions.size, 2);
      for (const browserSession of sessions.values()) {
        assert.deepStrictEqual(browserSession.setSpellCheckerLanguages.mock.calls, [
          [["en-GB", "de-DE"]],
        ]);
      }
    }).pipe(
      Effect.provide(
        BrowserSession.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerDialog,
              ElectronApp.layer,
              Layer.succeed(HostProcess.Platform, "linux"),
            ),
          ),
        ),
      ),
      Effect.ensuring(Effect.sync(() => (electronApp.preferredSystemLanguages = []))),
    ),
  );

  it.effect("leaves preview spellcheck to macOS's own checker", () =>
    Effect.gen(function* () {
      electronApp.preferredSystemLanguages = ["en-GB"];
      const browserSessions = yield* BrowserSession.BrowserSession;
      yield* browserSessions.getSession("scope-a");
      for (const browserSession of sessions.values()) {
        assert.strictEqual(browserSession.setSpellCheckerLanguages.mock.calls.length, 0);
      }
    }).pipe(
      Effect.provide(layerDarwin),
      Effect.ensuring(Effect.sync(() => (electronApp.preferredSystemLanguages = []))),
    ),
  );

  it.effect("presents preview sessions and their workers as Chrome, not Electron", () =>
    Effect.gen(function* () {
      const nativeUserAgent =
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code(Alpha)/0.0.33 Chrome/146.0.7680.216 Electron/41.5.0 Safari/537.36";
      const chromeUserAgent = BrowserSession.chromeUserAgent(
        nativeUserAgent,
        process.versions.chrome ?? "",
      );
      electronApp.userAgentFallback = nativeUserAgent;
      defaultSession.setUserAgent.mockReset();
      fromPartition.mockReset();
      fromPartition.mockImplementation((partition: string) => {
        // Like Electron, a new session starts from the app-wide fallback.
        const userAgent = electronApp.userAgentFallback;
        const browserSession = {
          clearCache: vi.fn(() => Promise.resolve()),
          clearStorageData: vi.fn(() => Promise.resolve()),
          closeAllConnections: vi.fn(() => Promise.resolve()),
          storagePath: null,
          getUserAgent: vi.fn(() => userAgent),
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setUserAgent: vi.fn(),
          getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
          availableSpellCheckerLanguages: ["en-US"],
          setSpellCheckerLanguages: vi.fn(),
          webRequest: { onBeforeSendHeaders: vi.fn() },
        };
        sessions.set(partition, browserSession);
        return browserSession;
      });

      const browserSessions = yield* BrowserSession.BrowserSession;
      yield* browserSessions.getSession("scope-a");
      yield* browserSessions.getSession("scope-b", false);

      // Workers read only the fallback; a session override alone leaves them on Electron's.
      assert.strictEqual(electronApp.userAgentFallback, chromeUserAgent);
      // The app window keeps the identity it had, once, before any preview session exists.
      assert.deepStrictEqual(defaultSession.setUserAgent.mock.calls, [[nativeUserAgent]]);
      for (const browserSession of sessions.values()) {
        assert.strictEqual(browserSession.getUserAgent(), chromeUserAgent);
        assert.strictEqual(browserSession.setUserAgent.mock.calls.length, 0);
        const [, listener] = browserSession.webRequest.onBeforeSendHeaders.mock.calls[0] ?? [];
        let response: unknown;
        listener(
          {
            url: "https://teams.microsoft.com/v2/",
            resourceType: "xhr",
            requestHeaders: { "User-Agent": chromeUserAgent },
          },
          (next: unknown) => {
            response = next;
          },
        );
        assert.deepStrictEqual(response, {});
      }
    }).pipe(Effect.provide(layer)),
  );

  it("drops only the app and Electron tokens, as Chrome's reduced User-Agent", () => {
    for (const [native, chrome] of [
      [
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code(Dev)/0.0 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
      ],
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) T3CodeNightly/0.1.8-nightly.20261104.4179 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
      ],
      [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) T3CodeBeta/0.1.9 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
      ],
    ] as const) {
      assert.strictEqual(BrowserSession.chromeUserAgent(native, "152.0.7977.169"), chrome);
      assert.strictEqual(BrowserSession.chromeUserAgent(chrome, "152.0.7977.169"), chrome);
    }
  });

  it.effect("adds the renderer's client hints to secure navigations, which Electron omits", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const [, listener] =
        sessions.get(partition)?.webRequest.onBeforeSendHeaders.mock.calls[0] ?? [];
      const send = (url: string, resourceType: string, requestHeaders: Record<string, string>) => {
        let response: { requestHeaders?: Record<string, string> } | undefined;
        listener({ url, resourceType, requestHeaders }, (next: typeof response) => {
          response = next;
        });
        return response;
      };
      const hints = BrowserSession.lowEntropyClientHints(
        process.versions.chrome ?? "",
        yield* HostProcess.Platform,
      );

      for (const [url, resourceType] of [
        ["https://example.com/login", "mainFrame"],
        ["http://localhost:3000/", "subFrame"],
        ["http://127.0.0.1:3000/", "mainFrame"],
      ] as const) {
        assert.deepStrictEqual(send(url, resourceType, { Accept: "text/html" }), {
          requestHeaders: { Accept: "text/html", ...hints },
        });
      }
      // Chromium sends no hints to insecure origins, and subresources already carry the renderer's own.
      assert.deepStrictEqual(send("http://example.com/", "mainFrame", {}), {});
      assert.deepStrictEqual(send("https://example.com/api", "xhr", {}), {});
      assert.deepStrictEqual(
        send("https://example.com/", "mainFrame", { "Sec-CH-UA": '"Chromium";v="1"' }),
        {},
      );
    }).pipe(Effect.provide(layer)),
  );

  it("builds the client hints Electron 44's renderer sends", () => {
    assert.deepStrictEqual(BrowserSession.lowEntropyClientHints("152.0.7977.169", "linux"), {
      "sec-ch-ua": '"Not?A_Brand";v="24", "Chromium";v="152"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Linux"',
    });
    assert.strictEqual(
      BrowserSession.lowEntropyClientHints("152.0.7977.169", "darwin")["sec-ch-ua-platform"],
      '"macOS"',
    );
  });

  it.effect("grants preview permissions through both the request and check handlers", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");

      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);

      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      assert.isFunction(checkHandler);

      const requestAllows = (permission: string): boolean => {
        let granted: boolean | undefined;
        requestHandler(null, permission, (value: boolean) => {
          granted = value;
        });
        assert.isDefined(granted);
        return granted;
      };

      for (const permission of [
        "clipboard-sanitized-write",
        "fullscreen",
        "pointerLock",
        "loopback-network",
      ]) {
        assert.isTrue(requestAllows(permission), `request handler should allow ${permission}`);
        assert.isTrue(
          checkHandler(null, permission) as boolean,
          `check handler should allow ${permission}`,
        );
      }

      // `clipboard-write` is not a real Electron permission — the async write API
      // uses `clipboard-sanitized-write` — so the stale name must not be granted,
      // and unrelated permissions stay denied.
      for (const permission of [
        "clipboard-write",
        "notifications",
        "midi",
        "local-network",
        "local-network-access",
      ]) {
        assert.isFalse(requestAllows(permission), `request handler should deny ${permission}`);
        assert.isFalse(
          checkHandler(null, permission) as boolean,
          `check handler should deny ${permission}`,
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("opens custom-scheme links externally only after the user confirms", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const requestHandler =
        sessions.get(partition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);

      const request = (externalURL: string) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(
            null,
            "openExternal",
            (granted: boolean) => resume(Effect.succeed(granted)),
            { externalURL },
          );
        });

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1);
      assert.isTrue(yield* request("slack://open?team=T1"));
      assert.isFalse(yield* request("zoommtg://zoom.us/join"));
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x"]) {
        assert.isFalse(yield* request(url), `${url} must never open externally`);
      }
      assert.strictEqual(showMessageBox.mock.calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      permission: "clipboard-read",
      description: "see text and images copied to the clipboard",
    },
    { permission: "geolocation", description: "know your location" },
  ])("asks once per origin before granting $permission", ({ permission, description }) =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);
      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      assert.isFunction(checkHandler);

      const requestPermission = (requestingUrl: string) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, permission, (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl,
            isMainFrame: true,
          });
        });
      const checkPermission = (origin: string): boolean =>
        checkHandler(null, permission, origin, {}) as boolean;

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1);

      assert.isFalse(checkPermission("https://allowed.test"));
      assert.isTrue(yield* requestPermission("https://allowed.test/page"));
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
      assert.strictEqual(
        showMessageBox.mock.calls[0]?.[0].message,
        `https://allowed.test wants to ${description}`,
      );
      assert.deepStrictEqual(showMessageBox.mock.calls[0]?.[0].buttons, ["Allow", "Block"]);
      // Enter must not accept a prompt the page raised while the user was typing.
      assert.strictEqual(showMessageBox.mock.calls[0]?.[0].defaultId, 1);

      assert.isTrue(yield* requestPermission("https://allowed.test/other"));
      assert.isTrue(checkPermission("https://allowed.test"));

      assert.isFalse(yield* requestPermission("https://blocked.test/"));
      assert.isFalse(yield* requestPermission("https://blocked.test/again"));
      assert.isFalse(checkPermission("https://blocked.test"));
      assert.isTrue(checkPermission("https://allowed.test"));
      assert.strictEqual(showMessageBox.mock.calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks once per origin and device before a page uses the camera", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);
      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];

      const requestMedia = (requestingUrl: string, mediaTypes: ReadonlyArray<string>) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, "media", (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl,
            securityOrigin: requestingUrl,
            mediaTypes,
            isMainFrame: true,
          });
        });
      const checkMedia = (origin: string, mediaType: string): boolean =>
        checkHandler(null, "media", origin, { mediaType }) as boolean;

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1).mockReturnValueOnce(1);
      getMediaAccessStatus.mockReturnValue("granted");

      assert.isFalse(checkMedia("https://allowed.test", "video"));
      assert.isTrue(yield* requestMedia("https://allowed.test/scan", ["video"]));
      assert.strictEqual(
        showMessageBox.mock.calls[0]?.[0].message,
        "https://allowed.test wants to use your camera",
      );
      assert.isTrue(yield* requestMedia("https://allowed.test/again", ["video"]));
      assert.isTrue(checkMedia("https://allowed.test", "video"));
      assert.isFalse(checkMedia("https://allowed.test", "audio"));
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      assert.isFalse(yield* requestMedia("https://blocked.test/", ["video", "audio"]));
      assert.isFalse(yield* requestMedia("https://blocked.test/", ["audio"]));
      assert.isFalse(checkMedia("https://blocked.test", "video"));
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      assert.isFalse(yield* requestMedia("https://allowed.test/", ["video", "audio"]));
      assert.strictEqual(
        showMessageBox.mock.calls[2]?.[0].message,
        "https://allowed.test wants to use your microphone",
      );
      assert.isTrue(yield* requestMedia("https://allowed.test/", ["video"]));
      assert.isTrue(checkMedia("https://allowed.test", "video"));
      assert.isFalse(yield* requestMedia("https://allowed.test/", []));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks macOS for the device after the user allows a page", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const requestHandler =
        sessions.get(partition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      const requestMedia = (requestingUrl: string, mediaTypes: ReadonlyArray<string>) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, "media", (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl,
            securityOrigin: requestingUrl,
            mediaTypes,
            isMainFrame: true,
          });
        });

      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(0);
      askForMediaAccess.mockReset();
      askForMediaAccess.mockResolvedValue(true);
      getMediaAccessStatus.mockReset();
      getMediaAccessStatus.mockReturnValue("not-determined");

      // A device macOS has not decided yet: ask the OS, which adds T3 Code to Privacy & Security.
      assert.isTrue(yield* requestMedia("https://first.test/", ["video"]));
      assert.deepStrictEqual(askForMediaAccess.mock.calls, [["camera"]]);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // macOS denied one of two devices: the page gets nothing and the user learns where to fix it.
      askForMediaAccess.mockReset();
      getMediaAccessStatus.mockImplementation((device) =>
        device === "camera" ? "not-determined" : "denied",
      );
      const recoveryShown = yield* Deferred.make<void>();
      const recoveryAnswer = Promise.withResolvers<number>();
      showMessageBox.mockImplementation((options) => {
        if (options.message.startsWith("macOS blocked")) {
          Deferred.doneUnsafe(recoveryShown, Effect.void);
          return recoveryAnswer.promise;
        }
        return 0;
      });
      assert.isFalse(yield* requestMedia("https://second.test/", ["video", "audio"]));
      assert.strictEqual(askForMediaAccess.mock.calls.length, 0);
      yield* Deferred.await(recoveryShown);
      assert.strictEqual(showMessageBox.mock.calls.length, 3);
      assert.strictEqual(
        showMessageBox.mock.calls[1]?.[0].message,
        "https://second.test wants to use your camera and microphone",
      );
      // Only the microphone is blocked, so the message does not send the user looking for Camera.
      assert.strictEqual(
        showMessageBox.mock.calls[2]?.[0].message,
        "macOS blocked T3 Code from using your microphone",
      );
      assert.isFalse(yield* requestMedia("https://second.test/", ["video", "audio"]));
      assert.strictEqual(showMessageBox.mock.calls.length, 3);
      recoveryAnswer.resolve(0);
      const checkHandler = sessions.get(partition)?.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFalse(checkHandler(null, "media", "https://second.test", { mediaType: "audio" }));
      getMediaAccessStatus.mockReturnValue("granted");
      assert.isTrue(checkHandler(null, "media", "https://second.test", { mediaType: "audio" }));
    }).pipe(Effect.provide(layerDarwin)),
  );

  it.effect("names both devices when macOS blocks both", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const requestHandler =
        sessions.get(partition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);

      askForMediaAccess.mockReset();
      getMediaAccessStatus.mockReset();
      getMediaAccessStatus.mockReturnValue("denied");
      const recoveryShown = yield* Deferred.make<string>();
      showMessageBox.mockReset();
      showMessageBox.mockImplementation((options) => {
        if (options.message.startsWith("macOS blocked")) {
          Deferred.doneUnsafe(recoveryShown, Effect.succeed(options.message));
        }
        return 0;
      });

      const granted = yield* Effect.callback<boolean>((resume) => {
        requestHandler(null, "media", (value: boolean) => resume(Effect.succeed(value)), {
          requestingUrl: "https://both.test/",
          mediaTypes: ["video", "audio"],
          isMainFrame: true,
        });
      });
      assert.isFalse(granted);
      assert.strictEqual(askForMediaAccess.mock.calls.length, 0);
      assert.strictEqual(
        yield* Deferred.await(recoveryShown),
        "macOS blocked T3 Code from using your camera and microphone",
      );
    }).pipe(Effect.provide(layerDarwin)),
  );

  it.effect("forgets camera answers when the profile's cookies are cleared", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);
      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
      const requestCamera = () =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, "media", (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl: "https://page.test/",
            mediaTypes: ["video"],
            isMainFrame: true,
          });
        });
      const checkCamera = (): boolean =>
        checkHandler(null, "media", "https://page.test", { mediaType: "video" }) as boolean;

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(1).mockReturnValueOnce(0).mockReturnValueOnce(1);
      getMediaAccessStatus.mockReset();
      getMediaAccessStatus.mockReturnValue("granted");

      assert.isFalse(yield* requestCamera());
      assert.isFalse(yield* requestCamera());
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // Clearing lets the user reconsider a block...
      yield* browserSessions.clearCookies([partition]);
      assert.isTrue(yield* requestCamera());
      assert.isTrue(checkCamera());
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      // ...and revokes an approval, including one cleared outside clearCookies.
      yield* browserSessions.cookiesCleared(browserSession as unknown as Electron.Session);
      assert.isFalse(checkCamera());
      assert.isFalse(yield* requestCamera());
      assert.strictEqual(showMessageBox.mock.calls.length, 3);

      yield* browserSessions.clearCookies([partition]);
      showMessageBox.mockReturnValue(0);
      assert.isTrue(yield* requestCamera());
      yield* browserSessions.getSession("scope-b");
      const otherPartition = yield* browserSessions.getPartition("scope-b");
      const otherRequest =
        sessions.get(otherPartition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      const otherCheck = sessions.get(otherPartition)?.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isTrue(
        yield* Effect.callback<boolean>((resume) => {
          otherRequest(null, "media", (value: boolean) => resume(Effect.succeed(value)), {
            requestingUrl: "https://page.test/",
            mediaTypes: ["video"],
            isMainFrame: true,
          });
        }),
      );
      browserSession.clearStorageData.mockRejectedValueOnce(new Error("clear failed"));
      const pendingClear = Promise.withResolvers<void>();
      sessions
        .get(otherPartition)
        ?.clearStorageData.mockImplementationOnce(() => pendingClear.promise);
      const cleared = yield* Effect.result(browserSessions.clearCookies());
      assert.strictEqual(cleared._tag, "Failure");
      assert.isFalse(checkCamera());
      assert.isFalse(otherCheck(null, "media", "https://page.test", { mediaType: "video" }));
      pendingClear.resolve();
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([{ permission: "clipboard-read" }, { permission: "geolocation" }])(
    "forgets $permission answers when the profile's cookies are cleared",
    ({ permission }) =>
      Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const partition = yield* browserSessions.getPartition("scope-a");
        yield* browserSessions.getSession("scope-a");
        const browserSession = sessions.get(partition);
        assert.isDefined(browserSession);
        const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
        const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
        const request = () =>
          Effect.callback<boolean>((resume) => {
            requestHandler(
              null,
              permission,
              (granted: boolean) => resume(Effect.succeed(granted)),
              {
                requestingUrl: "https://page.test/",
                isMainFrame: true,
              },
            );
          });
        const check = (): boolean =>
          checkHandler(null, permission, "https://page.test", {}) as boolean;

        showMessageBox.mockReset();
        showMessageBox.mockReturnValueOnce(1).mockReturnValueOnce(0).mockReturnValueOnce(1);

        assert.isFalse(yield* request());
        assert.isFalse(yield* request());
        assert.strictEqual(showMessageBox.mock.calls.length, 1);

        // Clearing lets the user reconsider a block...
        yield* browserSessions.clearCookies([partition]);
        assert.isTrue(yield* request());
        assert.isTrue(check());
        assert.strictEqual(showMessageBox.mock.calls.length, 2);

        // ...and revokes an approval, including one cleared outside clearCookies.
        yield* browserSessions.cookiesCleared(browserSession as unknown as Electron.Session);
        assert.isFalse(check());
        assert.isFalse(yield* request());
        assert.strictEqual(showMessageBox.mock.calls.length, 3);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a reset while a camera prompt is open neither grants nor remembers", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const requestHandler =
        sessions.get(partition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = sessions.get(partition)?.setPermissionCheckHandler.mock.calls[0]?.[0];
      const guest = Object.assign(new NodeEvents.EventEmitter(), {
        hostWebContents: null,
        isDestroyed: vi.fn<() => boolean>(() => false),
      });
      const requestCamera = () => {
        const granted = Deferred.makeUnsafe<boolean>();
        requestHandler(
          guest,
          "media",
          (value: boolean) => Deferred.doneUnsafe(granted, Effect.succeed(value)),
          { requestingUrl: "https://page.test/", mediaTypes: ["video"], isMainFrame: true },
        );
        return Deferred.await(granted);
      };
      const checkCamera = (): boolean =>
        checkHandler(null, "media", "https://page.test", { mediaType: "video" }) as boolean;

      // The user answers Allow only after cookies were cleared.
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<number>();
      showMessageBox.mockReset();
      showMessageBox.mockImplementationOnce(() => {
        Deferred.doneUnsafe(asked, Effect.void);
        return answer.promise;
      });
      getMediaAccessStatus.mockReset();
      getMediaAccessStatus.mockReturnValue("not-determined");
      askForMediaAccess.mockReset();
      askForMediaAccess.mockResolvedValue(true);

      const pending = yield* Effect.forkChild(requestCamera());
      yield* Deferred.await(asked);
      yield* browserSessions.clearCookies([partition]);
      answer.resolve(0);
      assert.isFalse(yield* Fiber.join(pending));
      // With macOS allowing the camera, only a stored stale Allow could make this check pass.
      getMediaAccessStatus.mockReturnValue("granted");
      assert.isFalse(checkCamera());
      getMediaAccessStatus.mockReturnValue("not-determined");
      assert.strictEqual(askForMediaAccess.mock.calls.length, 0);

      // The macOS check is still running when cookies are cleared.
      const systemAsked = yield* Deferred.make<void>();
      const systemAnswer = Promise.withResolvers<boolean>();
      showMessageBox.mockReturnValue(0);
      askForMediaAccess.mockImplementationOnce(() => {
        Deferred.doneUnsafe(systemAsked, Effect.void);
        return systemAnswer.promise;
      });
      const pendingSystem = yield* Effect.forkChild(requestCamera());
      yield* Deferred.await(systemAsked);
      yield* browserSessions.clearCookies([partition]);
      systemAnswer.resolve(true);
      assert.isFalse(yield* Fiber.join(pendingSystem));
      assert.isFalse(checkCamera());

      const tabPromptShown = yield* Deferred.make<void>();
      const tabAnswer = Promise.withResolvers<number>();
      showMessageBox.mockImplementationOnce(() => {
        Deferred.doneUnsafe(tabPromptShown, Effect.void);
        return tabAnswer.promise;
      });
      const pendingTab = yield* Effect.forkChild(requestCamera());
      yield* Deferred.await(tabPromptShown);
      const promptSignal = showMessageBox.mock.lastCall?.[0].signal;
      guest.isDestroyed.mockReturnValue(true);
      guest.emit("destroyed");
      assert.isTrue(promptSignal?.aborted);
      tabAnswer.resolve(0);
      assert.isFalse(yield* Fiber.join(pendingTab));
      assert.isFalse(checkCamera());
      assert.strictEqual(askForMediaAccess.mock.calls.length, 1);
    }).pipe(Effect.provide(layerDarwin)),
  );

  it.effect("clears a partition whose session has not been opened yet", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-untouched");

      assert.isUndefined(sessions.get(partition));
      yield* browserSessions.clearCookies([partition]);
      assert.isUndefined(sessions.get(partition));

      yield* browserSessions.getSession("scope-untouched");
      const other = yield* browserSessions.getSession("scope-other");
      yield* browserSessions.clearCookies([partition]);

      const created = sessions.get(partition);
      assert.isDefined(created);
      assert.strictEqual(created.clearStorageData.mock.calls.length, 1);
      assert.deepStrictEqual(created.clearStorageData.mock.calls[0]?.[0], {
        storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage"],
      });
      assert.strictEqual(vi.mocked(other.clearStorageData).mock.calls.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("cuts a long certificate name without splitting an emoji", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);

      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      const longName = `${"a".repeat(119)}\u{1F600} dev certificate`;
      const prompt = certificateError(browserSession, {
        url: "https://localhost:18443/",
        certificate: { ...selfSignedCertificate, subjectName: longName },
      });
      assert.isFalse(yield* prompt.trusted);
      const detail = showMessageBox.mock.calls[0]?.[0].detail ?? "";
      const issuedTo = detail.split("\n").find((line) => line.startsWith("Issued to: "));
      assert.strictEqual(issuedTo, `Issued to: ${"a".repeat(119)}…`);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks before trusting an untrusted certificate and remembers the approval", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);

      showMessageBox.mockReset();
      showMessageBox.mockImplementation(trustCertificateButton);
      const first = certificateError(browserSession, { url: "https://localhost:18443/" });
      assert.strictEqual(first.event.preventDefault.mock.calls.length, 1);
      assert.isTrue(yield* first.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // The approval covers this origin, port, and certificate in this profile.
      const again = certificateError(browserSession, { url: "https://localhost:18443/other" });
      assert.isTrue(yield* again.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
      // Its sockets reach the same TLS endpoint, and cannot ask on their own.
      const socket = certificateError(browserSession, {
        url: "wss://localhost:18443/hmr",
        isMainFrame: false,
      });
      assert.isTrue(yield* socket.trusted);
      const otherSocket = certificateError(browserSession, {
        url: "wss://localhost:18444/hmr",
        isMainFrame: false,
      });
      assert.isFalse(yield* otherSocket.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      const otherPort = certificateError(browserSession, { url: "https://localhost:18444/" });
      assert.isFalse(yield* otherPort.trusted);
      const renewed = certificateError(browserSession, {
        url: "https://localhost:18443/",
        certificate: { ...selfSignedCertificate, fingerprint: "sha256/renewed" },
      });
      assert.isFalse(yield* renewed.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      // A Session that is not a preview profile keeps Electron's denial.
      const appSession = certificateError({}, { url: "https://localhost:18443/" });
      assert.strictEqual(appSession.event.preventDefault.mock.calls.length, 0);
      assert.strictEqual(appSession.callback.mock.calls.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("revokes certificate approvals when cookies are cleared, not the cache", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      const url = "https://localhost:18443/";

      showMessageBox.mockReset();
      showMessageBox.mockImplementation(trustCertificateButton);
      assert.isTrue(yield* certificateError(browserSession, { url }).trusted);

      yield* browserSessions.clearCache([partition]);
      assert.isTrue(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // A failed storage clear still forgets the approvals the user asked to clear.
      browserSession!.clearStorageData.mockRejectedValueOnce(new Error("disk busy"));
      const failure = yield* browserSessions.clearCookies([partition]).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "BrowserSessionStorageClearError");
      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      assert.isFalse(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("remembers approvals across restarts, but not incognito ones", () =>
    Effect.gen(function* () {
      storage.root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const url = "https://localhost:18443/";
      const approve = Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const persistent = yield* browserSessions.getPartition("scope-a");
        const incognito = yield* browserSessions.getPartition("scope-a", false);
        yield* browserSessions.getSession("scope-a");
        yield* browserSessions.getSession("scope-a", false);
        showMessageBox.mockReset();
        showMessageBox.mockImplementation(trustCertificateButton);
        assert.isTrue(yield* certificateError(sessions.get(persistent), { url }).trusted);
        assert.isTrue(yield* certificateError(sessions.get(incognito), { url }).trusted);
        return { persistent, incognito };
      });
      const { persistent, incognito } = yield* approve.pipe(Effect.provide(layer));

      // A restarted app gets fresh Session objects and reads approvals from disk.
      sessions.clear();
      appListeners.clear();
      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        yield* browserSessions.getSession("scope-a");
        yield* browserSessions.getSession("scope-a", false);
        showMessageBox.mockReset();
        showMessageBox.mockReturnValue(1);
        assert.isTrue(yield* certificateError(sessions.get(persistent), { url }).trusted);
        assert.strictEqual(showMessageBox.mock.calls.length, 0);
        assert.isFalse(yield* certificateError(sessions.get(incognito), { url }).trusted);
        assert.strictEqual(showMessageBox.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("an answer to a prompt opened before cookies were cleared does not trust", () =>
    Effect.gen(function* () {
      storage.root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      const url = "https://localhost:18443/";

      const asked = yield* Deferred.make<void>();
      let answer = () => {};
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      showMessageBox.mockReset();
      showMessageBox.mockImplementation((options) => {
        Deferred.doneUnsafe(asked, Effect.void);
        return answered.then(() => trustCertificateButton(options));
      });
      const pending = certificateError(browserSession, { url });
      yield* Deferred.await(asked);
      yield* browserSessions.clearCookies([partition]);
      answer();
      assert.isFalse(yield* pending.trusted);

      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      assert.isFalse(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
      assert.isFalse(
        yield* (yield* FileSystem.FileSystem).exists(
          `${browserSession!.storagePath}/t3code-certificate-approvals.json`,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer))),
  );

  it.effect("a tab that closes or navigates away dismisses its certificate prompt", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      const url = "https://localhost:18443/";

      for (const leave of [
        (guest: NodeEvents.EventEmitter) =>
          guest.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }),
        (guest: NodeEvents.EventEmitter) => guest.emit("destroyed"),
      ]) {
        showMessageBox.mockReset();
        // Answering "Trust" as the tab leaves must not approve the certificate.
        showMessageBox.mockImplementation(
          (options) =>
            new Promise((resolve) =>
              options.signal?.addEventListener("abort", () =>
                resolve(trustCertificateButton(options)),
              ),
            ),
        );
        const pending = certificateError(browserSession, { url });
        pending.guest.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
        leave(pending.guest);
        assert.isFalse(yield* pending.trusted);
        assert.strictEqual(showMessageBox.mock.calls.length, 1);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not trust a certificate whose approval cannot be saved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // A file where the profile directory should be makes every write fail.
      const root = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${root}/Partitions`, "");
      storage.root = root;
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      const url = "https://localhost:18443/";

      showMessageBox.mockReset();
      showMessageBox.mockImplementation(trustCertificateButton);
      assert.isFalse(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showErrorBox.mock.calls.length, 1);
      // Nothing was trusted for this run either, so the next visit asks again.
      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      assert.isFalse(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer))),
  );

  it.effect("clearing cookies deletes a saved approval even when none are loaded", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      storage.root = yield* fileSystem.makeTempDirectoryScoped();
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      // What a clear whose removal failed leaves behind: memory forgot, the file did not.
      const file = `${browserSession!.storagePath}/t3code-certificate-approvals.json`;
      yield* fileSystem.makeDirectory(browserSession!.storagePath!, { recursive: true });
      yield* fileSystem.writeFileString(
        file,
        JSON.stringify([
          {
            origin: "https://localhost:18443",
            fingerprint: selfSignedCertificate.fingerprint,
            error: "net::ERR_CERT_AUTHORITY_INVALID",
          },
        ]),
      );

      yield* browserSessions.clearCookies([partition]);
      assert.isFalse(yield* fileSystem.exists(file));
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer))),
  );
});
