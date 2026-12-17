import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import {
  DEFAULT_SERVER_SETTINGS,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import type {
  SourceControlCliDiscoverySpec,
  SourceControlManagedCliDiscoverySpec,
  SourceControlProviderDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const kind = SourceControlProviderKind.make;

class NotAnswered extends Schema.TaggedError<NotAnswered, { readonly brand: unique symbol }>()(
  "NotAnswered",
  {},
) {}

const linkSubject = (host: string) => () =>
  Effect.succeed({ title: `${host} subject`, body: null });

/** Only GitHub and GitLab read linked subjects, as in production. */
const PROVIDERS = [
  fakeSourceControlProvider("github", { resolveLink: linkSubject("github") }),
  fakeSourceControlProvider("gitlab", { resolveLink: linkSubject("gitlab") }),
  fakeSourceControlProvider("forgejo"),
  fakeSourceControlProvider("bitbucket"),
  fakeSourceControlProvider("azure-devops"),
  fakeSourceControlProvider("meituan", {
    issueBoard: {
      search: () => Effect.succeed({ issues: [], hasMore: false }),
      read: () => Effect.die("unused"),
      people: () => Effect.succeed([]),
      metadata: () => Effect.die("unused"),
      create: () => Effect.die("unused"),
      setState: () => Effect.void,
    },
    issues: { read: () => Effect.die("unused") },
  }),
];

/** A host CLI that claims every server it is signed in to, as `glab` does. */
const claimingCli = (claims: string): SourceControlCliDiscoverySpec => ({
  type: "cli",
  kind: kind(claims),
  label: claims,
  installHint: `Install ${claims}.`,
  executable: `${claims}-cli`,
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  remoteRefinementArgs: ({ provider }) => ["auth", "status", "--hostname", provider.name],
  parseAuth: () => ({
    status: "unknown",
    account: Option.none(),
    host: Option.none(),
    detail: Option.none(),
  }),
  refineUnknownRemote: ({ context, auth }) =>
    auth.stdout.includes(`Logged in to ${context.provider.name}`)
      ? { kind: kind(claims), name: `${claims} Self-Hosted`, baseUrl: context.provider.baseUrl }
      : null,
});

const managedCli = (
  claims: string,
  refine: SourceControlManagedCliDiscoverySpec["refineUnknownRemote"],
): SourceControlManagedCliDiscoverySpec => ({
  type: "managed-cli",
  kind: kind(claims),
  label: claims,
  installHint: `Install ${claims}.`,
  probe: () => Effect.die("unused"),
  refineUnknownRemote: refine,
});

const onPath = (command: string) => `/usr/bin/${command}`;

function makeRegistry(input: {
  readonly remotes: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
  }>;
  readonly isRepository?: () => boolean;
  readonly discovery?: ReadonlyArray<SourceControlProviderDiscoverySpec>;
  readonly run?: SourceControlHost.SourceControlHost["Service"]["process"]["run"];
  readonly readConfigValue?: SourceControlHost.SourceControlHost["Service"]["git"]["readConfigValue"];
  readonly settings?: Partial<ServerSettings.ServerSettingsService["Service"]>;
}) {
  const vcsProcessLayer = Layer.succeed(
    VcsProcess.VcsProcess,
    VcsProcess.VcsProcess.of({
      run: (processInput) => {
        const args = processInput.args[0] === "-C" ? processInput.args.slice(2) : processInput.args;
        if (args[0] === "rev-parse") {
          if (input.isRepository?.() === false) {
            return Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(128),
              stdout: "",
              stderr: "fatal: not a git repository",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed(
            TestSourceControlHost.processOutput(`true\n${processInput.cwd}\n\n`),
          );
        }
        if (args[0] === "remote" && args[1] === "-v") {
          const stdout = input.remotes
            .map(
              (remote) =>
                `${remote.name}\t${remote.url} (fetch)\n${remote.name}\t${remote.url} (push)\n`,
            )
            .join("");
          return Effect.succeed(TestSourceControlHost.processOutput(stdout));
        }
        return Effect.succeed(TestSourceControlHost.processOutput(""));
      },
    }),
  );

  const discovery = input.discovery ?? [claimingCli("gitlab")];
  return SourceControlProviderRegistry.makeWithProviders(
    PROVIDERS.map((provider) => ({
      kind: provider.kind,
      provider,
      discovery: discovery.find((spec) => spec.kind === provider.kind) ?? {
        type: "api",
        kind: provider.kind,
        label: provider.kind,
        installHint: "unused",
        probeAuth: Effect.succeed({
          status: "unknown",
          account: Option.none(),
          host: Option.none(),
          detail: Option.none(),
        }),
      },
    })),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        VcsDriverRegistry.layer.pipe(
          Layer.provide(vcsProcessLayer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        TestSourceControlHost.layer({
          ...(input.readConfigValue === undefined
            ? {}
            : { git: { readConfigValue: input.readConfigValue } }),
          process: {
            run: input.run ?? (() => Effect.succeed(TestSourceControlHost.processOutput(""))),
          },
        }),
        input.settings
          ? Layer.effect(
              ServerSettings.ServerSettingsService,
              Effect.map(ServerSettings.ServerSettingsService, (base) =>
                ServerSettings.ServerSettingsService.of({
                  ...base,
                  ...input.settings,
                }),
              ),
            ).pipe(Layer.provide(ServerSettings.ServerSettingsService.layerTest()))
          : ServerSettings.ServerSettingsService.layerTest(),
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-source-control-registry-test-",
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  );
}

const signedIn = (host: string) => () =>
  Effect.succeed(TestSourceControlHost.processOutput(`  ✓ Logged in to ${host} as user\n`));

it.effect.each(["meituanIntegrationEnabled", "meituanSourceControlEnabled"] as const)(
  "stops Meituan discovery and cached repository operations when %s is disabled",
  (setting) =>
    Effect.gen(function* () {
      let enabled = true;
      let requirementsEnabled = true;
      let probes = 0;
      const registry = yield* makeRegistry({
        remotes: [{ name: "origin", url: "git@git.sankuai.com:team/project.git" }],
        discovery: [
          {
            type: "api",
            kind: kind("meituan"),
            label: "Meituan Code",
            installHint: "unused",
            probeAuth: Effect.sync(() => {
              probes++;
              return {
                status: "unknown" as const,
                account: Option.none(),
                host: Option.none(),
                detail: Option.none(),
              };
            }),
          },
        ],
        settings: {
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            meituanIntegrationEnabled: true,
            meituanRequirementsEnabled: requirementsEnabled,
            [setting]: enabled,
          })),
          subscribeChanges: Effect.succeed(Stream.empty),
        },
      });
      yield* registry.discover;
      const before = yield* registry.resolve({ cwd: "/repo" });
      assert.strictEqual(before.kind, "meituan");
      enabled = false;
      assert.isFalse((yield* registry.discover).some((entry) => entry.kind === "meituan"));
      assert.strictEqual(probes, 1);
      const after = yield* registry.resolve({ cwd: "/repo" });
      assert.notStrictEqual(after, before);
      assert.strictEqual(Boolean(after.issueBoard), setting === "meituanSourceControlEnabled");
      assert.deepStrictEqual(
        yield* after.listChangeRequests({ cwd: "/repo", headSelector: "main", state: "open" }),
        [],
      );
      assert.strictEqual(yield* registry.get(kind("github")), PROVIDERS[0]);
      enabled = true;
      yield* registry.discover;
      assert.strictEqual(probes, 2);
      requirementsEnabled = false;
      const codeOnly = yield* registry.get(kind("meituan"));
      assert.strictEqual(codeOnly.issueBoard, undefined);
      assert.strictEqual(codeOnly.issues, undefined);
      assert.strictEqual(codeOnly.createChangeRequest, PROVIDERS[5]!.createChangeRequest);
      yield* registry.discover;
      assert.strictEqual(probes, 3);
    }),
);

it.effect("routes an unknown remote to the integration that claims its server", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@self-hosted.example.test:group/project.git" }],
      run: (input) => {
        asked.push([input.command, ...input.args].join(" "));
        return signedIn("self-hosted.example.test")();
      },
    });

    const handle = yield* registry.resolveHandle({ cwd: "/repo" });

    assert.strictEqual(handle.provider.kind, "gitlab");
    assert.deepStrictEqual(handle.context?.provider, {
      kind: kind("gitlab"),
      name: "gitlab Self-Hosted",
      baseUrl: "https://self-hosted.example.test",
    });
    assert.deepStrictEqual(asked, ["gitlab-cli auth status --hostname self-hosted.example.test"]);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("asks only the host that claims a remote to place it", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const remoteUrl = "https://github.com/team/project.git";
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        claimingCli("gitlab"),
        managedCli("github", ({ context }) =>
          Effect.sync(() => {
            asked.push("github");
            return { kind: kind("github"), name: "GitHub", baseUrl: context.provider.baseUrl };
          }),
        ),
      ],
      run: (input) => {
        asked.push(input.command);
        return signedIn("github.com")();
      },
    });

    const handle = yield* registry.resolveHandle({
      cwd: "/repo",
      context: {
        provider: { kind: kind("unknown"), name: "github.com", baseUrl: "https://github.com" },
        remoteName: "origin",
        remoteUrl,
      },
    });

    assert.strictEqual(handle.provider.kind, "github");
    assert.deepStrictEqual(asked, ["github"]);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("leaves an unknown remote at its server's address without running a missing CLI", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@code.example.test:team/project.git" }],
      run: () => Effect.die("A missing CLI must not be launched"),
    });
    const handle = yield* registry.resolveHandle({ cwd: "/repo" });
    assert.strictEqual(handle.provider.kind, kind("unknown"));
    assert.strictEqual(handle.context?.provider.baseUrl, "https://code.example.test");
  }).pipe(Effect.provideService(SpawnExecutableResolution, () => undefined)),
);

