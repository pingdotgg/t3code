import * as Sink from "effect/Sink";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
  syncAntigravityUserSkills,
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
    for (const env of [geminiKey, vertexKey, business]) expect(env.SSH_CONNECTION).toBeUndefined();
    expect(
      spawnFor({ authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" })
        .SSH_CONNECTION,
    ).toBe("127.0.0.1 0 127.0.0.1 0");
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

  const caTest = it.effect;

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

  it.effect.skipIf(!symlinksSupported)(
    "materializes existing global skill directories into the profile without touching user-owned content",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        const workingSkill = path.join(
          temporaryDirectory,
          "state",
          "skills",
          "working",
          "id-1",
          "k1",
        );
        const activeSkill = path.join(temporaryDirectory, "state", "skills", "active", "id-1");
        const outsideSecret = path.join(temporaryDirectory, "outside-secret.txt");
        const isLink = (entry: string) =>
          fs.readLink(entry).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });
        yield* fs.writeFileString(path.join(configSkills, "review", "SKILL.md"), "review v1");
        yield* fs.makeDirectory(path.join(workingSkill, "scripts"), { recursive: true });
        yield* fs.makeDirectory(path.join(workingSkill, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(workingSkill, "SKILL.md"), "managed v1");
        yield* fs.writeFileString(path.join(workingSkill, "..notes.md"), "double-dot note");
        yield* fs.writeFileString(
          path.join(workingSkill, "scripts", "run.sh"),
          "#!/bin/sh\necho ok\n",
        );
        yield* fs.chmod(path.join(workingSkill, "scripts", "run.sh"), 0o755);
        yield* fs.writeFileString(
          path.join(workingSkill, ".git", "HEAD"),
          "ref: refs/heads/main\n",
        );
        yield* fs.symlink("./SKILL.md", path.join(workingSkill, "alias.md"));
        yield* fs.makeDirectory(path.dirname(activeSkill), { recursive: true });
        yield* fs.symlink(workingSkill, activeSkill);
        yield* fs.symlink(activeSkill, path.join(configSkills, "managed"));
        yield* fs.writeFileString(outsideSecret, "secret");

        // Pre-seed a legacy symlink to verify automatic migration to a materialized directory.
        const configDest = path.join(profileDirectory, "config", "skills");
        const cliDest = path.join(profileDirectory, "antigravity-cli", "skills");
        yield* fs.makeDirectory(path.dirname(configDest), { recursive: true });
        yield* fs.symlink(configSkills, configDest);

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        const realConfigDest = yield* fs.realPath(configDest);
        expect(yield* isLink(configDest)).toBe(false);
        expect(yield* isLink(path.join(configDest, "managed"))).toBe(false);
        expect(yield* isLink(path.join(configDest, "managed", "alias.md"))).toBe(false);
        expect(yield* fs.realPath(path.join(configDest, "managed", "SKILL.md"))).toBe(
          path.join(realConfigDest, "managed", "SKILL.md"),
        );
        expect(yield* fs.readFileString(path.join(configDest, "managed", "SKILL.md"))).toBe(
          "managed v1",
        );
        expect(yield* fs.readFileString(path.join(configDest, "managed", "..notes.md"))).toBe(
          "double-dot note",
        );
        expect(yield* fs.readFileString(path.join(configDest, "managed", "alias.md"))).toBe(
          "managed v1",
        );
        expect(yield* fs.exists(path.join(configDest, "managed", ".git"))).toBe(false);
        expect(
          (yield* fs.stat(path.join(configDest, "managed", "scripts", "run.sh"))).mode & 0o111,
        ).toBeGreaterThan(0);
        expect(yield* fs.readFileString(path.join(configDest, "review", "SKILL.md"))).toBe(
          "review v1",
        );
        expect(yield* fs.exists(cliDest)).toBe(false);
        expect(yield* fs.exists(path.join(profileDirectory, "config", "mcp_config.json"))).toBe(
          false,
        );

        // Unchanged subsequent sync keeps existing materialized targets and manifest untouched.
        const managedSkillDest = path.join(configDest, "managed", "SKILL.md");
        const manifestPath = path.join(configDest, ".t3-managed-skills.json");
        const initialManagedInode = (yield* fs.stat(managedSkillDest)).ino;
        const initialManifestInode = (yield* fs.stat(manifestPath)).ino;
        const initialManifest = yield* fs.readFileString(manifestPath);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect((yield* fs.stat(managedSkillDest)).ino).toEqual(initialManagedInode);
        expect((yield* fs.stat(manifestPath)).ino).toEqual(initialManifestInode);
        expect(yield* fs.readFileString(manifestPath)).toBe(initialManifest);

        // Updates propagate, removed skills are pruned, and skills with escaping symlinks are skipped.
        yield* fs.writeFileString(path.join(workingSkill, "SKILL.md"), "managed v2");
        yield* fs.remove(path.join(configSkills, "review"), { recursive: true });
        yield* fs.makeDirectory(path.join(configSkills, "escaped"), { recursive: true });
        yield* fs.writeFileString(path.join(configSkills, "escaped", "SKILL.md"), "escaped");
        yield* fs.symlink(outsideSecret, path.join(configSkills, "escaped", "leak.txt"));
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(managedSkillDest)).toBe("managed v2");
        if (Option.isSome(initialManagedInode)) {
          expect((yield* fs.stat(managedSkillDest)).ino).not.toEqual(initialManagedInode);
        }
        expect(yield* fs.readFileString(manifestPath)).not.toBe(initialManifest);
        expect(yield* fs.exists(path.join(configDest, "review"))).toBe(false);
        expect(yield* fs.exists(path.join(configDest, "escaped"))).toBe(false);

        // The harness leaves an empty folder where the source was absent.
        yield* fs.makeDirectory(cliDest, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect((yield* fs.stat(cliDest)).type).toBe("Directory");

        yield* fs.makeDirectory(path.join(cliSkills, "cli-skill"), { recursive: true });
        yield* fs.writeFileString(path.join(cliSkills, "cli-skill", "SKILL.md"), "cli v1");
        yield* fs.remove(configDest, { recursive: true });
        yield* fs.makeDirectory(path.join(configDest, "own-skill"), { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(cliDest)).toBe(false);
        expect(yield* fs.readFileString(path.join(cliDest, "cli-skill", "SKILL.md"))).toBe(
          "cli v1",
        );
        expect(yield* fs.exists(path.join(configDest, "own-skill"))).toBe(true);
        expect(yield* fs.exists(path.join(configDest, "managed"))).toBe(false);
        expect((yield* fs.stat(configDest)).type).toBe("Directory");

        yield* fs.remove(cliDest, { recursive: true });
        yield* fs.symlink(path.join(temporaryDirectory, "elsewhere"), cliDest);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(cliDest)).toBe(false);
        expect(yield* fs.readFileString(path.join(cliDest, "cli-skill", "SKILL.md"))).toBe(
          "cli v1",
        );

        yield* fs.remove(cliSkills, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(cliDest)).toBe(false);
      }),
  );

  it.effect(
    "enforces the root byte budget across skills and preserves previously synced skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const configDest = path.join(profileDirectory, "config", "skills");
        const manifestPath = path.join(configDest, ".t3-managed-skills.json");
        const skillContent = `${"x".repeat(44)}\n`;
        const names = ["skill-a", "skill-b", "skill-c"];
        for (const name of names) {
          yield* fs.makeDirectory(path.join(configSkills, name), { recursive: true });
          yield* fs.writeFileString(path.join(configSkills, name, "SKILL.md"), skillContent);
        }
        const manifestEntries = (contents: string) =>
          Object.keys(
            (decodeJson(contents) as { readonly entries: Readonly<Record<string, string>> })
              .entries,
          ).toSorted();

        yield* syncAntigravityUserSkills({ profileDirectory, userHome, maxBytesPerRoot: 100 });
        expect(yield* fs.exists(path.join(configDest, "skill-a", "SKILL.md"))).toBe(true);
        expect(yield* fs.exists(path.join(configDest, "skill-b", "SKILL.md"))).toBe(true);
        expect(yield* fs.exists(path.join(configDest, "skill-c"))).toBe(false);
        expect(manifestEntries(yield* fs.readFileString(manifestPath))).toEqual([
          "skill-a",
          "skill-b",
        ]);

        yield* syncAntigravityUserSkills({ profileDirectory, userHome });
        expect(yield* fs.readFileString(path.join(configDest, "skill-c", "SKILL.md"))).toBe(
          skillContent,
        );
        const fullManifest = yield* fs.readFileString(manifestPath);
        expect(manifestEntries(fullManifest)).toEqual(names);

        const inodesOf = () =>
          Effect.forEach(names, (name) =>
            fs.stat(path.join(configDest, name, "SKILL.md")).pipe(Effect.map((info) => info.ino)),
          );
        const inodesBefore = yield* inodesOf();
        const warnings: Array<string> = [];
        yield* syncAntigravityUserSkills({
          profileDirectory,
          userHome,
          maxBytesPerRoot: 100,
        }).pipe(
          Effect.provide(
            Logger.layer([Logger.make(({ message }) => warnings.push(String(message)))], {
              mergeWithExisting: false,
            }),
          ),
        );
        expect(warnings.some((line) => line.includes("Skipping Antigravity user skill"))).toBe(
          true,
        );
        expect(yield* fs.readFileString(manifestPath)).toBe(fullManifest);
        expect(manifestEntries(yield* fs.readFileString(manifestPath))).toEqual(names);
        expect(yield* inodesOf()).toEqual(inodesBefore);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "preserves previously synced skills when a subsequent snapshot fails and prunes only removed skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const configDest = path.join(profileDirectory, "config", "skills");
        const workingFlaky = path.join(temporaryDirectory, "working", "flaky");
        const outsideSecret = path.join(temporaryDirectory, "secret.txt");

        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.makeDirectory(path.join(configSkills, "stable"), { recursive: true });
        yield* fs.makeDirectory(workingFlaky, { recursive: true });
        yield* fs.writeFileString(path.join(configSkills, "stable", "SKILL.md"), "stable v1");
        yield* fs.writeFileString(path.join(workingFlaky, "SKILL.md"), "flaky v1");
        yield* fs.writeFileString(outsideSecret, "secret");
        yield* fs.symlink(workingFlaky, path.join(configSkills, "flaky"));

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(path.join(configDest, "stable", "SKILL.md"))).toBe(
          "stable v1",
        );
        expect(yield* fs.readFileString(path.join(configDest, "flaky", "SKILL.md"))).toBe(
          "flaky v1",
        );

        // Escaping symlink in a previously synced skill keeps its last valid copy while siblings still update.
        yield* fs.writeFileString(path.join(configSkills, "stable", "SKILL.md"), "stable v2");
        yield* fs.writeFileString(path.join(workingFlaky, "SKILL.md"), "flaky broken");
        yield* fs.symlink(outsideSecret, path.join(workingFlaky, "leak.txt"));
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(path.join(configDest, "stable", "SKILL.md"))).toBe(
          "stable v2",
        );
        expect(yield* fs.readFileString(path.join(configDest, "flaky", "SKILL.md"))).toBe(
          "flaky v1",
        );
        expect(yield* fs.exists(path.join(configDest, "flaky", "leak.txt"))).toBe(false);

        // A dangling symlink keeps the previous copy until the skill entry itself is removed.
        yield* fs.remove(workingFlaky, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(path.join(configDest, "flaky", "SKILL.md"))).toBe(
          "flaky v1",
        );

        // Once the source recovers, the new content replaces the preserved copy.
        yield* fs.makeDirectory(workingFlaky, { recursive: true });
        yield* fs.writeFileString(path.join(workingFlaky, "SKILL.md"), "flaky v2");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(path.join(configDest, "flaky", "SKILL.md"))).toBe(
          "flaky v2",
        );

        // Removing the source entry from ~/.gemini/config/skills prunes the materialized copy.
        yield* fs.remove(path.join(configSkills, "flaky"));
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(path.join(configDest, "flaky"))).toBe(false);
        expect(yield* fs.readFileString(path.join(configDest, "stable", "SKILL.md"))).toBe(
          "stable v2",
        );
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
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "rules"))).toBe(
          path.join(userGemini, "config", "rules"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "skills.json"))).toBe(
          path.join(userGemini, "config", "skills.json"),
        );

        yield* fs.remove(path.join(userGemini, "AGENTS.md"));
        yield* fs.remove(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.remove(path.join(userGemini, "config", "skills.json"));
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
        expect(yield* fs.exists(path.join(profileDirectory, "config", "skills.json"))).toBe(false);
        expect(yield* fs.readFileString(path.join(profileDirectory, "GEMINI.md"))).toBe(
          "profile's own rule",
        );
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's global MCP config over the CLI's empty placeholder only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userMcpConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
        const profileMcpConfig = path.join(profileDirectory, "config", "mcp_config.json");
        yield* fs.makeDirectory(path.dirname(userMcpConfig), { recursive: true });
        yield* fs.makeDirectory(path.dirname(profileMcpConfig), { recursive: true });
        yield* fs.writeFileString(userMcpConfig, '{"mcpServers":{"hub":{"serverUrl":"x"}}}');
        yield* fs.writeFileString(profileMcpConfig, "");

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileMcpConfig)).toBe(userMcpConfig);

        yield* fs.remove(profileMcpConfig);
        yield* fs.writeFileString(profileMcpConfig, '{"mcpServers":{"own":{"command":"x"}}}');
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(profileMcpConfig)).toBe(
          '{"mcpServers":{"own":{"command":"x"}}}',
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

  const preflightHelper = (exitDelay: Effect.Effect<void>) => {
    const spawns = { count: 0 };
    const started = Deferred.makeUnsafe<void>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        spawns.count += 1;
        const exitCode = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(exitDelay),
          Effect.as(ChildProcessSpawner.ExitCode(0)),
        );
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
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
      for (const platform of ["linux", "darwin"] as const) {
        const profileDirectory = path.join(temporaryDirectory, platform);
        const result = yield* prepareAntigravityProfile({
          profileDirectory,
          platform,
          runtimeExecutablePath: "/bad:path/node",
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(yield* fs.exists(profileDirectory)).toBe(false);
      }
    }),
  );
});
