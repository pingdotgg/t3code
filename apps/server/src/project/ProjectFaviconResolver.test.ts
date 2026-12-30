import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Tracer from "effect/Tracer";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(T3ProjectFileLoader.layer),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-project-favicon-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

const makeRecordingTracer = () => {
  const ended: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push(span);
      };
      return span;
    },
  });
  return { ended, tracer };
};

it.layer(layerTest)("ProjectFaviconResolverLive", (it) => {
  describe("tracing", () => {
    it.effect("records favicon candidate probes as routine spans that never end interrupted", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "public/favicon.svg", "<svg>favicon</svg>");
        const { ended, tracer } = makeRecordingTracer();

        yield* resolver.resolvePath(cwd).pipe(Effect.withTracer(tracer));

        const probes = ended.filter(
          (span) =>
            span.name === "ProjectFaviconResolver.findExistingFile" ||
            span.name === "WorkspacePaths.resolveRelativePathWithinRoot",
        );
        expect(probes.length).toBeGreaterThan(0);
        expect(
          probes.filter(
            (span) => span.status._tag === "Ended" && Exit.hasInterrupts(span.status.exit),
          ).length,
        ).toBe(0);
        expect(probes.every((span) => span.attributes.get("t3.trace.routine") === true)).toBe(true);
      }),
    );
  });

  describe("resolvePath", () => {
    it.effect("prefers a t3.json iconPath over well-known files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "t3.json", '{ "iconPath": "brand/mark.svg" }');
        yield* writeTextFile(cwd, "brand/mark.svg", "<svg>mark</svg>");
        yield* writeTextFile(cwd, "favicon.svg", "<svg>favicon</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBe(path.join(cwd, "brand", "mark.svg"));
      }),
    );

    it.effect("finds the favicon of a Vite app in a web/ folder", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "web/public/favicon.svg", "<svg>favicon</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBe(path.join(cwd, "web", "public", "favicon.svg"));
      }),
    );

    it.effect("finds SvelteKit favicons below every existing candidate", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;

        const staticCwd = yield* makeTempDir;
        yield* writeTextFile(staticCwd, "static/favicon.png", "png");
        expect(yield* resolver.resolvePath(staticCwd)).toBe(
          path.join(staticCwd, "static", "favicon.png"),
        );

        const templateCwd = yield* makeTempDir;
        yield* writeTextFile(templateCwd, "src/lib/assets/favicon.svg", "<svg>svelte</svg>");
        expect(yield* resolver.resolvePath(templateCwd)).toBe(
          path.join(templateCwd, "src", "lib", "assets", "favicon.svg"),
        );

        const mixedCwd = yield* makeTempDir;
        yield* writeTextFile(mixedCwd, "static/favicon.svg", "<svg>static</svg>");
        yield* writeTextFile(mixedCwd, "public/favicon.ico", "ico");
        expect(yield* resolver.resolvePath(mixedCwd)).toBe(
          path.join(mixedCwd, "public", "favicon.ico"),
        );

        const declaredCwd = yield* makeTempDir;
        yield* writeTextFile(declaredCwd, "static/favicon.svg", "<svg>static</svg>");
        yield* writeTextFile(declaredCwd, "index.html", '<link rel="icon" href="/brand.svg">');
        yield* writeTextFile(declaredCwd, "public/brand.svg", "<svg>brand</svg>");
        expect(yield* resolver.resolvePath(declaredCwd)).toBe(
          path.join(declaredCwd, "public", "brand.svg"),
        );
      }),
    );

    it.effect("resolves an icon declared in web/index.html from web/public", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "web/index.html", '<link rel="icon" href="/brand.svg">');
        yield* writeTextFile(cwd, "web/public/brand.svg", "<svg>brand</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBe(path.join(cwd, "web", "public", "brand.svg"));
      }),
    );

    it.effect("uses a saved project favicon outside the workspace", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        const pictures = yield* makeTempDir;
        yield* writeTextFile(pictures, "custom.png", "image");
        const externalPath = path.join(pictures, "custom.png");

        const resolved = yield* resolver.resolvePath(cwd, externalPath);

        expect(resolved).toBe(externalPath);
      }),
    );

    it.effect("does not resolve a t3.json iconPath outside the workspace root", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const parent = yield* makeTempDir;
        const cwd = `${parent}/app`;
        yield* writeTextFile(parent, "secret.svg", "<svg>secret</svg>");
        yield* writeTextFile(cwd, "t3.json", '{ "iconPath": "../secret.svg" }');

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBeNull();
      }),
    );

    it.effect("resolves icon hrefs from project source files", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(
          cwd,
          "index.html",
          `<link rel="icon" href="data:image/png;base64,${"A".repeat(5000)}">
<link rel="icon" href="https://cdn.example.com/icon.svg">
<link rel="icon" href="/missing.svg">
<link rel="icon" href="//cdn.example.com/icon.svg">
<link rel="icon" href="/index.html/icon.svg">
<link rel="icon" href="/a%00b.svg">
<link rel="icon" href="/brand/logo.svg#mark">
<link rel="icon" href="/brand/late.svg">`,
        );
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");
        yield* writeTextFile(cwd, "public/brand/late.svg", "<svg>late</svg>");
        yield* writeTextFile(cwd, "public/cdn.example.com/icon.svg", "<svg>cdn</svg>");
        yield* writeTextFile(cwd, "web/favicon.png", "flutter");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBe((yield* Path.Path).join(cwd, "public", "brand", "logo.svg"));

        // A cached icon whose `public` folder became a file falls back instead of failing.
        yield* (yield* FileSystem.FileSystem).remove((yield* Path.Path).join(cwd, "public"), {
          recursive: true,
        });
        yield* writeTextFile(cwd, "public", "not a folder");
        expect(yield* resolver.resolvePath(cwd)).toBe(
          (yield* Path.Path).join(cwd, "web", "favicon.png"),
        );

        const flutterCwd = yield* makeTempDir;
        yield* writeTextFile(flutterCwd, "web/favicon.png", "flutter");
        expect(yield* resolver.resolvePath(flutterCwd)).toBe(
          (yield* Path.Path).join(flutterCwd, "web", "favicon.png"),
        );

        const paddedCwd = yield* makeTempDir;
        yield* writeTextFile(
          paddedCwd,
          "index.html",
          '<link rel="icon" href=" brand/custom.svg ">',
        );
        yield* writeTextFile(paddedCwd, "brand/custom.svg", "<svg>custom</svg>");
        expect(yield* resolver.resolvePath(paddedCwd)).toBe(
          (yield* Path.Path).join(paddedCwd, "brand", "custom.svg"),
        );

        const tokenListCwd = yield* makeTempDir;
        yield* writeTextFile(
          tokenListCwd,
          "index.html",
          `<link rel="apple-touch-icon" href="touch.svg"><link rel="icon's" href="touch.svg"><link rel="Icon\tshortcut" href="brand.svg">`,
        );
        yield* writeTextFile(tokenListCwd, "touch.svg", "<svg>touch</svg>");
        yield* writeTextFile(tokenListCwd, "brand.svg", "<svg>brand</svg>");
        expect(yield* resolver.resolvePath(tokenListCwd)).toBe(
          (yield* Path.Path).join(tokenListCwd, "brand.svg"),
        );

        const unquotedCwd = yield* makeTempDir;
        yield* writeTextFile(
          unquotedCwd,
          "index.html",
          `<link rel=stylesheet data-rel=icon href=app.css><link href=app.css rel=icon/><link rel=icon href={icon} /><link rel=icon data-href=app.css title="href=app.css" href=brand.svg/>`,
        );
        yield* writeTextFile(unquotedCwd, "app.css", "body {}");
        yield* writeTextFile(unquotedCwd, "brand.svg", "<svg>brand</svg>");
        expect(yield* resolver.resolvePath(unquotedCwd)).toBe(
          (yield* Path.Path).join(unquotedCwd, "brand.svg"),
        );

        const quotedValueCwd = yield* makeTempDir;
        yield* writeTextFile(
          quotedValueCwd,
          "index.html",
          `<link rel="icon" title='preview href=app.css < primary' media="(width > 600px)" href="brand.svg">`,
        );
        yield* writeTextFile(quotedValueCwd, "app.css", "body {}");
        yield* writeTextFile(quotedValueCwd, "brand.svg", "<svg>brand</svg>");
        expect(yield* resolver.resolvePath(quotedValueCwd)).toBe(
          (yield* Path.Path).join(quotedValueCwd, "brand.svg"),
        );

        const unquotedQuoteCwd = yield* makeTempDir;
        yield* writeTextFile(
          unquotedQuoteCwd,
          "index.html",
          `<link rel=stylesheet title=O'Reilly><link rel="icon" href="brand.svg"><!-- it's -->`,
        );
        yield* writeTextFile(unquotedQuoteCwd, "brand.svg", "<svg>brand</svg>");
        expect(yield* resolver.resolvePath(unquotedQuoteCwd)).toBe(
          (yield* Path.Path).join(unquotedQuoteCwd, "brand.svg"),
        );

        const encodedCwd = yield* makeTempDir;
        yield* writeTextFile(encodedCwd, "index.html", '<link rel="icon" href="/team%20mark.svg">');
        yield* writeTextFile(encodedCwd, "public/team mark.svg", "<svg>team</svg>");
        expect(yield* resolver.resolvePath(encodedCwd)).toBe(
          (yield* Path.Path).join(encodedCwd, "public", "team mark.svg"),
        );

        for (const [href, filename, rel = "icon"] of [
          ["/brand/logo.svg&#35;mark", "logo.svg"],
          ["/brand/design&amp;dev.svg&#x3f;v=2", "design&dev.svg"],
          ["/brand/logo%23mark.svg&quest;v=2", "logo#mark.svg"],
          ["/brand/&#128;.svg", "\u20ac.svg"],
          ["/brand/design&amp-dev.svg", "design&-dev.svg"],
          ["/brand/a&copy=b.svg", "a&copy=b.svg"],
          ["/brand/&ampdev.svg", "&ampdev.svg"],
          ["/brand/&apos.svg", "&apos.svg"],
          ["/brand/primary.svg", "primary.svg", "ic&#111;n"],
          ["/brand/secondary.svg", "secondary.svg", "shortcut&Tab;icon"],
        ] as const) {
          const entityCwd = yield* makeTempDir;
          yield* writeTextFile(entityCwd, "index.html", `<link rel="${rel}" href="${href}">`);
          yield* writeTextFile(entityCwd, `public/brand/${filename}`, "<svg>brand</svg>");
          expect(yield* resolver.resolvePath(entityCwd), href).toBe(
            (yield* Path.Path).join(entityCwd, "public", "brand", filename),
          );
        }

        const jsxCwd = yield* makeTempDir;
        yield* writeTextFile(
          jsxCwd,
          "app/root.tsx",
          '<link rel="shortcut&Tab;icon" href="/brand/other.svg" /><link rel="icon" href="/brand/a&amp-b.svg" />',
        );
        yield* writeTextFile(jsxCwd, "public/brand/other.svg", "<svg>other</svg>");
        yield* writeTextFile(jsxCwd, "public/brand/a&amp-b.svg", "<svg>brand</svg>");
        expect(yield* resolver.resolvePath(jsxCwd)).toBe(
          (yield* Path.Path).join(jsxCwd, "public", "brand", "a&amp-b.svg"),
        );

        // A regex holding `/*` must not hide the live declarations from the comment scan.
        const commentedCwd = yield* makeTempDir;
        yield* writeTextFile(
          commentedCwd,
          "app/root.tsx",
          `const special = /[/*]/;
if (import.meta.env.DEV) /[/*]/.test("x");
// { rel: "icon", href: "/old.svg" },
export const links = () => [
  { rel: "icon", href: "/current.svg" /* primary */ },
  { rel: "icon", href: "/secondary.svg" },
];
export const Head = () => <head>{/* <link rel="icon" href="/old.svg" /> */}</head>;`,
        );
        yield* writeTextFile(commentedCwd, "public/old.svg", "<svg>old</svg>");
        yield* writeTextFile(commentedCwd, "public/current.svg", "<svg>current</svg>");
        yield* writeTextFile(commentedCwd, "public/secondary.svg", "<svg>secondary</svg>");
        expect(yield* resolver.resolvePath(commentedCwd)).toBe(
          (yield* Path.Path).join(commentedCwd, "public", "current.svg"),
        );

        const malformedCwd = yield* makeTempDir;
        yield* writeTextFile(malformedCwd, "index.html", '<link rel="icon" href="/100%.svg">');
        yield* writeTextFile(malformedCwd, "public/100%.svg", "<svg>100</svg>");
        expect(yield* resolver.resolvePath(malformedCwd)).toBe(
          (yield* Path.Path).join(malformedCwd, "public", "100%.svg"),
        );
      }),
    );

    // regression: #5538 favicon resolution pinned the event loop
    it.effect("skips icon metadata without an href and keeps scanning", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(
          cwd,
          "src/root.tsx",
          `const links = [{ rel: "icon" }, { rel: "icon", href: "/brand/logo.svg" }];`,
        );
        yield* writeTextFile(cwd, "public/brand/logo.svg", "<svg>brand</svg>");

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBe((yield* Path.Path).join(cwd, "public", "brand", "logo.svg"));
      }),
    );

    it.effect("skips icon metadata paths outside the workspace", () =>
      Effect.gen(function* () {
        const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const path = yield* Path.Path;
        const root = yield* makeTempDir;
        const cwd = path.join(root, "parent", "workspace");
        yield* writeTextFile(root, "outside.svg", "<svg>two-levels-up</svg>");
        yield* writeTextFile(root, "parent/outside.svg", "<svg>one-level-up</svg>");
        yield* writeTextFile(
          cwd,
          "index.html",
          '<link rel="icon" href="../../outside.svg"><link rel="icon" href="/%2e%2e%2f%2e%2e%2foutside.svg">',
        );
        yield* writeTextFile(cwd, "src/index.html", '<link rel="icon" href="../../outside.svg">');

        const resolved = yield* resolver.resolvePath(cwd);

        expect(resolved).toBeNull();
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
      "falls back to later readable icons when an earlier candidate or parent directory is unreadable on disk",
      () =>
        Effect.gen(function* () {
          const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          // Unreadable early file (`chmod 000 favicon.svg`) falls back to `favicon.ico`.
          const fileBlockedCwd = yield* makeTempDir;
          yield* writeTextFile(fileBlockedCwd, "favicon.svg", "<svg>blocked</svg>");
          yield* writeTextFile(fileBlockedCwd, "favicon.ico", "ico");
          const blockedFile = path.join(fileBlockedCwd, "favicon.svg");
          yield* fs.chmod(blockedFile, 0o000);
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect(yield* resolver.resolvePath(fileBlockedCwd)).toBe(
                path.join(fileBlockedCwd, "favicon.ico"),
              );
            }),
            fs.chmod(blockedFile, 0o644).pipe(Effect.ignore),
          );

          // Unreadable early parent directory (`chmod 000 public/`) falls back to `app/favicon.ico`.
          const dirBlockedCwd = yield* makeTempDir;
          yield* writeTextFile(dirBlockedCwd, "public/favicon.svg", "<svg>blocked</svg>");
          yield* writeTextFile(dirBlockedCwd, "app/favicon.ico", "ico");
          const blockedDir = path.join(dirBlockedCwd, "public");
          yield* fs.chmod(blockedDir, 0o000);
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect(yield* resolver.resolvePath(dirBlockedCwd)).toBe(
                path.join(dirBlockedCwd, "app", "favicon.ico"),
              );
            }),
            fs.chmod(blockedDir, 0o755).pipe(Effect.ignore),
          );

          // Unreadable early source file (`chmod 000 index.html`) falls back to `static/favicon.svg`.
          const sourceBlockedCwd = yield* makeTempDir;
          yield* writeTextFile(sourceBlockedCwd, "index.html", '<link rel="icon" href="/a.svg">');
          yield* writeTextFile(sourceBlockedCwd, "static/favicon.svg", "<svg>static</svg>");
          const blockedSource = path.join(sourceBlockedCwd, "index.html");
          yield* fs.chmod(blockedSource, 0o000);
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect(yield* resolver.resolvePath(sourceBlockedCwd)).toBe(
                path.join(sourceBlockedCwd, "static", "favicon.svg"),
              );
            }),
            fs.chmod(blockedSource, 0o644).pipe(Effect.ignore),
          );
        }),
    );
  });
});

