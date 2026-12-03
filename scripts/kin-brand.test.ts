import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestConsole from "effect/testing/TestConsole";

import { kinBrand } from "./kin-brand.ts";
import { brandSource, matchesAny, parseBrandRules } from "./lib/kinBrandEngine.ts";
import { applyGuards, GUARDS, type Guard } from "./lib/kinBrandGuards.ts";
import { decodeBrandVersion } from "./lib/kinBrandVersion.ts";

// Real git and a real filesystem, so these run on the wall clock.
const TestLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

const RULES = `text:
  - files: [app/name.ts]
    from: T3 Code
    to: Kin
ignore: []
leaks:
  allow: []
`;

/** A git repo with one tracked file and the untracked branding folder, like a real checkout. */
const makeRepo = Effect.fn("makeRepo")(function* (options: {
  readonly rules?: string;
  readonly assets?: Record<string, string>;
  readonly app?: string;
  readonly files?: Record<string, string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "kin-brand-test-" });
  const repo = path.join(root, "repo");
  yield* fs.makeDirectory(path.join(repo, "app"), { recursive: true });
  yield* fs.writeFileString(
    path.join(repo, "app/name.ts"),
    options.app ?? 'export const name = "T3 Code";\n',
  );
  for (const [file, content] of Object.entries(options.files ?? {})) {
    yield* fs.makeDirectory(path.dirname(path.join(repo, file)), { recursive: true });
    yield* fs.writeFileString(path.join(repo, file), content);
  }
  yield* fs.makeDirectory(path.join(repo, "branding/assets"), { recursive: true });
  yield* fs.writeFileString(path.join(repo, "branding/rules.yaml"), options.rules ?? RULES);
  for (const [file, content] of Object.entries(options.assets ?? {})) {
    const destination = path.join(repo, "branding/assets", file);
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.writeFileString(destination, content);
  }
  for (const args of [
    ["init", "-q"],
    ["add", "app", ...Object.keys(options.files ?? {})],
  ]) {
    yield* spawner.string(ChildProcess.make("git", args, { cwd: repo }));
  }
  return { root, repo };
});

const brand = (
  repo: string,
  target: string,
  options: {
    readonly check?: boolean;
    readonly updateDriftBaseline?: boolean;
    readonly guards?: ReadonlyArray<Guard>;
    readonly useDefaultGuards?: boolean;
    readonly scan?: boolean;
    readonly scope?: ReadonlyArray<string>;
    readonly inPlace?: boolean;
  } = {},
) =>
  kinBrand({
    scan: options.scan ?? false,
    scope: options.scope ?? [],
    inPlace: options.inPlace ?? false,
    repoRoot: repo,
    target: Option.some(target),
    rules: Option.none(),
    check: options.check ?? false,
    updateDriftBaseline: options.updateDriftBaseline ?? false,
    skipTypecheck: true,
    ...(options.useDefaultGuards ? {} : { guards: options.guards ?? [] }),
  });

const sha256 = (text: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );

const failure = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("kin-brand", () => {
  it.live("brands the copy and leaves the checkout alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, repo } = yield* makeRepo({});
      const target = path.join(root, "kin");
      yield* brand(repo, target);
      assert.strictEqual(
        yield* fs.readFileString(path.join(target, "app/name.ts")),
        'export const name = "Kin";\n',
      );
      assert.strictEqual(
        yield* fs.readFileString(path.join(repo, "app/name.ts")),
        'export const name = "T3 Code";\n',
      );
      assert.isTrue(yield* fs.exists(path.join(target, "branding/rules.yaml")));
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("fails on a rule that matches nothing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, repo } = yield* makeRepo({
        rules: RULES.replace(
          "ignore:",
          "  - files: [app/name.ts]\n    from: Gone\n    to: Kin\nignore:",
        ),
      });
      const message = yield* failure(brand(repo, path.join(root, "kin")));
      assert.include(message, 'rule matches nothing: app/name.ts: "Gone" -> "Kin"');
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("fails on upstream identity no allow entry covers", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const app = 'export const name = "T3 Code";\nexport const link = "t3code://pair";\n';
      const { root, repo } = yield* makeRepo({ app });
      const message = yield* failure(brand(repo, path.join(root, "kin")));
      assert.include(message, 'app/name.ts:2 [scheme-link] "t3code://pair"');
      // The scan that branch checks run finds it too, in place, without a copy.
      const scanned = yield* failure(brand(repo, path.join(root, "scan"), { scan: true }));
      assert.include(scanned, 'app/name.ts:2 [scheme-link] "t3code://pair"');
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(path.join(root, "scan")));

      const allowed = yield* makeRepo({
        app,
        rules: RULES.replace("allow: []", "allow:\n    - reason: test\n      files: [app/**]"),
      });
      yield* brand(allowed.repo, path.join(allowed.root, "kin"));

      // A whole-file ignore skips rules and drift, not the leak scan.
      const ignored = yield* makeRepo({
        files: { "app/tool.ts": 'export const site = "https://t3.codes";\n' },
        rules: RULES.replace("ignore: []", "ignore:\n  - reason: test\n    files: [app/tool.ts]"),
      });
      assert.include(
        yield* failure(brand(ignored.repo, path.join(ignored.root, "kin"))),
        'app/tool.ts:1 [t3-domain] "https://t3.codes"',
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("fails on a guard whose file the copy doesn't have", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, repo } = yield* makeRepo({});
      const guards = [{ file: "app/gone.ts", reason: "test", function: "f" }];
      const message = yield* failure(brand(repo, path.join(root, "kin"), { guards }));
      assert.include(message, "guard not applied: app/gone.ts is missing from the copy");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("fails on an asset with no file to replace", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, repo } = yield* makeRepo({ assets: { "app/missing.png": "x" } });
      const message = yield* failure(brand(repo, path.join(root, "kin")));
      assert.include(message, "asset replaces nothing: app/missing.png");

      // Named in addAssets, a new file is copied in and scanned; once the checkout has that path
      // it must be reviewed.
      const fs = yield* FileSystem.FileSystem;
      const added = yield* makeRepo({
        assets: { "app/layer.svg": "<svg/>", "app/name.ts": "x" },
        rules: RULES.replace("leaks:", "addAssets: [app/layer.svg, app/name.ts]\nleaks:"),
      });
      assert.include(
        yield* failure(brand(added.repo, path.join(added.root, "kin"))),
        "addAssets names app/name.ts, but the copy now has that file",
      );
      const leaky = yield* makeRepo({
        assets: { "app/layer.svg": '<svg><a href="https://t3.codes"/></svg>' },
        rules: RULES.replace("leaks:", "addAssets: [app/layer.svg]\nleaks:"),
      });
      assert.include(
        yield* failure(brand(leaky.repo, path.join(leaky.root, "kin"))),
        'app/layer.svg:1 [t3-domain] "https://t3.codes"',
      );
      const fresh = yield* makeRepo({
        assets: { "app/layer.svg": "<svg/>" },
        rules: RULES.replace("leaks:", "addAssets: [app/layer.svg, app/gone.svg]\nleaks:"),
      });
      assert.include(
        yield* failure(brand(fresh.repo, path.join(fresh.root, "kin"))),
        "addAssets names app/gone.svg, but branding/assets has no such file",
      );
      const ok = yield* makeRepo({
        assets: { "app/layer.svg": "<svg/>" },
        rules: RULES.replace("leaks:", "addAssets: [app/layer.svg]\nleaks:"),
      });
      yield* brand(ok.repo, path.join(ok.root, "kin"));
      assert.strictEqual(
        yield* fs.readFileString(path.join(ok.root, "kin", "app/layer.svg")),
        "<svg/>",
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("refuses a target it didn't make, inside the checkout, or around it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, repo } = yield* makeRepo({});
      const occupied = path.join(root, "occupied");
      yield* fs.makeDirectory(occupied);
      yield* fs.writeFileString(path.join(occupied, "keep.txt"), "mine");

      assert.include(yield* failure(brand(repo, occupied)), "was not made by kin-brand");
      assert.strictEqual(yield* fs.readFileString(path.join(occupied, "keep.txt")), "mine");
      assert.include(yield* failure(brand(repo, path.join(repo, "out"))), "inside the checkout");
      assert.include(yield* failure(brand(repo, root)), "contains the checkout");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("refuses to write through a symlink in the copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { root, repo } = yield* makeRepo({ assets: { "app/link/name.ts": "x" } });
      const outside = path.join(root, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(path.join(outside, "name.ts"), "outside");
      yield* fs.symlink(outside, path.join(repo, "app/link"));
      yield* spawner.string(ChildProcess.make("git", ["add", "app/link"], { cwd: repo }));

      const message = yield* failure(brand(repo, path.join(root, "kin")));
      assert.include(message, "through the symlink");
      assert.strictEqual(yield* fs.readFileString(path.join(outside, "name.ts")), "outside");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("copies a link that git checked out as a plain file, as on Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { root, repo } = yield* makeRepo({});
      const git = (...args: ReadonlyArray<string>) =>
        spawner.string(ChildProcess.make("git", args, { cwd: repo }));
      yield* fs.writeFileString(path.join(repo, "app/alias.ts"), "name.ts");
      const blob = (yield* git("hash-object", "-w", "app/alias.ts")).trim();
      yield* git("update-index", "--add", "--cacheinfo", `120000,${blob},app/alias.ts`);

      const target = path.join(root, "kin");
      yield* brand(repo, target);
      assert.strictEqual(yield* fs.readLink(path.join(target, "app/alias.ts")), "name.ts");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("fails on new drift, counts duplicates, and reports gone entries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, repo } = yield* makeRepo({ files: { "app/other.ts": 'f("Open t3code");\n' } });
      const target = path.join(root, "kin");
      const baseline = path.join(repo, "branding/drift-baseline.txt");
      const entry = 'app/other.ts: "Open t3code"';

      assert.include(yield* failure(brand(repo, target, { check: true })), `new upstream text`);
      assert.include(yield* failure(brand(repo, target, { check: true })), entry);

      yield* brand(repo, target, { check: true, updateDriftBaseline: true });
      assert.include(yield* fs.readFileString(baseline), 'app/other.ts\t"Open t3code"\n');
      yield* brand(repo, target, { check: true });

      // A second identical literal in the same file is new, not a repeat of the known one.
      yield* fs.writeFileString(
        path.join(repo, "app/other.ts"),
        'f("Open t3code");\nf("Open t3code");\n',
      );
      const duplicate = yield* failure(brand(repo, target, { check: true }));
      assert.include(duplicate, "1 problem(s)");
      assert.include(duplicate, entry);

      yield* fs.writeFileString(path.join(repo, "app/other.ts"), 'f("Open Kin");\n');
      yield* brand(repo, target, { check: true });
      const logs = (yield* TestConsole.logLines).map(String);
      assert.isTrue(
        logs.some((line) => line.includes("1 baseline entries are gone") && line.includes(entry)),
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("removes listed files and fails on a remove entry that matches nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const remove = (glob: string) =>
        RULES.replace("leaks:", `remove:\n  - reason: test\n    files: [${glob}]\nleaks:`);
      const { root, repo } = yield* makeRepo({
        rules: remove("app/claim.json"),
        files: { "app/claim.json": "{}" },
      });
      const target = path.join(root, "kin");
      yield* brand(repo, target);
      assert.isFalse(yield* fs.exists(path.join(target, "app/claim.json")));
      assert.isTrue(yield* fs.exists(path.join(repo, "app/claim.json")));

      const none = yield* makeRepo({ rules: remove("app/gone.json") });
      assert.include(
        yield* failure(brand(none.repo, path.join(none.root, "kin"))),
        "remove matches nothing: app/gone.json",
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("copies a source-file asset only while upstream's file has the recorded hash", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const upstream = "export const Mark = () => <b>T3</b>;\n";
      const withHash = (hash: string) =>
        RULES.replace("leaks:", `sourceAssets:\n  app/mark.tsx: ${hash}\nleaks:`);
      const options = (rules: string) => ({
        rules,
        files: { "app/mark.tsx": upstream },
        assets: { "app/mark.tsx": "export const Mark = () => <b>Kin</b>;\n" },
      });

      const good = yield* makeRepo(options(withHash(yield* sha256(upstream))));
      yield* brand(good.repo, path.join(good.root, "kin"));
      assert.include(
        yield* fs.readFileString(path.join(good.root, "kin/app/mark.tsx")),
        "<b>Kin</b>",
      );

      const stale = yield* makeRepo(options(withHash(yield* sha256("an older upstream"))));
      assert.include(
        yield* failure(brand(stale.repo, path.join(stale.root, "kin"))),
        "upstream changed app/mark.tsx since branding/assets copied it",
      );

      // Other assets are pinned only when sourceAssets names them.
      const xml = yield* makeRepo({
        rules: RULES.replace(
          "leaks:",
          `sourceAssets:\n  app/info.xml: ${yield* sha256("old")}\nleaks:`,
        ),
        files: { "app/info.xml": "<id>t3</id>\n" },
        assets: { "app/info.xml": "<id>kin</id>\n" },
      });
      assert.include(
        yield* failure(brand(xml.repo, path.join(xml.root, "kin"))),
        "upstream changed app/info.xml since branding/assets copied it",
      );

      const missing = yield* makeRepo(options(RULES));
      assert.include(
        yield* failure(brand(missing.repo, path.join(missing.root, "kin"))),
        `source-file asset app/mark.tsx needs its upstream sha256 in sourceAssets in rules.yaml: ${yield* sha256(upstream)}`,
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect("brands stable, nightly, OAuth return, and native thread hosts together", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const rules = yield* parseBrandRules(
        yield* fs.readFileString(path.join(checkout, "branding/rules.yaml")),
      );
      for (const [file, expected] of [
        ["packages/shared/src/connectAuth.ts", "https://app.avalonflow.app"],
        ["apps/server/src/cloud/publicConfig.ts", "https://app.avalonflow.app"],
        ["apps/mobile/app.config.ts", '"app.avalonflow.app"'],
        ["apps/mobile/src/lib/kinOnly.ts", '"kin-only:on"'],
        [
          "apps/mobile/modules/t3-composer-editor/ios/T3ComposerEditorModule.swift",
          "https://app.avalonflow.app/threads/",
        ],
        [
          "apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt",
          "https://app.avalonflow.app/threads/",
        ],
      ] as const) {
        const source = yield* fs.readFileString(path.join(checkout, file));
        const { output } = brandSource(rules, file, source);
        assert.include(output, expected, file);
        assert.notMatch(
          output,
          /"https?:\/\/(nightly\.)?app\.t3\.codes|HOSTED_APP_HOST = "app\.t3\.codes"/,
        );
      }

      const returnUrl = "packages/shared/src/providerAuthReturnUrl.ts";
      const returnUrlSource = yield* fs.readFileString(path.join(checkout, returnUrl));
      const brandedReturnUrl = applyGuards(
        returnUrl,
        brandSource(rules, returnUrl, returnUrlSource).output,
        GUARDS,
      );
      assert.deepStrictEqual(brandedReturnUrl.problems, []);
      assert.include(brandedReturnUrl.output, '"https://app.t3.codes"');
      assert.include(brandedReturnUrl.output, '"https://app.avalonflow.app"');

      const boot = "apps/server/src/cloud/bootService.ts";
      const bootSource = yield* fs.readFileString(path.join(checkout, boot));
      assert.include(brandSource(rules, boot, bootSource).output, "Description=Avalon Flow server");
      assert.include(
        brandSource(
          { ...rules, text: rules.text.filter((rule) => !rule.fullBrandOnly) },
          boot,
          bootSource,
        ).output,
        "Description=T3 Code server",
      );

      const pairing = "apps/web/src/hostedPairing.ts";
      const { output, problems } = applyGuards(
        pairing,
        yield* fs.readFileString(path.join(checkout, pairing)),
        GUARDS,
      );
      assert.deepStrictEqual(problems, []);
      assert.include(output, 'VITE_HOSTED_APP_CHANNEL === "avalon"');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.live("brands web and host together without changing host identities", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        spawner.string(ChildProcess.make("git", args, { cwd }));
      const checkout = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const assets = path.join(checkout, "branding/assets");
      const rules = yield* parseBrandRules(
        yield* fs.readFileString(path.join(checkout, "branding/rules.yaml")),
      );
      assert.sameMembers(
        [...(rules.scopes?.host?.files ?? [])],
        [
          "apps/server/src/cloud/CliTokenManager.ts",
          "apps/server/src/cloud/CloudLink.ts",
          "apps/server/src/cloud/ConnectReachability.ts",
          "apps/server/src/cloud/relayResponse.ts",
          "apps/server/src/cloud/selfUpdate.ts",
          "apps/server/src/cloud/servicePreflight.ts",
          "apps/server/src/kin/work/exportBundle.ts",
          "apps/server/src/persistence/DatabaseMaintenance.ts",
          "apps/server/src/serverOwnership.ts",
          "apps/server/src/startupAccess.ts",
          "apps/web/src/browser/ServerBrowserSurface.tsx",
          "apps/web/src/components/HostedEmptyState.tsx",
          "apps/web/src/components/InstallT3Commands.tsx",
          "apps/web/src/components/ServerUpdateAction.tsx",
          "apps/web/src/components/auth/ConnectAgentSurface.tsx",
          "apps/web/src/components/cloud/ConnectCliAuthSurface.tsx",
          "apps/web/src/components/settings/AddEnvironmentDialog.tsx",
          "apps/web/src/components/settings/SavedEnvironmentRows.tsx",
          "apps/web/src/components/sidebar/updateEverything.logic.ts",
          "packages/client-runtime/src/connection/diagnosis.ts",
          "packages/client-runtime/src/state/server.ts",
        ],
      );
      const scope = ["web", "host"];
      const inScope = (file: string) =>
        scope.some((name) => matchesAny(file, rules.scopes?.[name]?.files ?? []));
      // The scope's own files, as upstream has them, the onboarding its name check reads, and one
      // the full brand rewrites.
      const outside = [
        "apps/mobile/app.config.ts",
        "apps/server/src/auth/McpOAuth.ts",
        "apps/server/src/cloud/bootService.ts",
        "apps/server/src/cloud/publicConfig.ts",
        "apps/server/src/httpCors.ts",
        "apps/server/src/terminal/Manager.ts",
        "packages/shared/src/connectAuth.ts",
        "packages/shared/src/providerAuthReturnUrl.ts",
        "packages/shared/src/remote.ts",
      ];
      const files = [
        ...(yield* git(checkout, "ls-files"))
          .split("\n")
          .filter(
            (file) => inScope(file) || file.startsWith("apps/web/src/components/onboarding/"),
          ),
        ...outside,
      ];
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "kin-brand-test-" });
      const repo = path.join(root, "repo");
      for (const file of files) {
        yield* fs.makeDirectory(path.dirname(path.join(repo, file)), { recursive: true });
        yield* fs.copyFile(path.join(checkout, file), path.join(repo, file));
      }
      yield* fs.copy(path.join(checkout, "branding"), path.join(repo, "branding"));
      yield* git(repo, "init", "-q");
      yield* git(repo, "add", "apps", "assets", "packages");
      const target = path.join(root, "unused");
      assert.include(
        yield* failure(brand(repo, target, { inPlace: true })),
        "--in-place needs at least one --scope",
      );
      assert.include(
        yield* failure(brand(repo, target, { inPlace: true, scope: ["web", "typo"] })),
        'rules.yaml has no scope "typo"',
      );
      assert.include(
        yield* failure(brand(repo, target, { inPlace: true, scope })),
        "without uncommitted changes",
      );
      yield* git(
        repo,
        "-c",
        "user.name=Rhea",
        "-c",
        "user.email=rhea@ambermill.invalid",
        "commit",
        "-qm",
        "x",
      );

      const { version } = yield* decodeBrandVersion(
        yield* fs.readFileString(path.join(repo, "branding/version.json")),
      );
      const assertBranded = Effect.fn("assertBranded")(function* () {
        const read = (file: string) => fs.readFileString(path.join(repo, file));
        const reachability = yield* read("apps/server/src/cloud/ConnectReachability.ts");
        assert.include(reachability, "yield* changedConnectReachabilityLog(result)");
        assert.notInclude(reachability, "run `t3 connect`");
        assert.notInclude(yield* read("apps/server/src/serverOwnership.ts"), "t3 update");
        // Both scopes copy their assets, including the icons the server build packages.
        const icons = (yield* fs.readDirectory(assets, { recursive: true })).filter(inScope);
        assert.includeMembers(icons, [
          "apps/web/public/favicon.ico",
          "assets/dev/blueprint-web-favicon.ico",
        ]);
        for (const icon of icons)
          assert.deepStrictEqual(
            yield* fs.readFile(path.join(repo, icon)),
            yield* fs.readFile(path.join(assets, icon)),
            icon,
          );
        assert.include(
          yield* fs.readFileString(path.join(repo, "apps/web/index.html")),
          "<title>Avalon Flow</title>",
        );
        assert.include(
          yield* fs.readFileString(path.join(repo, "apps/web/public/manifest.webmanifest")),
          '"short_name": "Avalon Flow"',
        );
        assert.include(
          yield* fs.readFileString(path.join(repo, "apps/web/src/branding.ts")),
          `export const APP_DISPLAY_VERSION = ${JSON.stringify(version)};`,
        );
        assert.include(
          yield* read("apps/web/src/components/settings/SavedEnvironmentRows.tsx"),
          "Ask the server owner to link the host again.",
        );
        assert.include(
          yield* read("apps/web/src/components/HostedEmptyState.tsx"),
          "Settings → Sharing &amp; access → Authorized clients and choose Create link.",
        );
        assert.notInclude(
          yield* read("apps/web/src/components/InstallT3Commands.tsx"),
          "install.sh",
        );
        for (const file of outside) {
          assert.strictEqual(
            yield* read(file),
            yield* fs.readFileString(path.join(checkout, file)),
          );
        }
        // A host rule that forgets fullBrandOnly would move the live server's home or address.
        for (const file of files.filter((file) =>
          matchesAny(file, rules.scopes?.host?.files ?? []),
        )) {
          const text = yield* read(file);
          for (const moved of ["~/.kin", "$HOME/.kin", "kin.service", "app.avalonflow.app"])
            assert.notInclude(text, moved, file);
        }
      });
      // Outside the scope nothing changes, and its rules don't count as matching nothing.
      yield* brand(repo, target, { inPlace: true, scope, useDefaultGuards: true });
      yield* assertBranded();
      assert.isFalse(yield* fs.exists(target));
      // A second run refuses the branded tree rather than branding it twice.
      assert.include(
        yield* failure(brand(repo, target, { inPlace: true, scope })),
        "without uncommitted changes",
      );
      yield* assertBranded();
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live(
    "fails when the web app's first-paint name isn't Avalon Flow, however its files are laid out",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        // Names in a comment or nested in the manifest don't count; a multi-line call does.
        const files = {
          "apps/web/index.html":
            "<html><head><!-- <title>Avalon Flow</title> --><title>T3 Code</title></head></html>\n",
          "apps/web/vite.config.ts":
            'const title = formatAppDisplayName({\n  // baseName: "Avalon Flow",\n  baseName: "T3 Code",\n  stageLabel,\n});\n',
          "apps/web/src/branding.logic.ts":
            'export const stage = (input) =>\n  input.development\n    ? "Dev"\n    : "Beta";\n',
          "apps/web/public/manifest.webmanifest":
            '{ "icons": [{ "name": "Avalon Flow" }], "name": "T3 Code", "short_name": "Avalon Flow" }\n',
          // T3 Code's own phone app may be named; the app itself, even unbranded, may not.
          "apps/web/src/components/onboarding/WelcomePage.tsx":
            "export const Welcome = () => (\n  <main>\n    {/* Welcome to T3 Code */}\n    <h1>\n      Welcome to T3 Code\n    </h1>\n    <span>Use T3 Code on your phone</span>\n  </main>\n);\n",
        };
        const unbranded = yield* makeRepo({ files });
        const message = yield* failure(brand(unbranded.repo, path.join(unbranded.root, "kin")));
        assert.include(message, 'apps/web/index.html: <title> is "T3 Code", not "Avalon Flow"');
        assert.include(message, 'apps/web/vite.config.ts: the title the build stamps is "T3 Code"');
        assert.include(
          message,
          'apps/web/src/branding.logic.ts: a production build\'s stage label is "Beta"',
        );
        assert.include(
          message,
          'apps/web/public/manifest.webmanifest: name is "T3 Code", not "Avalon Flow"',
        );
        assert.include(message, "apps/web/src/branding.ts is missing; it holds APP_BASE_NAME");
        assert.notInclude(message, "short_name");
        assert.include(
          message,
          'apps/web/src/components/onboarding/WelcomePage.tsx:4 says "Welcome to T3 Code"',
        );
        assert.include(message, "apps/web/src/components/onboarding/FirstRunGate.tsx is missing");
        assert.notInclude(message, "on your phone");

        const branded = yield* makeRepo({
          files: {
            ...files,
            "apps/web/src/branding.ts":
              'export const APP_BASE_NAME =\n  injected?.baseName ??\n  "T3 Code";\n',
            "apps/web/src/components/onboarding/WelcomePage.tsx":
              "export const Welcome = () => (\n  <main>\n    <h1>Welcome to {APP_BASE_NAME}</h1>\n    <span>Use T3 Code on your phone</span>\n  </main>\n);\n",
            "apps/web/src/components/onboarding/FirstRunGate.tsx":
              "export const label = `${APP_BASE_NAME} could not confirm this workspace.`;\n",
          },
          rules: RULES.replace(
            "ignore:",
            "  - files: [apps/web/index.html, apps/web/vite.config.ts, apps/web/src/branding.ts, apps/web/public/manifest.webmanifest]\n    from: T3 Code\n    to: Avalon Flow\n  - files: [apps/web/src/branding.logic.ts]\n    from: Beta\n    to: Latest\n    exact: true\nignore:",
          ),
        });
        yield* brand(branded.repo, path.join(branded.root, "kin"));
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
