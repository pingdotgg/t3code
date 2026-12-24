import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessSpawnError, VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type {
  SourceControlCliDiscoverySpec,
  SourceControlManagedCliDiscoverySpec,
  SourceControlProviderDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const kind = SourceControlProviderKind.make;

const linkSubject = (host: string) => () =>
  Effect.succeed({ title: `${host} subject`, body: null });

/** Only GitHub and GitLab read linked subjects, as in production. */
const PROVIDERS = [
  fakeSourceControlProvider("github", { resolveLink: linkSubject("github") }),
  fakeSourceControlProvider("gitlab", { resolveLink: linkSubject("gitlab") }),
  fakeSourceControlProvider("forgejo"),
  fakeSourceControlProvider("bitbucket"),
  fakeSourceControlProvider("azure-devops"),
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
  readonly discovery?: ReadonlyArray<SourceControlProviderDiscoverySpec>;
  readonly run?: SourceControlHost.SourceControlHost["Service"]["process"]["run"];
  readonly settings?: Partial<ServerSettings.ServerSettingsService["Service"]>;
}) {
  const vcsProcessLayer = Layer.succeed(
    VcsProcess.VcsProcess,
    VcsProcess.VcsProcess.of({
      run: (processInput) => {
        const args = processInput.args[0] === "-C" ? processInput.args.slice(2) : processInput.args;
        if (args[0] === "rev-parse") {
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

const signedIn = (host: string) =>
  Effect.succeed(TestSourceControlHost.processOutput(`  ✓ Logged in to ${host} as user\n`));

it.effect("routes an unknown remote to the integration that claims its server", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const registry = yield* makeRegistry({
      remotes: [{ name: "origin", url: "git@self-hosted.example.test:group/project.git" }],
      run: (input) => {
        asked.push([input.command, ...input.args].join(" "));
        return signedIn("self-hosted.example.test");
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
    const remoteUrl = "https://codeberg.org/team/project.git";
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        claimingCli("gitlab"),
        managedCli("forgejo", ({ context }) =>
          Effect.sync(() => {
            asked.push("forgejo");
            return { kind: kind("forgejo"), name: "Codeberg", baseUrl: context.provider.baseUrl };
          }),
        ),
      ],
      run: (input) => {
        asked.push(input.command);
        return signedIn("codeberg.org");
      },
    });

    const handle = yield* registry.resolveHandle({
      cwd: "/repo",
      context: {
        provider: { kind: kind("unknown"), name: "codeberg.org", baseUrl: "https://codeberg.org" },
        remoteName: "origin",
        remoteUrl,
      },
    });

    assert.strictEqual(handle.provider.kind, "forgejo");
    assert.deepStrictEqual(asked, ["forgejo"]);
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

it.effect("reads the host of an SSH remote that leaves its user to ssh config", () =>
  Effect.gen(function* () {
    const url = "github.com:team/project.git";
    const registry = yield* makeRegistry({ remotes: [{ name: "origin", url }] });

    const handle = yield* registry.resolveHandle({ cwd: "/repo" });

    assert.strictEqual(handle.provider.kind, kind("github"));
    assert.strictEqual(handle.context?.remoteUrl, url);
  }),
);

it.effect("falls back to a non-origin remote when origin is not configured", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      remotes: [{ name: "upstream", url: "https://dev.azure.com/acme/project/_git/repo" }],
    });

    const provider = yield* registry.resolve({ cwd: "/repo" });

    assert.strictEqual(provider.kind, "azure-devops");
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
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

/** A host CLI whose own files still name a server that does not answer, as `glab config` does. */
const offlineClaimingCli = (claims: string): SourceControlCliDiscoverySpec => ({
  ...claimingCli(claims),
  offlineRemoteArgs: ({ provider }) => [["config", "get", "user", "--host", provider.name]],
  refineOfflineRemote: ({ context, outputs }) =>
    outputs[0]?.trim()
      ? { kind: kind(claims), name: `${claims} Self-Hosted`, baseUrl: context.provider.baseUrl }
      : null,
});

const timedOut = ({ operation, command, cwd }: VcsProcess.VcsProcessInput) =>
  Effect.fail(new VcsProcessTimeoutError({ operation, command, cwd, timeoutMs: 5_000 }));

it.effect("prefers a server that answers over a login for a server that does not", () =>
  Effect.gen(function* () {
    let probes = 0;
    const registry = yield* makeRegistry({
      remotes: [],
      discovery: [
        offlineClaimingCli("gitlab"),
        managedCli("forgejo", ({ context }) =>
          Effect.succeed({
            kind: kind("forgejo"),
            name: "Forgejo",
            baseUrl: context.provider.baseUrl,
          }),
        ),
      ],
      run: (input) => {
        if (input.args[0] === "config") return signedIn("unused");
        probes += 1;
        return timedOut(input);
      },
    });

    const handle = yield* resolveUnknown(registry, "a");
    assert.strictEqual(handle.provider.kind, "forgejo");
    assert.strictEqual(handle.offlineProvider, undefined);
    // The earlier host may still claim the server once it answers, so it is asked again.
    yield* TestClock.adjust("1 second");
    assert.strictEqual((yield* resolveUnknown(registry, "b")).provider.kind, "forgejo");
    assert.strictEqual(probes, 2);
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect.each([
  { name: "its CLI's files name", spec: offlineClaimingCli("gitlab"), named: "gitlab" },
  { name: "nothing names", spec: claimingCli("gitlab"), named: undefined },
] as const)(
  "a status read does not wait again on an unanswering server that $name until it answers",
  ({ spec, named }) =>
    Effect.gen(function* () {
      let host: "down" | "stalled" | "up" = "down";
      let probes = 0;
      const stalled = yield* Deferred.make<void>();
      const registry = yield* makeRegistry({
        remotes: [],
        discovery: [spec],
        run: (input) => {
          if (input.args[0] === "config") return signedIn("unused");
          probes += 1;
          return (host === "stalled" ? Deferred.await(stalled) : Effect.void).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                host === "up" ? signedIn("git.example.internal") : timedOut(input),
              ),
            ),
          );
        },
      });
      const kinds = (
        handle: SourceControlProviderRegistry.SourceControlProviderHandle,
      ): ReadonlyArray<string | undefined> => [
        handle.provider.kind,
        handle.context?.provider.kind,
        handle.offlineProvider?.kind,
      ];
      const unanswered = ["unknown", "unknown", named];
      const statusRead = (repository: string) =>
        resolveUnknown(registry, repository).pipe(
          Effect.provideService(SourceControlProviderRegistry.StatusRead, true),
        );

      assert.deepStrictEqual(kinds(yield* statusRead("a")), unanswered);
      yield* TestClock.adjust("4 seconds");
      assert.deepStrictEqual(kinds(yield* statusRead("b")), unanswered);
      assert.strictEqual(probes, 1);

      // Still down: reads share one probe and wait only through its first second.
      yield* TestClock.adjust("1 second");
      host = "stalled";
      const reads = yield* Effect.forEach(["a", "b"], (name) => statusRead(name), {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual((yield* Fiber.join(reads)).map(kinds), [unanswered, unanswered]);
      assert.deepStrictEqual(kinds(yield* statusRead("a")), unanswered);
      assert.strictEqual(probes, 2);
      assert.strictEqual(registry.unknownRemoteGeneration(), 0);
      assert.strictEqual(registry.hasUnansweredRemote(), true);

      // Back up: the next read uses the host, and a settled answer is not asked for again.
      host = "up";
      yield* Deferred.succeed(stalled, undefined);
      yield* Effect.yieldNow;
      assert.strictEqual(registry.unknownRemoteGeneration(), 1);
      assert.strictEqual(registry.hasUnansweredRemote(), true);
      const answered = ["gitlab", "gitlab", undefined];
      assert.deepStrictEqual(kinds(yield* statusRead("a")), answered);
      assert.strictEqual(registry.hasUnansweredRemote(), false);
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(kinds(yield* statusRead("b")), answered);
      assert.strictEqual(probes, 2);
    }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("an action waits for a server that had not answered, past what a status read does", () =>
  Effect.gen(function* () {
    let answersIn: "never" | "1500 millis" = "never";
    let probes = 0;
    const registry = yield* makeRegistry({
      remotes: [],
      run: (input) => {
        probes += 1;
        return answersIn === "never"
          ? timedOut(input)
          : Effect.sleep(answersIn).pipe(Effect.andThen(signedIn("git.example.internal")));
      },
    });
    const status = resolveUnknown(registry, "a").pipe(
      Effect.provideService(SourceControlProviderRegistry.StatusRead, true),
    );

    assert.strictEqual((yield* status).provider.kind, "unknown");
    yield* TestClock.adjust("1 minute");
    answersIn = "1500 millis";
    const reads = yield* Effect.all([status, resolveUnknown(registry, "a")], {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("1500 millis");
    assert.deepStrictEqual(
      (yield* Fiber.join(reads)).map((handle) => handle.provider.kind),
      ["unknown", "gitlab"],
    );
    // Nothing the status read was given outlives the answer.
    assert.strictEqual((yield* status).provider.kind, "gitlab");
    assert.strictEqual(probes, 2);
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
