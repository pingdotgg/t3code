import * as Sink from "effect/Sink";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as AcpErrors from "effect-acp/errors";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  type AntigravityProfile,
  acquireAntigravityRuntimeTemp,
  antigravityTokenFileNames,
  antigravityUsageEnvironment,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  antigravityLoginResponse,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  makeAntigravityLoginProfiles,
  resolveAntigravityInstanceDirectories,
} from "./antigravityAuthSupport.ts";

const authorizationUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?response_type=code" +
  "&client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A46353%2F" +
  "&state=test-opaque-state&code_challenge=test-challenge&code_challenge_method=S256";
const authLine = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`;
const encode = (text: string) => new TextEncoder().encode(text);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("Antigravity process environment", () => {
  it.effect("retries a runtime directory still locked by Windows after exit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const removed = yield* Deferred.make<void>();
      let attempts = 0;
      const locked = FileSystem.FileSystem.of({
        ...fs,
        remove: (file, options) =>
          Effect.suspend(() => {
            if (++attempts > 2) {
              return fs
                .remove(file, options)
                .pipe(Effect.tap(() => Deferred.succeed(removed, undefined)));
            }
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: file,
              }),
            );
          }),
      });
      const directory = yield* acquireAntigravityRuntimeTemp(root).pipe(
        Effect.provideService(FileSystem.FileSystem, locked),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.scoped,
      );
      yield* TestClock.adjust("250 millis");
      yield* Deferred.await(removed);
      expect(yield* fs.exists(directory)).toBe(false);
      expect(attempts).toBe(3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/t3/userdata/providers/antigravity/profile",
    acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
    tempDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp/tmp",
    browserCommand: "managed-browser-helper",
  };

  it("runs `agy acp` with an isolated profile without changing the base environment", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "do-not-use-api-billing",
      google_api_key: "case-insensitive-api-key",
      GOOGLE_CLOUD_PROJECT: "do-not-use-project",
      GOOGLE_CLOUD_LOCATION: "do-not-use-location",
      GOOGLE_APPLICATION_CREDENTIALS: "/credentials.json",
      GOOGLE_CLOUD_QUOTA_PROJECT: "do-not-use-quota-project",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      AGY_ACP_CCPA_PROJECT: "do-not-use-consumer-project",
      AGY_ACP_ENABLE_OAUTH: "1",
      GEMINI_HOME: "/shared-gemini-home",
      gemini_home: "/alias-shared-home",
      AGY_ACP_FORCE_FILE_STORAGE: "0",
      agy_cli_force_file_token_storage: "false",
      agy_cli_disable_auto_update: "0",
      BROWSER: "open-real-browser",
      browser: "another-real-browser",
      PYTHONUNBUFFERED: "0",
      ELECTRON_RUN_AS_NODE: "0",
      CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_50144_ZUJNJELFHHXPBIRT",
      chrome_crashpad_pipe_name: "\\\\.\\pipe\\crashpad_stale_alias",
      CUSTOM_SETTING: "keep-this",
    };
    const original = { ...baseEnv };
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: "/project",
      baseEnv,
    });

    expect(baseEnv).toEqual(original);
    expect(spawn).toEqual({
      command: "/usr/bin/agy",
      args: ["acp", "--gemini-dir", profile.geminiHome, "--app-data-dir", "antigravity-acp"],
      cwd: "/project",
      extendEnv: false,
      env: {
        HOME: "/home/developer",
        PATH: "/usr/bin",
        CUSTOM_SETTING: "keep-this",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        GEMINI_HOME: profile.geminiHome,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: profile.browserCommand,
        PYTHONUNBUFFERED: "1",
        ELECTRON_RUN_AS_NODE: "1",
        TMPDIR: profile.tempDirectory,
      },
    });
  });

  it("passes only the configured method's credential and keeps the GCP pair out of the environment", () => {
    const baseEnv = { PATH: "/usr/bin", GOOGLE_API_KEY: "ambient-key" };
    const spawnFor = (auth: AntigravityAuthConfig) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy" },
        profile,
        cwd: "/project",
        baseEnv,
        auth,
      }).env ?? {};

    const geminiKey = spawnFor({
      authMethod: "gemini-api-key",
      apiKey: "gemini-secret",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(geminiKey.GEMINI_API_KEY).toBe("gemini-secret");
    expect(geminiKey.GOOGLE_API_KEY).toBeUndefined();
    expect(geminiKey.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    const vertexKey = spawnFor({
      authMethod: "agent-platform",
      apiKey: "vertex-secret",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(vertexKey.GOOGLE_API_KEY).toBe("vertex-secret");
    expect(vertexKey.GEMINI_API_KEY).toBeUndefined();

    const business = spawnFor({
      authMethod: "oauth-business",
      apiKey: "ignored",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(business.GEMINI_API_KEY).toBeUndefined();
    expect(business.GOOGLE_API_KEY).toBeUndefined();

    // Only the Google account method has the `--login` sign-in that works without the keyring.
    for (const env of [geminiKey, vertexKey, business]) {
      expect(env.SSH_CONNECTION).toBeUndefined();
      expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
    }
    expect(
      spawnFor({ authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" })
        .SSH_CONNECTION,
    ).toBe("127.0.0.1 0 127.0.0.1 0");
  });

  it("isolates TEMP and TMP to the profile directory on Windows", () => {
    const windowsProfile: AntigravityProfile = {
      platform: "win32",
      geminiHome: "C:\\state\\providers\\antigravity\\profile",
      acpDirectory: "C:\\state\\providers\\antigravity\\profile\\antigravity-acp",
      tempDirectory: "C:\\state\\providers\\antigravity\\profile\\antigravity-acp\\tmp",
      browserCommand: "managed-browser-helper",
    };
    const input = {
      installation: { executablePath: "C:\\release\\agy.exe" },
      profile: windowsProfile,
      cwd: "C:\\project",
      baseEnv: { PATH: "C:\\Windows\\system32", TEMP: "C:\\Users\\user\\AppData\\Local\\Temp" },
    };
    const shared = buildAntigravityAcpSpawnInput(input);
    expect(shared.env?.TEMP).toBe(windowsProfile.tempDirectory);
    expect(shared.env?.TMP).toBe(windowsProfile.tempDirectory);
    const perRun = buildAntigravityAcpSpawnInput({
      ...input,
      runtimeTempDirectory: `${windowsProfile.tempDirectory}\\run-1`,
    });
    expect(perRun.env?.TEMP).toBe(`${windowsProfile.tempDirectory}\\run-1`);
    expect(perRun.env?.TMP).toBe(`${windowsProfile.tempDirectory}\\run-1`);
    const usage = antigravityUsageEnvironment(
      { ...input.baseEnv, Tmp: "ambient", TMPDIR: "ambient" },
      windowsProfile.geminiHome,
      undefined,
      "win32",
      `${windowsProfile.tempDirectory}\\run-2`,
    );
    expect(usage).toMatchObject({
      TEMP: `${windowsProfile.tempDirectory}\\run-2`,
      TMP: `${windowsProfile.tempDirectory}\\run-2`,
    });
    expect(usage).not.toHaveProperty("Tmp");
    expect(usage).not.toHaveProperty("TMPDIR");
  });

  it.effect(
    "publishes only the selected native profile and keeps the old credential isolated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(yield* fs.makeTempDirectoryScoped(), "profile");
        const id = ProviderInstanceId.make("test");
        const profiles = yield* makeAntigravityLoginProfiles(root, id);
        const token = (home: string) => path.join(home, "antigravity-acp", "acp_token.json");
        const abandoned = yield* Effect.scoped(
          profiles
            .stage("00000000-0000-4000-8000-000000000001")
            .pipe(Effect.map((profile) => profile.home)),
        );
        expect(yield* fs.exists(abandoned)).toBe(false);
        const staged = yield* profiles.stage("00000000-0000-4000-8000-000000000002");
        yield* fs.writeFileString(token(root), "old");
        expect((yield* staged.persist.pipe(Effect.flip)).operation).toBe("save");
        expect(yield* fs.readFileString(token(root))).toBe("old");
        yield* fs.writeFileString(token(staged.home), "new");
        expect((yield* makeAntigravityLoginProfiles(root, id)).active).toBe(root);
        yield* staged.persist;
        expect((yield* makeAntigravityLoginProfiles(root, id)).active).toBe(staged.home);
        expect(profiles.active).toBe(root);
        expect(yield* fs.readFileString(token(root))).toBe("old");
        yield* staged.activate(true);
        expect(yield* fs.readFileString(token(profiles.active))).toBe("new");
        expect(yield* fs.exists(token(root))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["oauth-personal", "oauth-business"] as const)(
    "saves a %s sign-in the 1.5.25 runtime stores in its unified token file",
    (authMethod) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(yield* fs.makeTempDirectoryScoped(), "profile");
        const legacyName = antigravityTokenFileNames(authMethod)[1];
        // A stored credential settles the sign-in before the file the runtime no longer writes.
        const legacyFaults = FileSystem.FileSystem.of({
          ...fs,
          stat: (file) =>
            path.basename(file) === legacyName
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: file,
                  }),
                )
              : fs.stat(file),
        });
        const profiles = yield* makeAntigravityLoginProfiles(
          root,
          ProviderInstanceId.make("unified-test"),
          authMethod,
        ).pipe(Effect.provideService(FileSystem.FileSystem, legacyFaults));
        const unified = (home: string) =>
          path.join(home, "antigravity-acp", "antigravity-oauth-token");
        const legacy = path.join(root, "antigravity-acp", legacyName);
        yield* fs.makeDirectory(path.join(root, "antigravity-acp"), { recursive: true });
        yield* fs.writeFileString(legacy, "old-legacy");
        yield* fs.writeFileString(unified(root), "old-unified");
        const staged = yield* profiles.stage("00000000-0000-4000-8000-000000000004");
        yield* fs.writeFileString(unified(staged.home), "new");
        yield* staged.persist;
        yield* staged.activate(true);
        expect(profiles.active).toBe(staged.home);
        expect(yield* fs.readFileString(unified(profiles.active))).toBe("new");
        expect(yield* fs.exists(unified(root))).toBe(false);
        expect(yield* fs.exists(legacy)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses acp_business_token.json for Gemini Enterprise login profiles before runtime 1.5.25",
    () =>
      Effect.gen(function* () {
        expect(antigravityTokenFileNames("oauth-personal")).toEqual([
          "antigravity-oauth-token",
          "acp_token.json",
        ]);
        expect(antigravityTokenFileNames("oauth-business")).toEqual([
          "antigravity-oauth-token",
          "acp_business_token.json",
        ]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(yield* fs.makeTempDirectoryScoped(), "enterprise-profile");
        const id = ProviderInstanceId.make("enterprise-test");
        const profiles = yield* makeAntigravityLoginProfiles(root, id, "oauth-business");
        const businessToken = (home: string) =>
          path.join(home, "antigravity-acp", "acp_business_token.json");
        const personalToken = (home: string) =>
          path.join(home, "antigravity-acp", "acp_token.json");
        const staged = yield* profiles.stage("00000000-0000-4000-8000-000000000003");
        yield* fs.makeDirectory(path.join(root, "antigravity-acp"), { recursive: true });
        yield* fs.writeFileString(businessToken(root), "old-enterprise");
        // Writing only personal acp_token.json must not satisfy oauth-business persistence.
        yield* fs.writeFileString(personalToken(staged.home), "wrong-method");
        expect((yield* staged.persist.pipe(Effect.flip)).operation).toBe("save");
        yield* fs.writeFileString(businessToken(staged.home), "new-enterprise");
        yield* staged.persist;
        yield* staged.activate(true);
        expect(yield* fs.readFileString(businessToken(profiles.active))).toBe("new-enterprise");
        expect(yield* fs.exists(businessToken(root))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells a sign-in the runtime stored elsewhere from one that could not be written", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(yield* fs.makeTempDirectoryScoped(), "profile");
      const id = ProviderInstanceId.make("save-test");
      // Injected, since Windows retries a rename the OS refuses and the test clock never moves.
      const selectorFaults = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          path.basename(to) === "active-login"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: to,
                }),
              )
            : fs.rename(from, to),
      });
      const profiles = yield* makeAntigravityLoginProfiles(root, id).pipe(
        Effect.provideService(FileSystem.FileSystem, selectorFaults),
      );
      const elsewhere = yield* profiles.stage("00000000-0000-4000-8000-000000000005");
      yield* fs.writeFileString(path.join(elsewhere.home, "antigravity-acp", "renamed"), "secret");
      const missing = yield* elsewhere.persist.pipe(Effect.flip);
      expect(missing.detail).toBe(
        "Antigravity finished sign-in but did not save it where T3.CodeShip reads it. Update T3.CodeShip, then sign in again.",
      );
      expect(String(missing.cause)).toContain("antigravity-oauth-token");
      expect(String(missing.cause)).toContain("renamed");
      expect(String(missing.cause)).not.toContain("secret");

      const unwritable = yield* profiles.stage("00000000-0000-4000-8000-000000000006");
      yield* fs.writeFileString(
        path.join(unwritable.home, "antigravity-acp", "antigravity-oauth-token"),
        "new",
      );
      const failed = yield* unwritable.persist.pipe(Effect.flip);
      expect(failed.detail).toBe(
        "Could not save the Antigravity sign-in. Check free disk space and folder permissions, then try again.",
      );
      expect(failed.cause).toBeDefined();

      const invalid = yield* profiles.stage("not-a-flow-id").pipe(Effect.flip);
      expect(invalid.operation).toBe("start");
      expect(invalid.cause).toBeDefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["oauth-personal", ["antigravity-oauth-token", "acp_token.json"]],
    ["oauth-business", ["antigravity-oauth-token", "acp_business_token.json"]],
    ["gemini-api-key", []],
  ] as const)("sign-out of %s removes only that method's saved sign-ins", ([authMethod, removed]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(yield* fs.makeTempDirectoryScoped(), "profile");
      const acp = path.join(root, "antigravity-acp");
      const names = ["antigravity-oauth-token", "acp_token.json", "acp_business_token.json"];
      yield* fs.makeDirectory(acp, { recursive: true });
      for (const name of names) yield* fs.writeFileString(path.join(acp, name), "token");
      const profiles = yield* makeAntigravityLoginProfiles(
        root,
        ProviderInstanceId.make("sign-out-test"),
        authMethod,
      );
      yield* profiles.removeSignIn;
      expect((yield* fs.readDirectory(acp)).toSorted()).toEqual(
        names.filter((name) => !(removed as ReadonlyArray<string>).includes(name)).toSorted(),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps accounts separate even when instance IDs differ only by case", () =>
    Effect.gen(function* () {
      const first = yield* resolveAntigravityInstanceDirectories(
        "/userdata",
        ProviderInstanceId.make("antigravity"),
      );
      const second = yield* resolveAntigravityInstanceDirectories(
        "/userdata",
        ProviderInstanceId.make("Antigravity"),
      );
      expect(first.profile).toBe(
        "/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
      );
      expect(first.profile.toLowerCase()).not.toBe(second.profile.toLowerCase());
      expect(first.runtimeTemp.toLowerCase()).not.toBe(second.runtimeTemp.toLowerCase());
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerPosix))),
  );

  it.effect("keeps the unpacked Windows runtime under MAX_PATH for long user names", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      // Deepest member of the official agy_acp_server_1.1.1 windows-x86_64 bundle.
      const deepestMember =
        "google3\\cloud\\developer_experience\\antigravity_extensions\\acp_server\\_private__agy_acp_server_bin.lazy_imports_info.json";
      const directories = yield* resolveAntigravityInstanceDirectories(
        "C:\\Users\\a-twenty-char-person\\.t3\\userdata",
        ProviderInstanceId.make("antigravity"),
      );
      const extracted = (tempDirectory: string) =>
        path.join(tempDirectory, "run-AbC123", "_MEI000012ab2", deepestMember);
      // MAX_PATH is 260 including the terminating NUL.
      expect(extracted(directories.runtimeTemp).length).toBeLessThan(260);
      expect(
        extracted(path.join(directories.profile, "antigravity-acp", "tmp")).length,
      ).toBeGreaterThanOrEqual(260);
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerWin32))),
  );
});

describe("Antigravity authorization URL", () => {
  it.effect(
    "rejects other origins, ambiguous state, and non-loopback redirects without retaining them",
    () =>
      Effect.gen(function* () {
        const invalidUrls = [
          authorizationUrl.replace("https:", "http:"),
          authorizationUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          authorizationUrl.replace("accounts.google.com", "secret@accounts.google.com"),
          authorizationUrl.replace("/o/oauth2/v2/auth", "/another-path"),
          `${authorizationUrl}#secret-fragment`,
          `${authorizationUrl}&state=another-state`,
          authorizationUrl.replace("test-opaque-state", ""),
          authorizationUrl.replace("test-opaque-state", "opaque%0astate"),
          authorizationUrl.replace("127.0.0.1", "localhost"),
          authorizationUrl.replace("127.0.0.1", "169.254.169.254"),
          authorizationUrl.replace("46353", "80"),
          authorizationUrl.replace("46353", "70000"),
          authorizationUrl.replace("46353%2F", "46353%2Fother"),
          authorizationUrl.replace("response_type=code", "response_type=token"),
          "not a URL containing secret-code",
        ];
        for (const invalidUrl of invalidUrls) {
          const result = yield* parseAntigravityAuthorizationUrl(invalidUrl).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isSuccess(result)) continue;
          expect(result.failure._tag).toBe("AcpTransportError");
          expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
          expect(encodeUnknownJson(result.failure)).not.toContain("secret-code");
          expect(encodeUnknownJson(result.failure)).not.toContain(invalidUrl);
        }
      }),
  );
});