it.effect.each([
  ["github.com:team/project.git", "github"],
  ["gitlab.com:team/project.git", "gitlab"],
  ["gitlab.com:team/project.git", "gitlab"],
  ["code.example.test:team/project.git", "unknown"],
] as const)(
  "reads the host of an SSH remote that leaves its user to ssh config: %s",
  ([url, expected]) =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry({ remotes: [{ name: "origin", url }] });

      const handle = yield* registry.resolveHandle({ cwd: "/repo" });

      assert.strictEqual(handle.provider.kind, kind(expected));
      assert.strictEqual(handle.context?.remoteUrl, url);
    }),
);

it.effect("falls back to a non-origin remote when origin is not configured", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "upstream", url: "https://gitlab.com/acme/team/repo" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "gitlab");
  }),
);

it.effect("uses a grouping hint only for the selected issue remote", () =>
  Effect.gen(function* () {
    const upstream = { name: "upstream", url: "git@work.alias:vendor/product.git" };
    const issueRemoteHint = {
      remoteName: upstream.name,
      remoteUrl: upstream.url,
      provider: { kind: kind("github"), name: "GitHub", baseUrl: "https://github.com" },
    };
    const fork = { name: "work", url: "https://gitlab.com/team/fork.git" };
    const remotes = [upstream, fork];
    const registry = yield* makeRegistry({ remotes });
    const lookup = registry.resolveHandle({ cwd: "/repo", issueRemoteHint, refresh: true });
    expect((yield* lookup).context).toMatchObject({
      remoteUrl: fork.url,
      provider: { kind: "gitlab" },
    });
    const namedFork = { name: "work", url: "https://github.com/team/fork.git" };
    remotes.splice(
      0,
      2,
      { name: "upstream", url: "https://gitlab.com/vendor/product.git" },
      namedFork,
    );
    expect((yield* lookup).context?.remoteUrl).toBe(namedFork.url);
    remotes.splice(0, 2, upstream, fork);
    remotes.push({ name: "backup", url: "https://github.com/other/repo.git" });
    expect((yield* lookup).context).toBeNull();
    remotes.splice(1);
    expect((yield* lookup).context).toEqual(issueRemoteHint);
  }),
);

