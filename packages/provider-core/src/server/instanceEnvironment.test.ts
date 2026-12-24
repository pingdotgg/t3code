import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

import {
  literalProviderInstanceEnvironment,
  mergeProviderInstanceEnvironment,
  overlayProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "./instanceEnvironment.ts";

const LAUNCHED = "t3code.launched=true";
// Effect's spawner extends the real process.env, so these cases set it and return what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([{ value: "~/.account", tail: ".account" }])(
    "expands configured provider homes set to $value",
    ({ value, tail }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const baseEnv = {
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        };
        const environment = yield* mergeProviderInstanceEnvironment(
          [
            { name: "CODEX_HOME", value, sensitive: false },
            { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
            { name: "GROK_HOME", value, sensitive: false },
            { name: "CUSTOM_VALUE", value, sensitive: false },
          ],
          baseEnv,
        );

        expect(environment).toEqual({
          CODEX_HOME: path.join("/home/ada", tail),
          CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
          GROK_HOME: path.join("/home/ada", tail),
          CUSTOM_VALUE: value,
          OTEL_RESOURCE_ATTRIBUTES: LAUNCHED,
        });
        expect(baseEnv).toEqual({
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        });
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "overrides inherited environment values, preserves empty strings and drops unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
          ),
        ).toEqual({
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
          OTEL_RESOURCE_ATTRIBUTES: LAUNCHED,
        });
      }),
  );

  const appDir = "/tmp/.mount_T3-CodXXXX";
  const systemLibraryPath = "/home/ada/lib:/home/ada/.local/lib";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
  ])(
    "drops the AppImage runtime from the inherited environment $label",
    ({ environment, libraryPath, keptLibraryPath }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(environment, {
          APPIMAGE: "/home/ada/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/T3-Code.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: libraryPath,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect(merged).toEqual({
          PATH: ":/usr/bin",
          LD_LIBRARY_PATH: keptLibraryPath,
          XDG_DATA_DIRS: "/usr/share",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
          OTEL_RESOURCE_ATTRIBUTES: LAUNCHED,
        });
      }),
  );

  it.live("keeps the AppImage runtime out of a spawn that extends the server's environment", () =>
    Effect.gen(function* () {
      const runtime = {
        APPIMAGE: "/home/ada/T3-Code.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/T3-Code.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)))`,
          ],
          { env: yield* mergeProviderInstanceEnvironment(undefined), extendEnv: true },
        ),
      );

      expect(JSON.parse(seen)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [{ name: "Https_Proxy", value: "http://gateway", sensitive: false }],
          { HTTPS_PROXY: "http://mine", PATH: "/bin" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ CODEX_HOME: "/home/ada/corp", OTEL_RESOURCE_ATTRIBUTES: LAUNCHED });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({
        HTTPS_PROXY: "http://gateway",
        PATH: "/bin",
        OTEL_RESOURCE_ATTRIBUTES: LAUNCHED,
      });
      expect(yield* merge("linux")).toEqual({
        HTTPS_PROXY: "http://mine",
        Https_Proxy: "http://gateway",
        PATH: "/bin",
        OTEL_RESOURCE_ATTRIBUTES: LAUNCHED,
      });
    }),
  );
});