describe("Antigravity code sign-in", () => {
  const loginUrl =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=login-state";

  it.effect("accepts the agy CLI's link and only a code or page URL for that sign-in", () =>
    Effect.gen(function* () {
      const pending = yield* parseAntigravityAuthorizationUrl(loginUrl, "code");
      expect(pending.redirectUri).toBe("https://antigravity.google/oauth-callback");
      for (const other of [
        loginUrl.replace("antigravity.google", "antigravity.google.example.invalid"),
        loginUrl.replace("/o/oauth2/auth", "/o/oauth2/v2/auth"),
      ]) {
        expect(
          Result.isFailure(
            yield* parseAntigravityAuthorizationUrl(other, "code").pipe(Effect.result),
          ),
        ).toBe(true);
      }
      expect(
        Result.isFailure(yield* parseAntigravityAuthorizationUrl(loginUrl).pipe(Effect.result)),
      ).toBe(true);

      const page = "https://antigravity.google/oauth-callback?state=login-state&code=4%2F0Ab-c";
      expect(antigravityLoginResponse(pending, " 4/0Ab-code_1.x~ ")).toBe("4/0Ab-code_1.x~");
      expect(antigravityLoginResponse(pending, page)).toBe(page);
      for (const invalid of [
        "",
        "4/0Ab code",
        "4/0Ab\nsecond line",
        page.replace("login-state", "other-state"),
        page.replace("antigravity.google", "evil.example"),
        page.replace("&code=4%2F0Ab-c", ""),
        `${page}&code=again`,
      ]) {
        expect(antigravityLoginResponse(pending, invalid)).toBeUndefined();
      }
    }),
  );
});