it.effect(
  "treats a non-repository directory as having no issue remote without caching the absence",
  () =>
    Effect.gen(function* () {
      let isRepository = false;
      const registry = yield* makeRegistry({
        remotes: [{ name: "origin", url: "https://github.com/team/project.git" }],
        isRepository: () => isRepository,
      });

      const missing = yield* registry.resolveHandle({ cwd: "/folder", issueRemoteHint: null });
      assert.isNull(missing.context);
      assert.strictEqual(missing.provider.kind, "unknown");

      isRepository = true;
      const initialized = yield* registry.resolveHandle({ cwd: "/folder", issueRemoteHint: null });
      assert.strictEqual(initialized.provider.kind, "github");
      assert.strictEqual(initialized.context?.remoteUrl, "https://github.com/team/project.git");
    }),
);

it.effect(
  "routes linked subjects to the host that serves them, independently of the checkout",
  () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry({
        remotes: [{ name: "origin", url: "https://github.com/unrelated/checkout.git" }],
      });
      for (const [url, host] of [
        ["https://github.com/team/project/issues/1", "github"],
        ["https://gitlab.com/team/sub/project/-/merge_requests/2", "gitlab"],
      ] as const) {
        const lookup = yield* registry.resolveLink({ cwd: "/unrelated", url: new URL(url) });
        assert.ok(lookup);
        assert.deepStrictEqual(yield* lookup, { title: `${host} subject`, body: null });
      }
      for (const url of [
        "https://example.test/team/project/issues/1",
        "https://codeberg.org/team/project/issues/1",
        "https://bitbucket.org/team/project/pull-requests/1",
        "https://dev.azure.com/org/project/_git/repo/pullrequest/1",
        "http://github.com/team/project/issues/1",
        "https://user:secret@github.com/team/project/issues/1",
      ]) {
        assert.strictEqual(
          yield* registry.resolveLink({ cwd: "/unrelated", url: new URL(url) }),
          undefined,
          url,
        );
      }
    }),
);

