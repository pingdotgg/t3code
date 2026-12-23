import { assert, describe, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  SettingsSecretUnresolvedError,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PullRequestCheckoutRemote } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsCredentials from "./AzureDevOpsCredentials.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import * as AzureDevOpsRest from "./AzureDevOpsRest.ts";

const savedTokens = { "dev.azure.com/acme": "acme-pat" };

const ACME_REMOTE = "git@ssh.dev.azure.com:v3/acme/p1/r1";
const GLOBEX_REMOTE = "https://dev.azure.com/globex/p1/_git/r1";
const DETECT_PR_LIST = ["repos", "pr", "list", "--detect", "true"];
const ORG_OVERRIDE = "AZURE_DEVOPS_EXT__DEFAULTS_ORGANIZATION";
const PROJECT_OVERRIDE = "AZURE_DEVOPS_EXT__DEFAULTS_PROJECT";
const fileDefaults =
  "[defaults]\norganization = https://dev.azure.com/acme\nproject = Demo Project\n";
const environmentDefaults = {
  [ORG_OVERRIDE]: "https://dev.azure.com/globex",
  [PROJECT_OVERRIDE]: "Environment Project",
};
const wslEnvironment = {
  ...environmentDefaults,
  WSL_DISTRO_NAME: "TestDistro",
  AZURE_EXTENSION_DIR: "C:\\az\\cliextensions",
};
const wslDefaultsListing = `${fileDefaults.replace("/acme", "/contoso")}\nEnvironment variables:\n${ORG_OVERRIDE}\n${PROJECT_OVERRIDE}\n`;
const windowsOrganization = {
  name: "organization",
  source: ORG_OVERRIDE,
  value: "https://dev.azure.com/acme",
};
const windowsProject = { name: "project", source: PROJECT_OVERRIDE, value: "Windows Project" };

function setup(
  input: {
    readonly origin?: string;
    readonly pushUrl?: string;
    readonly environment?: NodeJS.ProcessEnv;
  } = {},
) {
  const gitOutput =
    input.origin === undefined
      ? ""
      : `origin\t${input.origin} (fetch)\norigin\t${input.pushUrl ?? input.origin} (push)\n`;
  const git = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
    Effect.succeed(TestSourceControlHost.processOutput(gitOutput)),
  );
  const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
    Effect.succeed(TestSourceControlHost.processOutput("")),
  );
  const host = TestSourceControlHost.layer({
    process: { run: (command) => (command.command === "git" ? git(command) : run(command)) },
  });
  const layer = AzureDevOpsCli.layer.pipe(
    Layer.provideMerge(AzureDevOpsCredentials.layer),
    Layer.provideMerge(host),
    Layer.provide(NodeServices.layer),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, input.environment ?? { AZURE_EXTENSION_DIR: "/ext" }),
    ),
    Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
  );
  const save = (tokens: Record<string, SettingsSecretValue>) =>
    TestSourceControlHost.TestSourceControlHostSettings.use((settings) =>
      settings.update({ sourceControlHosts: { "azure-devops": { tokens } } }),
    );
  return { git, run, layer, save };
}

const savedAcmeToken = Effect.gen(function* () {
  const credentials = yield* AzureDevOpsCredentials.AzureDevOpsCredentials;
  const token = yield* credentials.savedToken(ACME_REMOTE);
  return Option.map(token, Redacted.value).pipe(Option.getOrNull);
});