describe("Antigravity sign-in errors", () => {
  it("recognizes native auth-required errors and the blocked-login transport error", () => {
    expect(isAntigravitySignInRequiredError(AcpErrors.AcpRequestError.authRequired())).toBe(true);
    // The 1.5 CLI's `authenticate` answer when it has no sign-in and no display to open a browser on.
    expect(
      isAntigravitySignInRequiredError(
        AcpErrors.AcpRequestError.internalError(
          "No browser is available here (no graphical display is available to open a browser). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.",
        ),
      ),
    ).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        new AcpErrors.AcpTransportError({
          detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
          cause: undefined,
        }),
      ),
    ).toBe(true);
  });

  it("does not treat other failures or arbitrary text as missing authentication", () => {
    const otherErrors = [
      new AcpErrors.AcpTransportError({ detail: "The process stopped.", cause: undefined }),
      AcpErrors.AcpRequestError.internalError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      new Error(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      { detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE },
      ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      undefined,
    ];
    for (const error of otherErrors) expect(isAntigravitySignInRequiredError(error)).toBe(false);
  });
});

describe("Antigravity stdout compatibility", () => {
  it.effect(
    "handles fragmented login lines between JSON messages without changing protocol bytes",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const jsonBefore = '{"jsonrpc":"2.0","id":1,"result":{}}\r\n';
        const jsonAfter = '{"jsonrpc":"2.0","id":2,"result":{"text":"café"}}\n';
        const chunks = [
          encode(`${jsonBefore}${ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(0, 7)}`),
          encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(7)),
          encode(authorizationUrl.slice(0, 40)),
          encode(`${authorizationUrl.slice(40)}\r`),
          encode(`\n${jsonAfter}`),
        ];
        const result = yield* makeAntigravityStdoutTransform({
          onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
        })(Stream.fromIterable(chunks)).pipe(Stream.decodeText(), Stream.mkString);
        expect(result).toBe(`${jsonBefore}${jsonAfter}`);
        expect(urls).toEqual([authorizationUrl]);
      }),
  );

  it.effect("ends normal work with a safe sign-in error instead of waiting for OAuth", () =>
    Effect.gen(function* () {
      const result = yield* makeAntigravityStdoutTransform()(Stream.make(encode(authLine))).pipe(
        Stream.runDrain,
        Effect.result,
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({
        _tag: "AcpTransportError",
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      });
      expect(encodeUnknownJson(result.failure)).not.toContain(authorizationUrl);
      expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
    }),
  );

  it.effect("preserves typed errors from the flow owner", () =>
    Effect.gen(function* () {
      const failure = new AcpErrors.AcpTransportError({
        detail: "This sign-in flow has expired.",
        cause: undefined,
      });
      const result = yield* makeAntigravityStdoutTransform({
        onAuthorizationUrl: () => Effect.fail(failure),
      })(Stream.make(encode(authLine))).pipe(Stream.runDrain, Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toBe(failure);
    }),
  );

  it.effect("does not suppress malformed protocol data or similar login messages", () =>
    Effect.gen(function* () {
      const unrelated = [
        "this is not JSON\n",
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX.toLowerCase()}${authorizationUrl}\n`,
        ` ${authLine}`,
      ];
      for (const line of unrelated) {
        const transform = makeAntigravityStdoutTransform();
        const output = yield* transform(Stream.make(encode(line))).pipe(
          Stream.decodeText(),
          Stream.mkString,
        );
        expect(output).toBe(line);
        const decoded = yield* transform(Stream.make(encode(line))).pipe(
          Stream.pipeThroughChannel(Ndjson.decode()),
          Stream.runDrain,
          Effect.result,
        );
        expect(Result.isFailure(decoded)).toBe(true);
      }
    }),
  );

  it.effect("bounds unfinished protocol lines", () =>
    Effect.gen(function* () {
      const result = yield* makeAntigravityStdoutTransform()(
        Stream.make(new Uint8Array(16 * 1024 * 1024), encode("x")),
      ).pipe(Stream.runDrain, Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({
        _tag: "AcpTransportError",
        detail: "Antigravity sent a protocol line that is too large.",
      });
    }),
  );
});

describe("Antigravity stderr compatibility", () => {
  it.effect("forwards fragmented native sign-in URLs from runtime 1.1.1", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const line = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\r\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });
      yield* handleStderr(`native log\n${line.slice(0, 40)}`);
      yield* handleStderr(line.slice(40, 90));
      yield* handleStderr(`${line.slice(90)}another native log\n`);
      expect(urls).toEqual([authorizationUrl]);
    }),
  );

  it.effect("rejects interactive sign-in during normal work", () =>
    Effect.gen(function* () {
      const handleStderr = makeAntigravityStderrHandler();
      const error = yield* handleStderr(
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`,
      ).pipe(Effect.flip);
      expect(isAntigravitySignInRequiredError(error)).toBe(true);
    }),
  );

  it.effect("forwards an accepted browser-helper URL larger than 8 KiB", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const longAuthorizationUrl = `${authorizationUrl}&scope=${"a".repeat(9_000)}`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      expect(longAuthorizationUrl.length).toBeGreaterThan(8_192);
      yield* handleStderr(
        `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(longAuthorizationUrl)}\n`,
      );

      expect(urls).toEqual([longAuthorizationUrl]);
    }),
  );

  it.effect("forwards a fragmented browser-helper URL without exposing other stderr", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const markerLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      yield* handleStderr(`native log\n${markerLine.slice(0, 12)}`);
      yield* handleStderr(markerLine.slice(12, 70));
      yield* handleStderr(`${markerLine.slice(70)}another native log\n`);

      expect(urls).toEqual([authorizationUrl]);
    }),
  );

  it.effect("ignores malformed and similar browser-helper messages", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      yield* handleStderr(
        ` ${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`,
      );
      yield* handleStderr(`${ANTIGRAVITY_AUTH_BROWSER_MARKER}${authorizationUrl}\n`);
      yield* handleStderr(
        `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson("https://example.com")}\n`,
      );
      yield* handleStderr(`${ANTIGRAVITY_AUTH_STDOUT_PREFIX}https://example.com\n`);
      yield* handleStderr(` ${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`);

      expect(urls).toEqual([]);
    }),
  );
});