describe("launched resource attribute", () => {
  it.effect("marks a process launched without configured variables", () =>
    Effect.gen(function* () {
      const baseEnv = { PATH: "/bin" };

      expect(yield* mergeProviderInstanceEnvironment(undefined, baseEnv)).toEqual({
        PATH: "/bin",
        OTEL_RESOURCE_ATTRIBUTES: LAUNCHED,
      });
      expect(baseEnv).toEqual({ PATH: "/bin" });
    }),
  );

  it.effect("extends inherited resource attributes", () =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment([], {
          OTEL_RESOURCE_ATTRIBUTES: "org.name=Acme,deployment.environment.name=dev",
        }),
      ).toEqual({
        OTEL_RESOURCE_ATTRIBUTES: `org.name=Acme,deployment.environment.name=dev,${LAUNCHED}`,
      });
    }),
  );

  it.effect("extends resource attributes a provider instance configures", () =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "OTEL_RESOURCE_ATTRIBUTES", value: "org.name=Acme", sensitive: false }],
          { OTEL_RESOURCE_ATTRIBUTES: "org.name=Inherited" },
        ),
      ).toEqual({ OTEL_RESOURCE_ATTRIBUTES: `org.name=Acme,${LAUNCHED}` });
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/ada")),
  );

  it.effect.each([
    "t3code.launched=false",
    "org.name=Acme, t3code.launched=false",
    "t3code%2Elaunched=false",
  ])("keeps a value already set in %s", (attributes) =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment(undefined, {
          OTEL_RESOURCE_ATTRIBUTES: attributes,
        }),
      ).toEqual({ OTEL_RESOURCE_ATTRIBUTES: attributes });
    }),
  );

  it.effect("marks a process once however often its environment is merged", () =>
    Effect.gen(function* () {
      const once = yield* mergeProviderInstanceEnvironment(undefined, { PATH: "/bin" });

      expect(yield* mergeProviderInstanceEnvironment(undefined, once)).toEqual(once);
    }),
  );

  it.effect("leaves an override-only environment unmarked", () =>
    Effect.gen(function* () {
      expect(
        yield* overlayProviderInstanceEnvironment(
          [{ name: "CUSTOM_VALUE", value: "value", sensitive: false }],
          {},
        ),
      ).toEqual({ CUSTOM_VALUE: "value" });
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/ada")),
  );
});

const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);

describe("literalProviderInstanceEnvironment", () => {
  it("keeps every literal and leaves out secret sources", () => {
    const environment = decodeProviderInstanceEnvironment([
      { name: "CODEX_HOME", value: "~/.codex-work" },
      { name: "REFERENCE_LOOKALIKE", value: "op://Private/item/field" },
      { name: "TOKEN", secret: { provider: "team-vault", reference: "agents/codex#key" } },
    ]);

    expect(literalProviderInstanceEnvironment(environment)).toEqual([
      { name: "CODEX_HOME", value: "~/.codex-work", sensitive: false },
      { name: "REFERENCE_LOOKALIKE", value: "op://Private/item/field", sensitive: false },
    ]);
  });
});

describe("withVendorCliInstallPath", () => {
  it.effect.each([
    {
      label: "appends them after the user's entries",
      path: "/usr/bin",
      expected: "/usr/bin:/home/ada/.local/bin",
    },
    {
      label: "keeps an entry the user already has",
      path: "/home/ada/.local/bin/:/usr/bin",
      expected: "/home/ada/.local/bin/:/usr/bin",
    },
    // An empty POSIX PATH entry means the working directory, so it stays.
    { label: "keeps an empty PATH entry", path: "", expected: ":/home/ada/.local/bin" },
    {
      label: "follows the instance's HOME, where its installer writes",
      path: "/usr/bin",
      home: "/srv/work",
      expected: "/usr/bin:/srv/work/.local/bin",
    },
  ])("puts vendor CLI install folders on PATH: $label", ({ path, home, expected }) =>
    Effect.gen(function* () {
      const env = home === undefined ? { PATH: path } : { PATH: path, HOME: home };
      expect((yield* withVendorCliInstallPath(env)).PATH).toBe(expected);
      // No PATH means the platform default; adding one would hide it.
      expect(yield* withVendorCliInstallPath({})).toEqual({});
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("puts each Windows vendor CLI install folder on the PATH spelling it finds", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath({
          Path: "C:\\Windows;c:\\users\\ada\\.local\\bin",
          USERPROFILE: "C:\\Users\\ada",
          LOCALAPPDATA: "D:\\Local",
        }),
      ).toEqual({
        Path: "C:\\Windows;c:\\users\\ada\\.local\\bin;D:\\Local\\Programs\\OpenAI\\Codex\\bin;D:\\Local\\agy\\bin",
        USERPROFILE: "C:\\Users\\ada",
        LOCALAPPDATA: "D:\\Local",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});