describe("AzureDevOpsCredentials", () => {
  it.effect("finds the token saved for an organization and no other", () => {
    const { layer, save } = setup();
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const credentials = yield* AzureDevOpsCredentials.AzureDevOpsCredentials;
      const acme = yield* credentials.savedToken(
        "https://dev.azure.com/acme/p1/_apis/git/repositories/r1/items",
      );
      assert.strictEqual(Option.map(acme, Redacted.value).pipe(Option.getOrNull), "acme-pat");
      assert.isTrue(
        Option.isNone(yield* credentials.savedToken("https://dev.azure.com/globex/p1/_git/r1")),
      );
    }).pipe(Effect.provide(layer));
  });

  const storedReadFailure = new ServerSettingsError({
    settingsPath: "/s",
    operation: "read-file",
  });

  const withUnreadableSecrets = (stored = false) =>
    Effect.gen(function* () {
      const host = yield* SourceControlHost.SourceControlHost;
      return yield* AzureDevOpsCredentials.make.pipe(
        Effect.provideService(SourceControlHost.SourceControlHost, {
          ...host,
          settings: {
            ...host.settings,
            ...(stored
              ? {
                  getStored: Effect.fail(storedReadFailure),
                }
              : {
                  resolveSecret: () =>
                    Effect.fail(new SettingsSecretUnresolvedError({ provider: "secret store" })),
                }),
          },
        }),
      );
    });

  it.effect.each([false, true])(
    "fails closed when settings cannot be read, stored snapshot: %s",
    (stored) => {
      const { layer, save } = setup({ origin: "git@ssh.dev.azure.com:v3/acme/p1/r1" });
      return Effect.gen(function* () {
        yield* save(savedTokens);
        const credentials = yield* withUnreadableSecrets(stored);
        const error = yield* Effect.flip(credentials.savedToken(ACME_REMOTE));
        assert.strictEqual(error._tag, "SettingsSecretUnresolvedError");
        assert.strictEqual(error.cause, stored ? storedReadFailure : undefined);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("ignores an unreadable secret store when no Azure DevOps token is saved", () => {
    const { layer } = setup({ origin: "git@ssh.dev.azure.com:v3/acme/p1/r1" });
    return Effect.gen(function* () {
      const credentials = yield* withUnreadableSecrets();
      assert.isTrue(Option.isNone(yield* credentials.savedToken(ACME_REMOTE)));
    }).pipe(Effect.provide(layer));
  });

  it.effect("ignores another organization's unreadable secret when no token is saved here", () => {
    const { layer, save } = setup();
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const credentials = yield* withUnreadableSecrets();
      assert.isTrue(Option.isNone(yield* credentials.savedToken(GLOBEX_REMOTE)));
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["\u2022".repeat(6), ""])(
    "distinguishes an unavailable stored PAT from an explicitly unset token: %s",
    (stored) => {
      const { layer } = setup({ origin: "git@ssh.dev.azure.com:v3/acme/p1/r1" });
      return Effect.gen(function* () {
        const host = yield* SourceControlHost.SourceControlHost;
        const settings = yield* host.settings.getStored;
        const credentials = yield* AzureDevOpsCredentials.make.pipe(
          Effect.provideService(SourceControlHost.SourceControlHost, {
            ...host,
            settings: {
              ...host.settings,
              getStored: Effect.succeed({
                ...settings,
                sourceControlHosts: {
                  "azure-devops": { tokens: { "dev.azure.com/acme": stored } },
                },
              }),
              resolveSecret: () => Effect.succeed(""),
            },
          }),
        );
        if (stored === "") assert.isTrue(Option.isNone(yield* credentials.savedToken(ACME_REMOTE)));
        else
          assert.strictEqual(
            (yield* Effect.flip(credentials.savedToken(ACME_REMOTE)))._tag,
            "SettingsSecretUnresolvedError",
          );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps the other organizations' tokens when one saved entry is malformed", () => {
    const { layer, save } = setup({ origin: "git@ssh.dev.azure.com:v3/acme/p1/r1" });
    return Effect.gen(function* () {
      yield* save({
        "dev.azure.com/acme": "acme-pat",
        "dev.azure.com/globex": 42 as unknown as SettingsSecretValue,
      });
      assert.strictEqual(yield* savedAcmeToken, "acme-pat");
      const credentials = yield* AzureDevOpsCredentials.AzureDevOpsCredentials;
      const error = yield* Effect.flip(
        credentials.savedToken("https://dev.azure.com/globex/p1/_git/r1"),
      );
      assert.strictEqual(error._tag, "SettingsSecretUnresolvedError");
    }).pipe(Effect.provide(layer));
  });
});

describe("AzureDevOpsCli with a saved token", () => {
  function setupWslViewer({
    listing,
    config,
  }: {
    readonly listing: string;
    readonly config: ReadonlyArray<typeof windowsOrganization>;
  }) {
    const { layer, run, save } = setup({ environment: wslEnvironment });
    run.mockImplementation(({ args }) =>
      Effect.succeed(
        TestSourceControlHost.processOutput(
          args[0] === "devops" ? listing : args[0] === "config" ? JSON.stringify(config) : "[]",
        ),
      ),
    );
    const http = vi.fn((request: HttpClientRequest.HttpClientRequest) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
    );
    const viewerLayer = AzureDevOpsPullRequestCli.layer.pipe(
      Layer.provide(
        AzureDevOpsRest.layer.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(http))),
        ),
      ),
      Layer.provideMerge(layer),
      Layer.provide(NodeServices.layer),
    );
    return { layer: viewerLayer, http, run, save };
  }

  it.effect.each(["readable", "unreadable"] as const)(
    "uses the CLI default organization outside Git with a %s saved token",
    (kind) => {
      const { git, layer, run, save } = setup();
      git.mockReturnValueOnce(
        Effect.succeed(
          TestSourceControlHost.processOutput("", {
            exitCode: ChildProcessSpawner.ExitCode(128),
            stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
          }),
        ),
      );
      run.mockReturnValueOnce(Effect.succeed(TestSourceControlHost.processOutput(fileDefaults)));

      return Effect.gen(function* () {
        yield* save(
          kind === "readable"
            ? savedTokens
            : {
                "dev.azure.com/acme": {
                  provider: SecretProviderId.make("missing"),
                  reference: "acme-pat",
                },
              },
        );
        const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
        const result = yield* Effect.result(
          cli.execute({
            cwd: "/outside-git",
            args: ["repos", "show", "--detect", "true", "--repository=demo"],
          }),
        );
        expect(run.mock.calls[0]?.[0].env).toBeUndefined();
        if (kind === "unreadable") {
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.strictEqual(result.failure._tag, "AzureDevOpsSavedTokenUnreadableError");
          }
          expect(run).toHaveBeenCalledTimes(1);
          return;
        }
        assert.strictEqual(result._tag, "Success");
        const command = run.mock.calls[1]?.[0];
        expect(command?.args).toEqual([
          "repos",
          "show",
          "--detect",
          "false",
          "--repository=demo",
          "--organization",
          "https://dev.azure.com/acme",
          "--project=Demo Project",
        ]);
        expect(command?.env).toEqual({
          AZURE_CONFIG_DIR: expect.stringContaining("t3code-az-"),
          AZURE_EXTENSION_DIR: "/ext",
          AZURE_DEVOPS_EXT_PAT: "acme-pat",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each([
    {
      name: "overrides both file defaults",
      defaults: fileDefaults,
      env: environmentDefaults,
      organization: "globex",
      project: "Environment Project",
    },
    {
      name: "uses an environment-only default",
      defaults: "",
      env: environmentDefaults,
      organization: "globex",
      project: "Environment Project",
    },
    {
      name: "clears the file organization with an empty override",
      defaults: fileDefaults,
      env: { [ORG_OVERRIDE]: "" },
      organization: null,
    },
    {
      name: "clears the file project with an empty override",
      defaults: fileDefaults,
      env: { [PROJECT_OVERRIDE]: "" },
      organization: "acme",
    },
    {
      name: "retains the explicit project even when the environment default is unusable",
      defaults: fileDefaults,
      env: { ...environmentDefaults, [PROJECT_OVERRIDE]: "@ignored" },
      organization: "globex",
      explicit: "--project=Explicit Project",
    },
  ])("$name", ({ defaults, env, organization, project, explicit }) => {
    const { layer, run, save } = setup({ environment: { AZURE_EXTENSION_DIR: "/ext", ...env } });
    run.mockReturnValueOnce(Effect.succeed(TestSourceControlHost.processOutput(defaults)));
    return Effect.gen(function* () {
      yield* save({ ...savedTokens, "dev.azure.com/globex": "globex-pat" });
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      const args = [
        "repos",
        "show",
        "--detect",
        "true",
        "--repository=demo",
        ...(explicit === undefined ? [] : [explicit]),
      ];
      yield* cli.execute({ cwd: "/outside-git", args });
      expect(run).toHaveBeenCalledTimes(2);
      const command = run.mock.calls[1]?.[0];
      expect(command?.args).toEqual(
        organization === null
          ? args
          : [
              ...args.map((arg) => (arg === "true" ? "false" : arg)),
              "--organization",
              `https://dev.azure.com/${organization}`,
              ...(project === undefined ? [] : [`--project=${project}`]),
            ],
      );
      assert.strictEqual(
        command?.env?.AZURE_DEVOPS_EXT_PAT,
        organization === null ? undefined : `${organization}-pat`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses to pin a file default when the CLI alone can see its override", () => {
    const { layer, run, save } = setup();
    run.mockReturnValueOnce(
      Effect.succeed(
        TestSourceControlHost.processOutput(
          `${fileDefaults}\nEnvironment variables:\n${ORG_OVERRIDE}\n`,
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* Effect.flip(cli.execute({ cwd: "/outside-git", args: DETECT_PR_LIST }));
      assert.strictEqual(error._tag, "AzureDevOpsRemoteDiscoveryError");
      expect(run).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["command", "viewer"] as const)(
    "uses the invoked CLI's WSL defaults for the %s when the Linux values differ",
    (consumer) => {
      const { layer, http, run, save } = setupWslViewer({
        listing: wslDefaultsListing,
        config: [windowsProject, windowsOrganization],
      });
      return Effect.gen(function* () {
        yield* save({ ...savedTokens, "dev.azure.com/globex": "globex-pat" });
        if (consumer === "viewer") {
          const viewer = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;
          yield* viewer.getViewer({ cwd: "/w" });
          expect(http.mock.calls[0]?.[0].url).toBe(
            "https://dev.azure.com/acme/_apis/connectionData?api-version=7.1-preview",
          );
        } else {
          const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
          yield* cli.execute({ cwd: "/w", args: DETECT_PR_LIST });
        }
        expect(run.mock.calls.map(([call]) => [call.command, call.cwd])).toEqual([
          ["az", "/w"],
          ["az", "/w"],
          ["az", "/w"],
        ]);
        const [, readOverrides, dependent] = run.mock.calls.map(([call]) => call);
        expect(readOverrides?.args).toEqual([
          "config",
          "get",
          "devops_ext__defaults",
          "--query",
          "[?name=='organization' || name=='project']",
          "--output",
          "json",
          "--only-show-errors",
        ]);
        expect(readOverrides?.env).toBeUndefined();
        expect(dependent?.args).toEqual(
          expect.arrayContaining([
            "--detect",
            "false",
            "--organization",
            windowsOrganization.value,
            "--project=Windows Project",
          ]),
        );
        expect(dependent?.env?.AZURE_DEVOPS_EXT_PAT).toBe("acme-pat");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each([
    { case: "no CLI organization", listing: "", config: [] },
    {
      case: "unavailable CLI project override",
      listing: wslDefaultsListing,
      config: [windowsOrganization],
    },
    {
      case: "cleared CLI project override",
      listing: wslDefaultsListing,
      config: [windowsOrganization, { ...windowsProject, value: "" }],
    },
  ])("stops commands and viewer lookup in WSL with $case", ({ listing, config }) => {
    const { layer, http, run, save } = setupWslViewer({ listing, config });
    return Effect.gen(function* () {
      const unreadable = { provider: SecretProviderId.make("missing"), reference: "token" };
      yield* save({ "dev.azure.com/acme": unreadable, "dev.azure.com/globex": unreadable });
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      const viewer = yield* AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli;
      const commandError = yield* Effect.flip(cli.execute({ cwd: "/w", args: DETECT_PR_LIST }));
      const viewerError = yield* Effect.flip(viewer.getViewer({ cwd: "/w" }));
      assert.strictEqual(commandError._tag, "AzureDevOpsRemoteDiscoveryError");
      assert.strictEqual(viewerError._tag, "AzureDevOpsRemoteDiscoveryError");
      expect(http).not.toHaveBeenCalled();
      expect(run.mock.calls.map(([call]) => call.operation)).toEqual(
        Array.from({ length: listing === "" ? 2 : 4 }, () => "AzureDevOpsCli.readDefaults"),
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the explicit project in WSL when the CLI default project cannot be read", () => {
    const { layer, run, save } = setupWslViewer({
      listing: wslDefaultsListing,
      config: [windowsOrganization],
    });
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* cli.execute({ cwd: "/w", args: [...DETECT_PR_LIST, "--project=Explicit Project"] });
      expect(run.mock.calls[1]?.[0].args).toContain("[?name=='organization']");
      expect(run.mock.calls[2]?.[0].args).toEqual([
        "repos",
        "pr",
        "list",
        "--detect",
        "false",
        "--project=Explicit Project",
        "--organization",
        windowsOrganization.value,
      ]);
      expect(run.mock.calls[2]?.[0].env?.AZURE_DEVOPS_EXT_PAT).toBe("acme-pat");
    }).pipe(Effect.provide(layer));
  });

  it.effect("prepares the Windows az credential environment in a simulated WSL host", () => {
    const { layer, run, save } = setup({
      origin: ACME_REMOTE,
      environment: { WSL_DISTRO_NAME: "TestDistro", WSLENV: "OTHER/l:AZURE_CONFIG_DIR/u" },
    });
    const windowsExtension = "C:\\Users\\example\\.azure\\cliextensions";
    run.mockReturnValueOnce(
      Effect.succeed(TestSourceControlHost.processOutput(`${windowsExtension}\\azure-devops\r\n`)),
    );
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* cli.execute({ cwd: "/w", args: DETECT_PR_LIST });
      expect(run.mock.calls[0]?.[0].args).toEqual([
        "extension",
        "show",
        "--name",
        "azure-devops",
        "--query",
        "path",
        "--output",
        "tsv",
        "--only-show-errors",
      ]);
      expect(run.mock.calls[0]?.[0].env).toBeUndefined();
      expect(run.mock.calls[1]?.[0].env).toEqual({
        AZURE_CONFIG_DIR: expect.stringContaining("t3code-az-"),
        AZURE_EXTENSION_DIR: windowsExtension,
        AZURE_DEVOPS_EXT_PAT: "acme-pat",
        WSLENV: "OTHER/l:AZURE_DEVOPS_EXT_PAT/w:AZURE_CONFIG_DIR/pw:AZURE_EXTENSION_DIR/w",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs nothing when the organization's saved secret cannot be read", () => {
    const { layer, run, save } = setup({ origin: "git@ssh.dev.azure.com:v3/acme/p1/r1" });
    return Effect.gen(function* () {
      yield* save({
        "dev.azure.com/acme": { provider: SecretProviderId.make("missing"), reference: "acme-pat" },
      });
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* Effect.flip(cli.execute({ cwd: "/w", args: DETECT_PR_LIST }));
      assert.strictEqual(error._tag, "AzureDevOpsSavedTokenUnreadableError");
      expect(run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["checkout", "explicit remote", "project remote"] as const)(
    "gives az the token for the %s organization",
    (source) => {
      const { layer, git, run, save } = setup({
        origin: ACME_REMOTE,
        pushUrl: GLOBEX_REMOTE,
        environment: {
          AZURE_EXTENSION_DIR: "/ext",
          [ORG_OVERRIDE]: "https://dev.azure.com/other",
          [PROJECT_OVERRIDE]: "Other Project",
        },
      });
      return Effect.gen(function* () {
        yield* save({ ...savedTokens, "dev.azure.com/globex": "globex-pat" });
        const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
        const execute = cli.execute({
          cwd: "/w",
          args: DETECT_PR_LIST,
          ...(source === "explicit remote" ? { remoteUrl: GLOBEX_REMOTE } : {}),
        });
        yield* source === "project remote"
          ? execute.pipe(Effect.provideService(PullRequestCheckoutRemote, GLOBEX_REMOTE))
          : execute;
        const command = run.mock.calls[0]?.[0];
        const env = command?.env;
        expect(command?.args).toEqual(
          expect.arrayContaining([
            "--detect",
            "false",
            "--organization",
            source === "checkout" ? "https://dev.azure.com/acme" : "https://dev.azure.com/globex",
            "--project=p1",
          ]),
        );
        expect(git).toHaveBeenCalledTimes(source === "checkout" ? 1 : 0);
        // A config directory with no az login accounts, so the extension cannot prefer one.
        expect(env).toEqual({
          AZURE_CONFIG_DIR: expect.stringContaining("t3code-az-"),
          AZURE_EXTENSION_DIR: "/ext",
          AZURE_DEVOPS_EXT_PAT: source === "checkout" ? "acme-pat" : "globex-pat",
        });
        expect(env?.AZURE_CONFIG_DIR).not.toContain(".azure");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("stops before launching az if checkout remote discovery fails", () => {
    const { git, layer, run, save } = setup({ origin: ACME_REMOTE });
    git.mockReturnValueOnce(
      Effect.succeed(
        TestSourceControlHost.processOutput("", { exitCode: ChildProcessSpawner.ExitCode(128) }),
      ),
    );
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* Effect.flip(cli.execute({ cwd: "/w", args: DETECT_PR_LIST }));
      assert.strictEqual(error._tag, "AzureDevOpsRemoteDiscoveryError");
      expect(git).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses an explicit organization even when the checkout points elsewhere", () => {
    const { git, layer, run, save } = setup({
      origin: ACME_REMOTE,
      environment: { ...wslEnvironment, [ORG_OVERRIDE]: "" },
    });
    return Effect.gen(function* () {
      yield* save({ ...savedTokens, "dev.azure.com/globex": "globex-pat" });
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* cli.execute({
        cwd: "/w",
        remoteUrl: ACME_REMOTE,
        args: [...DETECT_PR_LIST, "--org=https://dev.azure.com/globex"],
      });
      expect(git).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]?.[0].env?.AZURE_DEVOPS_EXT_PAT).toBe("globex-pat");
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves az's own credentials alone in another organization", () => {
    const { layer, run, save } = setup({ origin: "https://dev.azure.com/globex/p1/_git/r1" });
    return Effect.gen(function* () {
      yield* save(savedTokens);
      const cli = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* cli.execute({ cwd: "/w", args: DETECT_PR_LIST });
      expect(run.mock.calls[0]?.[0].env).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });
});