it.layer(NodeServices.layer)("Antigravity profile preparation", (it) => {
  const prepareSpawn = Effect.fn(function* (
    bundles: ReadonlyArray<string>,
    baseEnv: NodeJS.ProcessEnv = {},
    platform: NodeJS.Platform = "linux",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const profile = yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath: process.execPath,
      platform,
      baseEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (candidate) => Effect.succeed(bundles.includes(candidate)),
      }),
    );
    return buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: directory,
      baseEnv,
    }).env;
  });

  // A Windows Node path cannot preflight the browser helper as a POSIX host.
  const caTest = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");

  caTest(
    "launches Linux agents with the first available CA bundle, preferring absolute Nix paths",
    () =>
      Effect.gen(function* () {
        const systemBundles = ["/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
        const nixBundle = "/nix/store/nss-cacert/etc/ssl/certs/ca-bundle.crt";
        expect((yield* prepareSpawn(systemBundles))?.SSL_CERT_FILE).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn([nixBundle, ...systemBundles], { NIX_SSL_CERT_FILE: nixBundle }))
            ?.SSL_CERT_FILE,
        ).toBe(nixBundle);
        expect(
          (yield* prepareSpawn(systemBundles, { NIX_SSL_CERT_FILE: nixBundle }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn(["certs/local.pem", ...systemBundles], {
            NIX_SSL_CERT_FILE: "certs/local.pem",
          }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect((yield* prepareSpawn([]))?.SSL_CERT_FILE).toBeUndefined();
      }),
  );

  caTest("preserves explicit certificate files and directories in Linux launches", () =>
    Effect.gen(function* () {
      const bundles = ["/etc/ssl/certs/ca-certificates.crt"];
      expect(
        (yield* prepareSpawn(bundles, { SSL_CERT_FILE: "/custom/ca.pem" }))?.SSL_CERT_FILE,
      ).toBe("/custom/ca.pem");
      const directoryEnv = yield* prepareSpawn(bundles, { SSL_CERT_DIR: "/custom/certs" });
      expect(directoryEnv?.SSL_CERT_DIR).toBe("/custom/certs");
      expect(directoryEnv?.SSL_CERT_FILE).toBeUndefined();
    }),
  );

  it.effect("runs the browser helper with installed Node in standalone builds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(directory, "profile"),
        baseEnv: { PATH: path.dirname(process.execPath) },
      });
      expect(profile.browserCommand).not.toContain("/packaged/t3");
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
    }).pipe(
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
    ),
  );

  it.effect("moves a saved Google sign-in into the file runtime 1.5.25 reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const prepare = (name: string, authMethod: AntigravityAuthConfig["authMethod"]) =>
        prepareAntigravityProfile({
          profileDirectory: path.join(directory, name),
          userHome: path.join(directory, "home"),
          auth: { authMethod, apiKey: "", gcpProject: "", gcpLocation: "" },
        });
      const save = Effect.fn("saveLegacySignIn")(function* (name: string, contents: string) {
        const acp = path.join(directory, name, "antigravity-acp");
        yield* fs.makeDirectory(acp, { recursive: true });
        yield* fs.writeFileString(path.join(acp, "acp_token.json"), contents);
        return path.join(acp, "antigravity-oauth-token");
      });
      const legacy = encodeUnknownJson({ client_id: "client", refresh_token: "saved-refresh" });

      const current = yield* save("personal", legacy);
      yield* prepare("personal", "oauth-personal");
      expect(decodeJson(yield* fs.readFileString(current))).toEqual({
        token: {
          access_token: "",
          token_type: "Bearer",
          refresh_token: "saved-refresh",
          expiry: "2000-01-01T00:00:00Z",
        },
        auth_method: "consumer",
      });
      if (!isWindowsHost) expect((yield* fs.stat(current)).mode & 0o777).toBe(0o600);

      // The runtime refreshes this file in place, so a later launch must not overwrite it.
      yield* fs.writeFileString(current, "refreshed");
      yield* prepare("personal", "oauth-personal");
      expect(yield* fs.readFileString(current)).toBe("refreshed");

      const business = yield* save("business", legacy);
      yield* prepare("business", "oauth-business");
      expect(yield* fs.exists(business)).toBe(false);
      const unreadable = yield* save("unreadable", "not json");
      yield* prepare("unreadable", "oauth-personal");
      expect(yield* fs.exists(unreadable)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reports missing Node before creating the standalone sign-in profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const profileDirectory = path.join(directory, "profile");
      const result = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: { PATH: "" },
      }).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "AcpTransportError",
          detail: expect.stringContaining("Install Node.js"),
          cause: {
            _tag: "NodeRuntimeUnavailableError",
          },
        });
      }
      expect(yield* fs.exists(profileDirectory)).toBe(false);
    }).pipe(Effect.provideService(HostProcess.IsExecutable, true)),
  );

  it.effect("preflights the no-browser helper and creates private directories only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(temporaryDirectory, "profile"),
      });

      expect(profile.geminiHome).toBe(path.join(temporaryDirectory, "profile"));
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
      const tokenPath = path.join(
        profile.acpDirectory,
        antigravityTokenFileNames("oauth-personal")[0],
      );
      expect(yield* fs.exists(tokenPath)).toBe(false);
      if ((yield* HostProcess.Platform) !== "win32") {
        expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
      }

      yield* fs.writeFileString(tokenPath, "synthetic-token-fixture");
      yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
      expect(yield* fs.readFileString(tokenPath)).toBe("synthetic-token-fixture");
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's existing global skills and MCP servers without touching real content",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          );
        yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        const configLink = path.join(profileDirectory, "config", "skills");
        const cliLink = path.join(profileDirectory, "antigravity-cli", "skills");
        expect(yield* fs.readLink(configLink)).toBe(configSkills);
        expect(yield* isLink(cliLink)).toBe(false);
        expect(yield* fs.exists(path.join(configLink, "review"))).toBe(true);
        const mcpLink = path.join(profileDirectory, "config", "mcp_config.json");
        const userMcpConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
        expect(yield* isLink(mcpLink)).toBe(false);
        yield* fs.writeFileString(userMcpConfig, '{"mcpServers":{}}');
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(mcpLink)).toBe(userMcpConfig);
        yield* fs.remove(userMcpConfig);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(mcpLink)).toBe(false);

        // The harness leaves an empty folder where the link was skipped.
        yield* fs.makeDirectory(cliLink, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect((yield* fs.stat(cliLink)).type).toBe("Directory");

        yield* fs.makeDirectory(cliSkills, { recursive: true });
        yield* fs.remove(configLink);
        yield* fs.makeDirectory(path.join(configLink, "own-skill"), { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(cliSkills);
        expect(yield* fs.exists(path.join(configLink, "own-skill"))).toBe(true);
        expect((yield* fs.stat(configLink)).type).toBe("Directory");

        yield* fs.remove(cliLink);
        yield* fs.symlink(path.join(temporaryDirectory, "elsewhere"), cliLink);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(cliSkills);

        yield* fs.remove(cliSkills, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(cliLink)).toBe(false);
      }),
  );

  // Windows copies these files instead (the next test), so a link exists only on other hosts.
  it.effect.skipIf(!symlinksSupported || isWindowsHost)(
    "links the user's global rule files and never replaces the profile's own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        yield* fs.makeDirectory(path.join(userGemini, "config"), { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.writeFileString(
          path.join(userGemini, "config", "skills.json"),
          JSON.stringify({ entries: [{ path: "/tmp/shared-skills" }] }),
        );

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(path.join(profileDirectory, "AGENTS.md"))).toBe(
          path.join(userGemini, "AGENTS.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "GEMINI.md"))).toBe(
          path.join(userGemini, "GEMINI.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "skills.json"))).toBe(
          path.join(userGemini, "config", "skills.json"),
        );

        yield* fs.remove(path.join(userGemini, "AGENTS.md"));
        yield* fs.remove(path.join(userGemini, "config", "skills.json"));
        yield* fs.remove(path.join(profileDirectory, "GEMINI.md"));
        yield* fs.writeFileString(path.join(profileDirectory, "GEMINI.md"), "profile's own rule");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(path.join(profileDirectory, "AGENTS.md"))).toBe(false);
        expect(yield* fs.exists(path.join(profileDirectory, "config", "skills.json"))).toBe(false);
        expect(yield* fs.readFileString(path.join(profileDirectory, "GEMINI.md"))).toBe(
          "profile's own rule",
        );
      }),
  );

  it.effect("copies the user's global rule files on Windows and keeps the profile's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const userGemini = path.join(userHome, ".gemini");
      const prepare = prepareAntigravityProfile({ profileDirectory, userHome, platform: "win32" });
      const profileAgents = path.join(profileDirectory, "AGENTS.md");
      const profileGemini = path.join(profileDirectory, "GEMINI.md");
      const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
      const userSkillsJson = path.join(userGemini, "config", "skills.json");
      yield* fs.makeDirectory(path.join(userGemini, "config"), { recursive: true });
      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');

      yield* prepare;
      expect(yield* fs.readFileString(profileAgents)).toBe("global agents rule");
      expect(yield* fs.readFileString(profileGemini)).toBe("global gemini rule");
      expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[]}');

      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "edited agents rule");
      yield* fs.remove(path.join(userGemini, "GEMINI.md"));
      yield* fs.writeFileString(userSkillsJson, '{"entries":[{"path":"/skills"}]}');
      yield* prepare;
      expect(yield* fs.readFileString(profileAgents)).toBe("edited agents rule");
      expect(yield* fs.exists(profileGemini)).toBe(false);
      expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[{"path":"/skills"}]}');

      yield* fs.writeFileString(profileGemini, "profile's own rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* fs.remove(userSkillsJson);
      yield* prepare;
      expect(yield* fs.readFileString(profileGemini)).toBe("profile's own rule");
      expect(yield* fs.exists(profileSkillsJson)).toBe(false);
    }),
  );

  it.effect("rewrites the GCP block on every launch and never stores the API key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: temporaryDirectory,
        auth: {
          authMethod: "agent-platform",
          apiKey: "vertex-secret",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        },
      });
      const settingsPath = path.join(profile.acpDirectory, "settings.json");
      const first = yield* fs.readFileString(settingsPath);
      expect(decodeJson(first)).toEqual({
        auth: { type: "agent-platform" },
        gcp: { project: "proj", location: "us-central1" },
      });
      expect(first).not.toContain("vertex-secret");

      yield* prepareAntigravityProfile({ profileDirectory: temporaryDirectory });
      expect(decodeJson(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
      });
    }),
  );

  const preflightHelper = (exitDelay: Effect.Effect<void>) => {
    const spawns = { count: 0 };
    const started = Deferred.makeUnsafe<void>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        spawns.count += 1;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(exitDelay),
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.encodeText(
            Stream.make(
              `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"https://example.invalid/t3-antigravity-browser-preflight"\n`,
            ),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    return { spawner, spawns, started };
  };

  const prepareWithHelper = Effect.fn("prepareWithHelper")(function* (
    runtimeExecutablePath: string,
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    return yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath,
      platform: "linux",
      baseEnv: {},
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect("allows a browser preflight that takes longer than five seconds", () =>
    Effect.gen(function* () {
      const helper = preflightHelper(Effect.sleep("20 seconds"));
      const fiber = yield* prepareWithHelper("/fake/slow-node", helper.spawner).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(helper.started);
      yield* TestClock.adjust("20 seconds");
      yield* Fiber.join(fiber);

      expect(helper.spawns.count).toBe(1);
    }),
  );

  it.effect("fails a hung preflight after 30 seconds and verifies again on the next open", () =>
    Effect.gen(function* () {
      const hung = preflightHelper(Effect.never);
      const fiber = yield* prepareWithHelper("/fake/hung-node", hung.spawner).pipe(
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(hung.started);
      yield* TestClock.adjust("29 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(fiber);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "AcpTransportError",
          detail: "Antigravity browser suppression verification timed out.",
        });
      }

      const recovered = preflightHelper(Effect.void);
      yield* prepareWithHelper("/fake/hung-node", recovered.spawner);
      expect(recovered.spawns.count).toBe(1);
    }),
  );

  it.effect("rejects Python BROWSER delimiter collisions before starting a helper", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      for (const platform of ["linux", "win32"] as const) {
        const profileDirectory = path.join(temporaryDirectory, platform);
        const result = yield* prepareAntigravityProfile({
          profileDirectory,
          platform,
          runtimeExecutablePath: platform === "win32" ? "C:/bad;path/node.exe" : "/bad:path/node",
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(yield* fs.exists(profileDirectory)).toBe(false);
      }
    }),
  );
});
