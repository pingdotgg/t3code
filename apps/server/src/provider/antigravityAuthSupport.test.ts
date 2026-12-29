import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  type AntigravityProfile,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  antigravityLoginResponse,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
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
  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/t3/userdata/providers/antigravity/profile",
    acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
    tokenPath: "/t3/userdata/providers/antigravity/profile/antigravity-acp/acp_token.json",
    browserCommand: "managed-browser-helper",
  };

  it("runs `agy acp` with an isolated profile without changing the base environment", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      TMPDIR: "/var/folders/xy/T/",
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
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      agy_cli_force_file_token_storage: "0",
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
        TMPDIR: "/var/folders/xy/T/",
        CUSTOM_SETTING: "keep-this",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        GEMINI_HOME: profile.geminiHome,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: profile.browserCommand,
        PYTHONUNBUFFERED: "1",
        ELECTRON_RUN_AS_NODE: "1",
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
      expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    }
    const personal = spawnFor({
      authMethod: "oauth-personal",
      apiKey: "",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(personal.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(personal.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
  });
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
});

describe("Antigravity stderr compatibility", () => {
  it.effect("rejects interactive sign-in during normal work", () =>
    Effect.gen(function* () {
      const handleStderr = makeAntigravityStderrHandler();
      const error = yield* handleStderr(
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`,
      ).pipe(Effect.flip);
      expect(isAntigravitySignInRequiredError(error)).toBe(true);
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

  it.effect("keeps the OS error code when the browser helper cannot be launched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawnError = PlatformError.systemError({
        _tag: "Unknown",
        module: "ChildProcess",
        method: "spawn",
        cause: Object.assign(new Error("spawn node EAGAIN"), { code: "EAGAIN", syscall: "spawn" }),
      });
      const error = yield* prepareAntigravityProfile({
        profileDirectory: yield* fs.makeTempDirectoryScoped(),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.fail(spawnError)),
        ),
        Effect.flip,
      );
      // The trace renders failures this way.
      expect(Cause.pretty(Cause.fail(error))).toContain("EAGAIN");
    }),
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
      expect(yield* fs.exists(profile.tokenPath)).toBe(false);
      if ((yield* HostProcess.Platform) !== "win32") {
        expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
      }

      yield* fs.writeFileString(profile.tokenPath, "synthetic-token-fixture");
      yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
      expect(yield* fs.readFileString(profile.tokenPath)).toBe("synthetic-token-fixture");
    }),
  );

  it.effect("references the user's global skills from a generated config/skills.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const configSkills = path.join(userHome, ".gemini", "config", "skills");
      const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
      const userSkillsJson = path.join(userHome, ".gemini", "config", "skills.json");
      const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
      const configLink = path.join(profileDirectory, "config", "skills");
      yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });

      yield* prepareAntigravityProfile({ profileDirectory, userHome });
      expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
        entries: [{ path: configSkills }],
      });
      expect(yield* fs.exists(configLink)).toBe(false);
      expect(yield* fs.exists(path.join(profileDirectory, "config", "mcp_config.json"))).toBe(
        false,
      );

      yield* fs.makeDirectory(cliSkills, { recursive: true });
      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
      yield* fs.makeDirectory(path.join(configLink, "own-skill"), { recursive: true });
      yield* prepareAntigravityProfile({ profileDirectory, userHome });
      expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
        inherits: [{ path: userSkillsJson }],
        entries: [{ path: configSkills }, { path: cliSkills }],
      });
      expect(yield* fs.exists(path.join(configLink, "own-skill"))).toBe(true);

      yield* fs.remove(path.join(userHome, ".gemini"), { recursive: true });
      yield* prepareAntigravityProfile({ profileDirectory, userHome });
      expect(yield* fs.exists(profileSkillsJson)).toBe(false);

      yield* fs.makeDirectory(configSkills, { recursive: true });
      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
      const filteredInheritance = `${JSON.stringify({
        inherits: [{ path: userSkillsJson, include_only: ["safe"] }],
      })}\n`;
      for (const customConfig of [filteredInheritance, "{}\n", '{"entries":[]}\n']) {
        yield* fs.writeFileString(profileSkillsJson, customConfig);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(profileSkillsJson)).toBe(customConfig);
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "replaces legacy skill links and links skills only beside the profile's own skills.json",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const userSkillsJson = path.join(userHome, ".gemini", "config", "skills.json");
        const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
        const configLink = path.join(profileDirectory, "config", "skills");
        const cliLink = path.join(profileDirectory, "antigravity-cli", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.writeFileString(userSkillsJson, '{"entries":[{"path":"/shared"}]}');
        yield* fs.makeDirectory(path.dirname(cliLink), { recursive: true });
        yield* fs.makeDirectory(path.dirname(configLink), { recursive: true });
        yield* fs.symlink(configSkills, configLink);
        yield* fs.symlink(cliSkills, cliLink);
        yield* fs.symlink(userSkillsJson, profileSkillsJson);

        const denied = (method: string) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method,
            }),
          );
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (oldPath, newPath) =>
              newPath === profileSkillsJson ? denied("rename") : fs.rename(oldPath, newPath),
          }),
        );
        expect(yield* fs.readLink(profileSkillsJson)).toBe(userSkillsJson);
        expect(yield* fs.readLink(configLink)).toBe(configSkills);

        // The fallback pass above removed the dangling cliLink; restore it to test partial cleanup.
        yield* fs.symlink(cliSkills, cliLink);
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === cliLink ? denied("remove") : fs.remove(target, options),
          }),
        );
        expect(yield* isLink(configLink)).toBe(false);
        expect(yield* isLink(cliLink)).toBe(true);
        expect(yield* isLink(profileSkillsJson)).toBe(false);
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
          entries: [{ path: configSkills }],
        });

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(configLink)).toBe(false);
        expect(yield* isLink(cliLink)).toBe(false);
        expect(yield* isLink(profileSkillsJson)).toBe(false);
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
          entries: [{ path: configSkills }],
        });
        expect(yield* fs.readFileString(userSkillsJson)).toBe('{"entries":[{"path":"/shared"}]}');

        const customSkills = path.join(temporaryDirectory, "dotfiles", "skills");
        yield* fs.makeDirectory(customSkills, { recursive: true });
        yield* fs.symlink(customSkills, cliLink);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(customSkills);

        yield* fs.writeFileString(profileSkillsJson, '{"entries":[{"path":"/own"}]}');
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[{"path":"/own"}]}');
        expect(yield* fs.readLink(configLink)).toBe(configSkills);

        const customSkillsJson = path.join(temporaryDirectory, "custom-skills.json");
        yield* fs.remove(profileSkillsJson);
        yield* fs.symlink(customSkillsJson, profileSkillsJson);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileSkillsJson)).toBe(customSkillsJson);
        expect(yield* fs.readLink(cliLink)).toBe(customSkills);
        expect(yield* fs.readLink(configLink)).toBe(configSkills);

        const external = path.join(temporaryDirectory, "external");
        yield* fs.makeDirectory(external);
        yield* fs.remove(path.dirname(configLink), { recursive: true });
        yield* fs.symlink(external, path.dirname(configLink));
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readDirectory(external)).toEqual([]);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's global rule files and never replaces the profile's own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        yield* fs.makeDirectory(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.writeFileString(
          path.join(userGemini, "config", "rules", "custom.md"),
          "global custom rule",
        );

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(path.join(profileDirectory, "AGENTS.md"))).toBe(
          path.join(userGemini, "AGENTS.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "GEMINI.md"))).toBe(
          path.join(userGemini, "GEMINI.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "rules"))).toBe(
          path.join(userGemini, "config", "rules"),
        );

        yield* fs.remove(path.join(userGemini, "AGENTS.md"));
        yield* fs.remove(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.remove(path.join(profileDirectory, "GEMINI.md"));
        yield* fs.writeFileString(path.join(profileDirectory, "GEMINI.md"), "profile's own rule");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(path.join(profileDirectory, "AGENTS.md"))).toBe(false);
        expect(
          yield* fs.readLink(path.join(profileDirectory, "config", "rules")).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(path.join(profileDirectory, "GEMINI.md"))).toBe(
          "profile's own rule",
        );
      }),
  );

  for (const platform of ["linux", "win32"] as const) {
    it.effect.skipIf(
      !symlinksSupported ||
        (platform === "linux" && HostProcess.Platform.defaultValue() === "win32"),
    )(`keeps custom rule links and leaves symlinked config directories alone on ${platform}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const external = path.join(root, "dotfiles");
        const globalConfig = path.join(userHome, ".gemini", "config");
        yield* fs.makeDirectory(profileDirectory);
        yield* fs.makeDirectory(external);
        yield* fs.makeDirectory(path.join(globalConfig, "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(globalConfig, "mcp_config.json"), "{}");
        yield* fs.symlink(external, path.join(profileDirectory, "config"));

        const agents = path.join(profileDirectory, "AGENTS.md");
        const gemini = path.join(profileDirectory, "GEMINI.md");
        yield* fs.symlink(path.join("..", "missing.md"), agents);
        yield* fs.writeFileString(path.join(root, "custom.md"), "");
        yield* fs.symlink(path.join("..", "custom.md"), gemini);
        yield* fs.writeFileString(path.join(userHome, ".gemini", "GEMINI.md"), "global");

        yield* prepareAntigravityProfile({ profileDirectory, userHome, platform });
        expect(yield* fs.readDirectory(external)).toEqual([]);
        expect(yield* fs.readLink(agents)).toBe(path.join("..", "missing.md"));
        expect(yield* fs.readLink(gemini)).toBe(path.join("..", "custom.md"));
        expect(yield* fs.readFileString(gemini)).toBe("");
      }),
    );
  }

  it.effect(
    "copies rule files on Windows, keeps the profile's own and replaces the old skills.json copy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        const prepare = prepareAntigravityProfile({
          profileDirectory,
          userHome,
          platform: "win32",
        });
        const profileAgents = path.join(profileDirectory, "AGENTS.md");
        const profileGemini = path.join(profileDirectory, "GEMINI.md");
        const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
        const userSkillsJson = path.join(userGemini, "config", "skills.json");
        yield* fs.makeDirectory(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.writeFileString(
          path.join(userGemini, "config", "rules", "custom.md"),
          "global custom rule",
        );
        yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
        const profileMcpConfig = path.join(profileDirectory, "config", "mcp_config.json");
        yield* fs.makeDirectory(path.dirname(profileMcpConfig), { recursive: true });
        yield* fs.writeFileString(profileMcpConfig, "");
        yield* fs.writeFileString(path.join(userGemini, "config", "mcp_config.json"), "{}");
        yield* fs.writeFileString(profileSkillsJson, '{"entries":[]}');
        yield* fs.writeFileString(
          path.join(profileDirectory, ".t3-rule-copies.json"),
          JSON.stringify({ "config/skills.json": '{"entries":[]}' }),
        );

        yield* prepare;
        expect(yield* fs.readFileString(profileMcpConfig)).toBe("{}");
        expect(yield* fs.readFileString(profileAgents)).toBe("global agents rule");
        expect(yield* fs.readFileString(profileGemini)).toBe("global gemini rule");
        expect(
          yield* fs.readFileString(path.join(profileDirectory, "config", "rules", "custom.md")),
        ).toBe("global custom rule");
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
        });
        expect(
          decodeJson(yield* fs.readFileString(path.join(profileDirectory, ".t3-rule-copies.json"))),
        ).not.toHaveProperty("config/skills.json");

        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "edited agents rule");
        yield* fs.remove(path.join(userGemini, "GEMINI.md"));
        yield* prepare;
        expect(yield* fs.readFileString(profileAgents)).toBe("edited agents rule");
        expect(yield* fs.exists(profileGemini)).toBe(false);

        yield* fs.writeFileString(profileGemini, "profile's own rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.remove(userSkillsJson);
        yield* prepare;
        expect(yield* fs.readFileString(profileGemini)).toBe("profile's own rule");
        expect(yield* fs.exists(profileSkillsJson)).toBe(false);

        const ruleCopiesPath = path.join(profileDirectory, ".t3-rule-copies.json");
        yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
        yield* fs.writeFileString(profileSkillsJson, '{"entries":[{"path":"/own"}]}');
        yield* fs.writeFileString(
          ruleCopiesPath,
          JSON.stringify({ "config/skills.json": '{"entries":[]}' }),
        );
        yield* prepare;
        expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[{"path":"/own"}]}');
        expect(decodeJson(yield* fs.readFileString(ruleCopiesPath))).not.toHaveProperty(
          "config/skills.json",
        );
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

  const mcpOAuthSymlinkTest = it.effect.skipIf(!symlinksSupported);
  const syntheticCliMcpOAuthTokens = '{"https://example.invalid/mcp":{"client_id":"cli-client"}}';
  const syntheticLegacyMcpOAuthTokens =
    '{"https://example.invalid/mcp":{"client_id":"legacy-client"}}';
  const syntheticOwnMcpOAuthTokens =
    '{"https://example.invalid/mcp":{"client_id":"profile-client"}}';

  mcpOAuthSymlinkTest(
    "links antigravity-cli MCP OAuth tokens and cleans up managed links on removal or opt-out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userCliTokens = path.join(
          userHome,
          ".gemini",
          "antigravity-cli",
          "mcp_oauth_tokens.json",
        );
        const profileTokens = path.join(
          profileDirectory,
          "antigravity-acp",
          "mcp_oauth_tokens.json",
        );
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );

        yield* fs.makeDirectory(path.dirname(userCliTokens), { recursive: true });
        yield* fs.writeFileString(userCliTokens, syntheticCliMcpOAuthTokens);

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userCliTokens);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticCliMcpOAuthTokens);

        // Re-running keeps the managed symlink intact.
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userCliTokens);

        // Opting out (e.g., runtime < 1.5.28 or validation profile) removes the managed link.
        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          linkMcpOAuthTokens: false,
        });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.exists(profileTokens)).toBe(false);
        expect(yield* fs.readFileString(userCliTokens)).toBe(syntheticCliMcpOAuthTokens);

        // Removing the source cleans up the managed symlink instead of leaving a dangling link.
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userCliTokens);
        yield* fs.remove(userCliTokens);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.exists(profileTokens)).toBe(false);
      }),
  );

  mcpOAuthSymlinkTest(
    "falls back to legacy antigravity MCP OAuth tokens and upgrades when antigravity-cli appears",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userCliTokens = path.join(
          userHome,
          ".gemini",
          "antigravity-cli",
          "mcp_oauth_tokens.json",
        );
        const userLegacyTokens = path.join(
          userHome,
          ".gemini",
          "antigravity",
          "mcp_oauth_tokens.json",
        );
        const profileTokens = path.join(
          profileDirectory,
          "antigravity-acp",
          "mcp_oauth_tokens.json",
        );
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );

        yield* fs.makeDirectory(path.dirname(userLegacyTokens), { recursive: true });
        yield* fs.writeFileString(userLegacyTokens, syntheticLegacyMcpOAuthTokens);

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userLegacyTokens);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticLegacyMcpOAuthTokens);

        // Once the CLI token file exists, the managed symlink upgrades to it.
        yield* fs.makeDirectory(path.dirname(userCliTokens), { recursive: true });
        yield* fs.writeFileString(userCliTokens, syntheticCliMcpOAuthTokens);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userCliTokens);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticCliMcpOAuthTokens);

        // Removing the CLI token file falls back to the legacy token file while it still exists.
        yield* fs.remove(userCliTokens);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userLegacyTokens);

        // Opting out also cleans up a legacy-targeted managed symlink without touching the source.
        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          linkMcpOAuthTokens: false,
        });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.exists(profileTokens)).toBe(false);
        expect(yield* fs.readFileString(userLegacyTokens)).toBe(syntheticLegacyMcpOAuthTokens);
      }),
  );

  mcpOAuthSymlinkTest(
    "preserves profile-owned MCP OAuth token files and custom symlinks, but replaces 0-byte placeholders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userCliTokens = path.join(
          userHome,
          ".gemini",
          "antigravity-cli",
          "mcp_oauth_tokens.json",
        );
        const profileTokens = path.join(
          profileDirectory,
          "antigravity-acp",
          "mcp_oauth_tokens.json",
        );
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );

        yield* fs.makeDirectory(path.dirname(userCliTokens), { recursive: true });
        yield* fs.writeFileString(userCliTokens, syntheticCliMcpOAuthTokens);
        yield* fs.makeDirectory(path.dirname(profileTokens), { recursive: true });
        yield* fs.writeFileString(profileTokens, syntheticOwnMcpOAuthTokens);

        // Non-empty profile-owned files are never overwritten or deleted.
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticOwnMcpOAuthTokens);

        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          linkMcpOAuthTokens: false,
        });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticOwnMcpOAuthTokens);

        yield* fs.remove(userCliTokens);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticOwnMcpOAuthTokens);

        // A 0-byte placeholder file is replaced with the managed symlink when a source exists.
        yield* fs.writeFileString(userCliTokens, syntheticCliMcpOAuthTokens);
        yield* fs.writeFileString(profileTokens, "");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userCliTokens);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticCliMcpOAuthTokens);

        // A custom user symlink pointing elsewhere is never replaced or removed.
        const customTokens = path.join(temporaryDirectory, "custom-mcp-oauth-tokens.json");
        yield* fs.writeFileString(customTokens, syntheticOwnMcpOAuthTokens);
        yield* fs.remove(profileTokens);
        yield* fs.symlink(customTokens, profileTokens);

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(customTokens);
        expect(yield* fs.readFileString(profileTokens)).toBe(syntheticOwnMcpOAuthTokens);

        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          linkMcpOAuthTokens: false,
        });
        expect(yield* fs.readLink(profileTokens)).toBe(customTokens);

        yield* fs.remove(userCliTokens);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(customTokens);

        yield* fs.remove(customTokens);
        yield* prepareAntigravityProfile({
          profileDirectory,
          userHome,
          linkMcpOAuthTokens: false,
        });
        expect(yield* fs.readLink(profileTokens)).toBe(customTokens);
      }),
  );

  mcpOAuthSymlinkTest(
    "ignores directory token sources and leaves a symlinked antigravity-acp directory alone",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userCliDir = path.join(
          userHome,
          ".gemini",
          "antigravity-cli",
          "mcp_oauth_tokens.json",
        );
        const userLegacyTokens = path.join(
          userHome,
          ".gemini",
          "antigravity",
          "mcp_oauth_tokens.json",
        );
        const profileTokens = path.join(
          profileDirectory,
          "antigravity-acp",
          "mcp_oauth_tokens.json",
        );
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );

        // A directory at the CLI token path is ignored rather than symlinked.
        yield* fs.makeDirectory(userCliDir, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(profileTokens)).toBe(false);
        expect(yield* fs.exists(profileTokens)).toBe(false);

        // With a valid fallback file present, the directory candidate is skipped for the file.
        yield* fs.makeDirectory(path.dirname(userLegacyTokens), { recursive: true });
        yield* fs.writeFileString(userLegacyTokens, syntheticLegacyMcpOAuthTokens);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileTokens)).toBe(userLegacyTokens);

        // A symlinked antigravity-acp directory is never written to or cleaned through.
        const symlinkedProfile = path.join(temporaryDirectory, "symlinked-profile");
        const external = path.join(temporaryDirectory, "external-acp");
        const externalTokens = path.join(external, "mcp_oauth_tokens.json");
        yield* fs.makeDirectory(symlinkedProfile, { recursive: true });
        yield* fs.makeDirectory(external, { recursive: true });
        yield* fs.symlink(external, path.join(symlinkedProfile, "antigravity-acp"));

        yield* prepareAntigravityProfile({ profileDirectory: symlinkedProfile, userHome });
        expect(yield* fs.readLink(path.join(symlinkedProfile, "antigravity-acp"))).toBe(external);
        expect(yield* isLink(externalTokens)).toBe(false);
        expect(yield* fs.exists(externalTokens)).toBe(false);

        yield* fs.symlink(userLegacyTokens, externalTokens);
        yield* prepareAntigravityProfile({
          profileDirectory: symlinkedProfile,
          userHome,
          linkMcpOAuthTokens: false,
        });
        expect(yield* fs.readLink(externalTokens)).toBe(userLegacyTokens);
      }),
  );

  it.effect("never copies MCP OAuth tokens into .t3-rule-copies.json on Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const userGemini = path.join(userHome, ".gemini");
      const userCliTokens = path.join(userGemini, "antigravity-cli", "mcp_oauth_tokens.json");
      const userLegacyTokens = path.join(userGemini, "antigravity", "mcp_oauth_tokens.json");
      const profileTokens = path.join(profileDirectory, "antigravity-acp", "mcp_oauth_tokens.json");
      const ruleCopiesPath = path.join(profileDirectory, ".t3-rule-copies.json");
      const isLink = (link: string) =>
        fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

      yield* fs.makeDirectory(path.dirname(userCliTokens), { recursive: true });
      yield* fs.makeDirectory(path.dirname(userLegacyTokens), { recursive: true });
      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
      yield* fs.writeFileString(userCliTokens, syntheticCliMcpOAuthTokens);
      yield* fs.writeFileString(userLegacyTokens, syntheticLegacyMcpOAuthTokens);

      yield* prepareAntigravityProfile({
        profileDirectory,
        userHome,
        platform: "win32",
      });

      const ruleCopiesRaw = yield* fs.readFileString(ruleCopiesPath);
      expect(decodeJson(ruleCopiesRaw)).toEqual({ "AGENTS.md": "global agents rule" });
      expect(ruleCopiesRaw).not.toContain("mcp_oauth_tokens.json");
      expect(ruleCopiesRaw).not.toContain("cli-client");
      expect(ruleCopiesRaw).not.toContain("legacy-client");
      expect(ruleCopiesRaw).not.toContain("example.invalid");
      if (yield* fs.exists(profileTokens)) {
        expect(yield* isLink(profileTokens)).toBe(true);
      }

      yield* prepareAntigravityProfile({
        profileDirectory,
        userHome,
        platform: "win32",
        linkMcpOAuthTokens: false,
      });
      const afterOptOutRaw = yield* fs.readFileString(ruleCopiesPath);
      expect(afterOptOutRaw).not.toContain("mcp_oauth_tokens.json");
      expect(afterOptOutRaw).not.toContain("cli-client");
      expect(afterOptOutRaw).not.toContain("legacy-client");
      expect(yield* isLink(profileTokens)).toBe(false);
      expect(yield* fs.exists(profileTokens)).toBe(false);
    }),
  );

  it.effect("leaves MCP OAuth tokens unlinked when linkMcpOAuthTokens is false", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const userCliTokens = path.join(
        userHome,
        ".gemini",
        "antigravity-cli",
        "mcp_oauth_tokens.json",
      );
      const userLegacyTokens = path.join(
        userHome,
        ".gemini",
        "antigravity",
        "mcp_oauth_tokens.json",
      );
      const profileTokens = path.join(profileDirectory, "antigravity-acp", "mcp_oauth_tokens.json");
      const isLink = (link: string) =>
        fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

      yield* fs.makeDirectory(path.dirname(userCliTokens), { recursive: true });
      yield* fs.makeDirectory(path.dirname(userLegacyTokens), { recursive: true });
      yield* fs.writeFileString(userCliTokens, syntheticCliMcpOAuthTokens);
      yield* fs.writeFileString(userLegacyTokens, syntheticLegacyMcpOAuthTokens);

      yield* prepareAntigravityProfile({
        profileDirectory,
        userHome,
        linkMcpOAuthTokens: false,
      });

      expect(yield* isLink(profileTokens)).toBe(false);
      expect(yield* fs.exists(profileTokens)).toBe(false);
      expect(yield* fs.readFileString(userCliTokens)).toBe(syntheticCliMcpOAuthTokens);
      expect(yield* fs.readFileString(userLegacyTokens)).toBe(syntheticLegacyMcpOAuthTokens);
    }),
  );
});