const notFound = (command: string, cwd: string) =>
  new VcsProcessSpawnError({
    operation: "test",
    command,
    cwd,
    cause: PlatformError.systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn" }),
  });

const resolveUnknown = (
  registry: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"],
  repository: string,
) =>
  registry.resolveHandle({
    cwd: `/${repository}`,
    context: {
      provider: {
        kind: kind("unknown"),
        name: "git.example.internal",
        baseUrl: "https://git.example.internal",
      },
      remoteName: "origin",
      remoteUrl: `git@Git.Example.Internal:team/${repository}.git`,
    },
  });

it.effect("asks once for every checkout of a server no integration claims", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const release = yield* Deferred.make<void>();
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        claimingCli("gitlab"),
        managedCli("github", ({ context }) => {
          asked.push(`managed ${context.provider.name}`);
          return Effect.succeed(null);
        }),
      ],
      run: ({ command, args, cwd }) => {
        asked.push([command, ...args].join(" "));
        return Deferred.await(release).pipe(Effect.andThen(Effect.fail(notFound(command, cwd))));
      },
    });

    const started = yield* Effect.forEach(["a", "b", "c"], () => Deferred.make<void>());
    const callers = yield* Effect.forEach(
      ["a", "b", "c"],
      (repository, index) =>
        Deferred.succeed(started[index]!, undefined).pipe(
          Effect.andThen(resolveUnknown(registry, repository)),
        ),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* Effect.forEach(started, Deferred.await);
    yield* Deferred.succeed(release, undefined);
    const handles = yield* Fiber.join(callers);
    yield* resolveUnknown(registry, "d");
    assert.deepStrictEqual(
      handles.map((handle) => handle.provider.kind),
      ["unknown", "unknown", "unknown"],
    );
    const once = asked.slice();
    assert.sameMembers(once, [
      "managed git.example.internal",
      "gitlab-cli auth status --hostname git.example.internal",
    ]);

    yield* TestClock.adjust("59 minutes");
    yield* resolveUnknown(registry, "a");
    assert.deepStrictEqual(asked, once);

    yield* TestClock.adjust("1 minute");
    yield* resolveUnknown(registry, "a");
    assert.deepStrictEqual(asked, [...once, ...once]);
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, onPath),
    Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
  ),
);

it.effect.each(["./bin", ""])("identifies the same host per checkout for PATH entry %j", (entry) =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const registry = yield* makeRegistry({
      remotes: [],
      run: ({ cwd, command }) => {
        asked.push(cwd);
        return cwd === "/with-cli"
          ? Effect.succeed(TestSourceControlHost.processOutput("Logged in to git.example.internal"))
          : Effect.fail(notFound(command, cwd));
      },
    });
    assert.strictEqual((yield* resolveUnknown(registry, "without-cli")).provider.kind, "unknown");
    assert.strictEqual((yield* resolveUnknown(registry, "with-cli")).provider.kind, "gitlab");
    assert.strictEqual((yield* resolveUnknown(registry, "without-cli")).provider.kind, "unknown");
    assert.deepEqual(asked, ["/without-cli", "/with-cli"]);
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, onPath),
    Effect.provideService(HostProcess.Environment, {
      PATH: `/usr/bin:${entry}`,
    }),
  ),
);