it.effect("falls back to later candidates when an earlier probe fails with permission denied", () =>
  Effect.gen(function* () {
    const baseFs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const denyStat = new Set<string>();
    const denyAccess = new Set<string>();
    const denyOpen = new Set<string>();
    const deniedHits = new Set<string>();

    const guardedFs = FileSystem.FileSystem.of({
      ...baseFs,
      stat: (target) => {
        if (denyStat.has(target)) {
          deniedHits.add(target);
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: target,
            }),
          );
        }
        return baseFs.stat(target);
      },
      access: (target, options) => {
        if (denyAccess.has(target)) {
          deniedHits.add(target);
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "access",
              pathOrDescriptor: target,
            }),
          );
        }
        return baseFs.access(target, options);
      },
      open: (target, options) => {
        if (denyOpen.has(target)) {
          deniedHits.add(target);
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "open",
              pathOrDescriptor: target,
            }),
          );
        }
        return baseFs.open(target, options);
      },
    });

    const guardedLayer = ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(T3ProjectFileLoader.layer),
      Layer.provide(Layer.succeed(FileSystem.FileSystem, guardedFs)),
    );

    yield* Effect.gen(function* () {
      const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;

      // Unreadable saved project favicon and t3.json iconPath fall back to auto-detection.
      const configuredCwd = yield* makeTempDir;
      yield* writeTextFile(configuredCwd, "t3.json", '{ "iconPath": "private/logo.svg" }');
      yield* writeTextFile(configuredCwd, "public/favicon.svg", "<svg>public</svg>");
      const blockedSaved = path.join(configuredCwd, "saved-private", "icon.png");
      const blockedConfigured = path.join(configuredCwd, "private", "logo.svg");
      denyStat.add(blockedSaved);
      denyStat.add(blockedConfigured);
      expect(yield* resolver.resolvePath(configuredCwd, blockedSaved)).toBe(
        path.join(configuredCwd, "public", "favicon.svg"),
      );
      expect(deniedHits.has(blockedSaved)).toBe(true);
      expect(deniedHits.has(blockedConfigured)).toBe(true);

      // Unreadable early well-known candidate (stat denied) falls back to a later well-known candidate.
      const wellKnownCwd = yield* makeTempDir;
      yield* writeTextFile(wellKnownCwd, "favicon.ico", "ico");
      const blockedWellKnown = path.join(wellKnownCwd, "favicon.svg");
      denyStat.add(blockedWellKnown);
      expect(yield* resolver.resolvePath(wellKnownCwd)).toBe(
        path.join(wellKnownCwd, "favicon.ico"),
      );
      expect(deniedHits.has(blockedWellKnown)).toBe(true);

      // Unreadable early well-known candidate (stat succeeds, read access denied) falls back to a later candidate.
      const unreadableFileCwd = yield* makeTempDir;
      yield* writeTextFile(unreadableFileCwd, "favicon.svg", "<svg>blocked</svg>");
      yield* writeTextFile(unreadableFileCwd, "favicon.ico", "ico");
      const unreadableFile = path.join(unreadableFileCwd, "favicon.svg");
      denyAccess.add(unreadableFile);
      expect(yield* resolver.resolvePath(unreadableFileCwd)).toBe(
        path.join(unreadableFileCwd, "favicon.ico"),
      );
      expect(deniedHits.has(unreadableFile)).toBe(true);

      // Cached favicon that later becomes unreadable invalidates the cache and falls back.
      const cachedCwd = yield* makeTempDir;
      yield* writeTextFile(cachedCwd, "favicon.svg", "<svg>first</svg>");
      yield* writeTextFile(cachedCwd, "favicon.ico", "ico");
      const cachedPrimary = path.join(cachedCwd, "favicon.svg");
      expect(yield* resolver.resolvePath(cachedCwd)).toBe(cachedPrimary);
      denyAccess.add(cachedPrimary);
      expect(yield* resolver.resolvePath(cachedCwd)).toBe(path.join(cachedCwd, "favicon.ico"));

      // Unreadable well-known candidate falls through to later discovery stages.
      const crossStageCwd = yield* makeTempDir;
      yield* writeTextFile(crossStageCwd, "static/favicon.svg", "<svg>static</svg>");
      const blockedPublic = path.join(crossStageCwd, "public", "favicon.svg");
      denyStat.add(blockedPublic);
      expect(yield* resolver.resolvePath(crossStageCwd)).toBe(
        path.join(crossStageCwd, "static", "favicon.svg"),
      );
      expect(deniedHits.has(blockedPublic)).toBe(true);

      // Unreadable early source file falls back to a later source file and skips failed href stats.
      const sourceCwd = yield* makeTempDir;
      yield* writeTextFile(sourceCwd, "index.html", '<link rel="icon" href="/blocked.svg">');
      yield* writeTextFile(
        sourceCwd,
        "app/root.tsx",
        '<link rel="icon" href="/blocked-href.svg" /><link rel="icon" href="/brand.svg" />',
      );
      yield* writeTextFile(sourceCwd, "brand.svg", "<svg>brand</svg>");
      const blockedSource = path.join(sourceCwd, "index.html");
      const blockedHref = path.join(sourceCwd, "public", "blocked-href.svg");
      denyOpen.add(blockedSource);
      denyStat.add(blockedHref);
      expect(yield* resolver.resolvePath(sourceCwd)).toBe(path.join(sourceCwd, "brand.svg"));
      expect(deniedHits.has(blockedSource)).toBe(true);
      expect(deniedHits.has(blockedHref)).toBe(true);

      // Unreadable early fallback candidate falls back to a later fallback candidate.
      const fallbackCwd = yield* makeTempDir;
      yield* writeTextFile(fallbackCwd, "static/favicon.svg", "<svg>static</svg>");
      const blockedFallback = path.join(fallbackCwd, "web", "favicon.png");
      denyStat.add(blockedFallback);
      expect(yield* resolver.resolvePath(fallbackCwd)).toBe(
        path.join(fallbackCwd, "static", "favicon.svg"),
      );
      expect(deniedHits.has(blockedFallback)).toBe(true);

      // If no candidate succeeds, the deferred probe error still surfaces.
      const failingCwd = yield* makeTempDir;
      const blockedOnly = path.join(failingCwd, "favicon.svg");
      denyStat.add(blockedOnly);
      const failedExit = yield* Effect.exit(resolver.resolvePath(failingCwd));
      expect(Exit.isFailure(failedExit)).toBe(true);
      expect(deniedHits.has(blockedOnly)).toBe(true);
    }).pipe(Effect.provide(guardedLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);