it.effect("asks again after a check that could not answer", () =>
  Effect.gen(function* () {
    let asks = 0;
    let managedAsks = 0;
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        claimingCli("gitlab"),
        managedCli("github", () => {
          managedAsks += 1;
          return Effect.fail(new NotAnswered());
        }),
      ],
      run: ({ command, cwd }) => {
        asks += 1;
        return Effect.fail(
          new VcsProcessTimeoutError({ operation: "test", command, cwd, timeoutMs: 1 }),
        );
      },
    });
    yield* resolveUnknown(registry, "a");
    yield* resolveUnknown(registry, "b");
    assert.strictEqual(asks, 2);
    assert.strictEqual(managedAsks, 2);
    const strict = yield* registry
      .resolveRepositoryContext({
        cwd: "/repo",
        context: {
          provider: {
            kind: kind("unknown"),
            name: "forge.example.test",
            baseUrl: "https://forge.example.test",
          },
          remoteName: "origin",
          remoteUrl: "https://forge.example.test/team/web.git",
        },
      })
      .pipe(Effect.result);
    assert.strictEqual(strict._tag, "Failure");
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("asks again once Settings change", () =>
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
    const handled = yield* Deferred.make<void>();
    let claims = false;
    const registry = yield* makeRegistry({
      remotes: [],
      settings: {
        subscribeChanges: PubSub.subscribe(changes).pipe(
          Effect.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.flatMap((settings) =>
                Stream.concat(
                  Stream.make(settings),
                  Stream.fromEffectDrain(Deferred.succeed(handled, undefined)),
                ),
              ),
            ),
          ),
        ),
      },
      discovery: [
        managedCli("github", ({ context }) =>
          Effect.succeed(
            claims
              ? { kind: kind("github"), name: "GitHub", baseUrl: context.provider.baseUrl }
              : null,
          ),
        ),
      ],
    });
    assert.strictEqual((yield* resolveUnknown(registry, "a")).provider.kind, "unknown");
    claims = true;
    assert.strictEqual((yield* resolveUnknown(registry, "b")).provider.kind, "unknown");

    yield* PubSub.publish(changes, DEFAULT_SERVER_SETTINGS);
    yield* Deferred.await(handled);
    assert.strictEqual((yield* resolveUnknown(registry, "c")).provider.kind, "github");
  }),
);

it.effect("asks again once discovery finds a new sign-in, not on every discovery", () =>
  Effect.gen(function* () {
    let signedIn = false;
    let refinements = 0;
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        {
          ...claimingCli("gitlab"),
          parseAuth: () => ({
            status: signedIn ? "authenticated" : "unauthenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          }),
        },
      ],
      run: ({ args }) => {
        if (args.includes("--hostname")) refinements += 1;
        return Effect.succeed(
          TestSourceControlHost.processOutput(
            signedIn ? "  ✓ Logged in to git.example.internal as user\n" : "",
          ),
        );
      },
    });
    yield* registry.discover;
    assert.strictEqual((yield* resolveUnknown(registry, "a")).provider.kind, "unknown");
    yield* registry.discover;
    assert.strictEqual((yield* resolveUnknown(registry, "b")).provider.kind, "unknown");
    assert.strictEqual(refinements, 1);

    signedIn = true;
    yield* registry.discover;
    assert.strictEqual((yield* resolveUnknown(registry, "c")).provider.kind, "gitlab");
    assert.strictEqual(refinements, 2);
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, onPath),
    Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
  ),
);

it.effect("bounds each provider discovery probe so one stalled CLI does not hold the answer", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        {
          type: "managed-cli",
          kind: kind("github"),
          label: "GitHub",
          installHint: "Install GitHub.",
          probe: () => Effect.never,
          refineUnknownRemote: () => Effect.succeed(null),
        },
        claimingCli("gitlab"),
      ],
    });
    const discovering = yield* registry.discover.pipe(Effect.forkChild);
    yield* TestClock.adjust("5 seconds");
    const items = yield* Fiber.join(discovering);
    const github = items.find((item) => item.kind === kind("github"));
    assert.strictEqual(github?.status, "missing");
    assert.match(
      Option.getOrElse(github?.detail ?? Option.none<string>(), () => ""),
      /timed out/i,
    );
    assert.strictEqual(items.find((item) => item.kind === kind("gitlab"))?.status, "available");
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("answers discovery without waiting on a hosting API that stalls", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        claimingCli("gitlab"),
        {
          type: "api",
          kind: kind("bitbucket"),
          label: "Bitbucket",
          installHint: "unused",
          probeAuth: Effect.never,
        },
      ],
    });
    const discovering = yield* registry.discover.pipe(Effect.forkChild);
    yield* TestClock.adjust("3 seconds");
    const items = yield* Fiber.join(discovering);
    const bitbucket = items.find((item) => item.kind === "bitbucket");
    assert.strictEqual(bitbucket?.status, "available");
    assert.strictEqual(bitbucket?.auth.status, "unknown");
    assert.strictEqual(items.find((item) => item.kind === "gitlab")?.status, "available");
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);
