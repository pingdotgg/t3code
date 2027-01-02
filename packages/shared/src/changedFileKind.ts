import type { PullRequestChangeBreakdown } from "@t3tools/contracts/pullRequest";

export type ChangedFileKind = keyof NonNullable<PullRequestChangeBreakdown>;

export function summarizeChangedFiles(
  files: ReadonlyArray<{ path: string; additions: number; deletions: number }>,
): NonNullable<PullRequestChangeBreakdown> {
  const empty = () => ({ additions: 0, deletions: 0 });
  const breakdown = {
    code: empty(),
    tests: empty(),
    mocks: empty(),
    generated: empty(),
    docs: empty(),
  };
  let bases: Array<(typeof files)[number]> | undefined;
  for (const file of files) {
    const kind = classifyChangedFile(file.path);
    if (kind === "code" && isFlutterLocalizationBase(file.path)) (bases ??= []).push(file);
    const bucket = breakdown[kind];
    bucket.additions += file.additions;
    bucket.deletions += file.deletions;
  }
  if (bases) {
    const generated = generatedFlutterLocalizationBases(
      bases.map((file) => file.path),
      files.map((file) => file.path),
    );
    for (const file of bases) {
      if (!generated.has(file.path)) continue;
      breakdown.code.additions -= file.additions;
      breakdown.code.deletions -= file.deletions;
      breakdown.generated.additions += file.additions;
      breakdown.generated.deletions += file.deletions;
    }
  }
  return breakdown;
}

const FLUTTER_BASE_NAME = "app_localizations.dart";

/** Whether the file has the name Flutter's gen-l10n gives the file it writes beside its language files. */
export function isFlutterLocalizationBase(path: string): boolean {
  return path === FLUTTER_BASE_NAME || path.endsWith(`/${FLUTTER_BASE_NAME}`);
}

/**
 * Of `bases`, the ones gen-l10n wrote: those with a language file among `paths` in the same folder.
 * People also write `app_localizations.dart` by hand, so its name alone cannot tell. Call it only
 * for a change that has such a file, so every other change is spared the walk over `paths`.
 */
export function generatedFlutterLocalizationBases(
  bases: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
): ReadonlySet<string> {
  const candidates = new Set(bases);
  const generated = new Set<string>();
  for (const path of paths) {
    const nameStart = path.lastIndexOf("/") + 1;
    if (!FLUTTER_LANGUAGE_NAME.test(path.slice(nameStart))) continue;
    const base = path.slice(0, nameStart) + FLUTTER_BASE_NAME;
    if (candidates.has(base)) generated.add(base);
  }
  return generated;
}

const GENERATED_FILES = new Set([
  // Yarn's Plug'n'Play loader, rewritten with yarn.lock.
  ".pnp.cjs",
  ".pnp.js",
  ".pnp.loader.mjs",
  ".terraform.lock.hcl",
  "auto-imports.d.ts",
  "berksfile.lock",
  "buf.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "cartfile.resolved",
  "chart.lock",
  "composer.lock",
  "conan.lock",
  "conda-lock.yml",
  "deno.lock",
  "devbox.lock",
  "devenv.lock",
  "flake.lock",
  "foundry.lock",
  "gemfile.lock",
  "gems.locked",
  "generated-uniwind-default-theme-variables.json",
  "generated-uniwind-theme-names.json",
  "generated-uniwind-themes.css",
  "go.sum",
  "go.work.sum",
  "gradle.lockfile",
  "gradlew",
  "gradlew.bat",
  "jsonnetfile.lock.json",
  "lake-manifest.json",
  "lint-baseline.xml",
  "mise.lock",
  "mix.lock",
  "module.bazel.lock",
  "mvnw",
  "mvnw.cmd",
  "next-env.d.ts",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "package.resolved",
  "packages-lock.json",
  "packages.lock.json",
  "paket.lock",
  "pdm.lock",
  "pipfile.lock",
  "pixi.lock",
  "pnpm-lock.yaml",
  "podfile.lock",
  "poetry.lock",
  "policyfile.lock.json",
  "pubspec.lock",
  "rebar.lock",
  "renv.lock",
  "shard.lock",
  "skills-lock.json",
  "stack.yaml.lock",
  "symfony.lock",
  "typed-router.d.ts",
  "uniwind-types.d.ts",
  "uv.lock",
  "verification-metadata.xml",
  "worker-configuration.d.ts",
  "yarn.lock",
]);
// Unity writes a `.meta` file beside every asset. Other tools use that suffix for files people edit.
const UNITY_META_PATH = /(^|\/)(Assets|Packages)\/.+\.meta$/;
// Yarn downloads itself and its plugins here, and writes the editor SDKs. `.yarn/patches` holds edits
// people make.
const YARN_DOWNLOAD_PATH = /(^|\/)\.yarn\/(?:(?:releases|plugins)\/.+\.[cm]?js|sdks\/.+)$/;
const PYLOCK_NAME = /^pylock(?:\.[^.]+)?\.toml$/;
// With gitBranchLockfile, pnpm writes e.g. pnpm-lock.fix!search.v2.yaml for fix/search.v2.
const PNPM_BRANCH_LOCKFILE = /^pnpm-lock\..+\.yaml$/;
// Flutter's gen-l10n writes one file per language. Only language codes match, because people write
// `app_localizations_ext.dart` and `app_localizations_api.dart` by hand, and `_io` is Dart's usual
// suffix for a hand-written `dart.library.io` implementation.
const FLUTTER_LANGUAGE_NAME = /^app_localizations_(?:(?!io)[a-z]{2}|fil|gsw)\.dart$/;
const GENERATED_NAME =
  /(^zz_generated\.|^models_gen\.go$|\.generated\.|\.gen\.|\.(g|gr|freezed)\.dart$|\.designer\.(cs|vb)$|\.g(\.i)?\.cs$|\.pb\.((gw|validate)\.)?go$|\.connect\.go$|_easyjson\.go$|\.sql\.go$|_templ\.go$|\.twirp\.go$|_generated\.(go|h|rs|swift|dart)$|\.(pb|grpc)\.swift$|\.pb(grpc|enum|json|server)?\.dart$|_pb2(_grpc)?\.pyi?$|_pb\.(js|ts|d\.ts|rb)$|\.pb-c\.[ch]$|\.pb\.(cc|h)$|\.tsbuildinfo$|\.min\.([cm]?js|css)$|\.([cm]?js|jsx|d\.[cm]?ts|css)\.map$)/i;
const GENERATED_DIRS = new Set(["__generated__", "_generated", "generated"]);
// The schema state Entity Framework and Drizzle Kit write beside each migration, and the dump Rails
// rewrites after one (`db/queue_schema.rb` for an extra database).
const MIGRATION_SNAPSHOT_PATH =
  /ContextModelSnapshot\.cs$|(^|\/)meta\/(?:\d{4,}_snapshot|_journal)\.json$|(^|\/)\d{14}_[^/]+\/snapshot\.json$|(^|\/)db\/(?:\w+_)?(?:schema\.rb|structure\.sql)$/;
// Android's Room exports each database version, such as `schemas/com.shop.AppDatabase/3.json`.
const ROOM_SCHEMA_PATH = /(^|\/)schemas\/\w+(?:\.\w+)+\/\d+\.json$/;
// `cargo sqlx prepare` saves one file per query for offline builds.
const SQLX_QUERY_PATH = /(^|\/)\.sqlx\/query-[\da-f]+\.json$/;
// Flutter regenerates these files when the desktop plugin list changes.
const FLUTTER_PLUGIN_PATH =
  /(^|\/)(?:(?:linux|windows)\/flutter\/(?:generated_plugin_registrant\.(?:cc|h)|generated_plugins\.cmake)|macos\/Flutter\/GeneratedPluginRegistrant\.swift)$/;

const MOCK_NAME = /(\.snap$|\.(mocks?|fixtures?|stubs?|fakes?)\.[^.]+$|_(mocks?|fakes?)\.go$)/i;
// Verify and ApprovalTests snapshots. Case-sensitive: `Order.Approved.cs` is a C# partial class.
const DOTNET_SNAPSHOT_NAME = /\.(approved|verified)\.(cs|csv|html|json|md|sql|txt|xml|ya?ml)$/;
// Case-sensitive after the prefix: `MockClock.ts` is a mock, `Mockup.ts` is not.
const MOCK_PREFIX = /^([Mm]ocks?|[Ff]ixtures?|[Ss]tubs?|[Ff]akes?)([-_.A-Z]|$)/;
const JS_TEST_SUPPORT = /(?:(?:^|[._-])test[-_]?fixtures?|\.testkit)\.(?:[cm]?[jt]s|[jt]sx)$/i;
// Without a separator the capital T matters: userTestFixtures.ts, but not contestFixtures.ts.
const JS_CAMEL_TEST_FIXTURE = /TestFixtures?\.(?:[cm]?[jt]s|[jt]sx)$/;
// Playwright keeps a test file's snapshots in a folder beside it, such as `home.spec.ts-snapshots/`.
const PLAYWRIGHT_SNAPSHOT_DIR = /\.(?:test|spec)\.[cm]?[jt]sx?-snapshots$/;
const MOCK_DIRS = new Set([
  "__fixtures__",
  "__image_snapshots__",
  "__mocks__",
  "__screenshots__",
  "__snapshots__",
  "fakes",
  "fixture",
  "fixtures",
  "mock",
  "mocks",
  "stubs",
  "testdata",
  "testfixtures",
]);

// `API_SPEC.md` is a specification, `user_spec.rb` is a test.
const TEST_NAME =
  /(\.(test|spec|e2e|eval|stories)\.[^.]+$|\.(test|spec)-d\.[cm]?[jt]sx?$|\.(cy|story)\.[cm]?[jt]sx?$|_tests?\.[^.]+$|_spec\.(?!(mdx?|markdown|mdown|mkd|rst|adoc|txt)$)[^.]+$|^test_.+\.py$|^tests\.(py|rs)$|\.tftest\.(hcl|json)$|^conftest\.py$|^(vitest|jest)\.setup\.[^.]+$|^setupTests\.[cm]?[jt]sx?$|\.bats$|\.feature$|\.robot$|\.tests\.ps1$)/i;
// Case-sensitive: `FooTest.java` is a test class, `Latest.java` is not. `NativeFooSpec.mm` is a
// module interface, so only `Test` counts there.
const CLASS_TEST_NAME = /Tests?\.(java|kt|kts|scala|groovy|cs|fs|vb|php|swift|mm?)$/;
const CLASS_SPEC_NAME = /Spec\.(java|kt|kts|scala|groovy|cs|fs|vb|php|swift|m)$/;
const CPP_FILE = /\.(cc|cpp|cxx|mm|h|hpp)$/i;
const CPP_UNITTEST_NAME = /_unittests?\.[^.]+$/i;
// `SVGTests.cpp` can be product code, so a C++ class name counts only inside a folder such as
// `ut_host` or `UnitTests_Control`.
const CPP_CLASS_TEST_NAME = /Tests?\.(cc|cpp|cxx)$/;
const CPP_CLASS_TEST_DIR = /^(ut|ft|unittests|localtests)_/;
const STANDALONE_JS_TEST = /^(test|spec)\.([cm]?[jt]s|[jt]sx)$/i;
// Perl keeps its tests in `t/`, and tests only the author runs in `xt/`.
const PERL_TEST_PATH = /(^|\/)x?t\/(?:.+\/)?[^/]+\.t$/;
// Gradle source sets such as `src/androidTest/kotlin`. `src/speedTest/index.ts` can be product code.
const GRADLE_TEST_PATH =
  /(^|\/)src\/[a-z]\w*Test\/(?:(?:assets|groovy|java|kotlin|res|resources|scala)\/|AndroidManifest\.xml$)/;
const TEST_DIRS = new Set(["__tests__", "__test__", "cypress", "e2e", "evals", "test", "tests"]);
// Rails keeps the code that writes integration tests in `generators/rails/integration_test/`.
const INTEGRATION_TEST_PATH = /^(?:(?!generators\/)[^/]+\/)*(?:e2e-tests|integration[-_]tests?)\//i;
// Test folders in Ruby and JS projects, but `.kiro/specs/login/requirements.md` is a specification.
const SPEC_DIRS = new Set(["spec", "specs"]);
const SPEC_DOC_NAME = /\.(mdx?|markdown|mdown|mkd|rst|adoc)$/i;
// `spec/openapi.yaml` and `spec/swagger.json` are API contracts, but `spec/dummy/spec/openapi.yaml`
// belongs to a test app.
const OPENAPI_NAME = /(?:^|[._-])(?:openapi|swagger)\.(?:ya?ml|json)$/i;
// Product code in Maven, Gradle and Kotlin Multiplatform projects, where `PodSpec.java` or a `spec`
// package is a specification. Groovy and Scala test kits do keep `FooSpec` tests in `src/main`.
const JVM_MAIN_SOURCE = /(^|\/)src\/(?:main|[a-z]\w*Main)\/(?:java|kotlin)\/.+\.(?:java|kts?)$/;

// .NET keeps tests in a project beside the code, such as `Shop.Tests/` or `Shop.Api.IntegrationTests/`.
const DOTNET_TEST_DIR = /\.(?:[A-Z][A-Za-z0-9]*)?Tests?$/;

// Xcode names a test target's folder after its app, such as `ShopTests/` or `ShopUITests/`.
const XCODE_TEST_PATH = /[^/]Tests\/.*\.(?:swift|mm?|h|plist)$/;

const DOCS_NAME =
  /^(?:readme|changelog|contributing|authors|contributors|license|licence|copying|notice)$|\.(md|mdx|markdown|mdown|mkd|rst|adoc|txt)$/i;
// `LICENSE-MIT`, `LICENSE-APACHE-2.0`. Case-sensitive: `license-check` is a script.
const LICENSE_VARIANT_NAME = /^(?:LICEN[SC]E|Licen[sc]e|COPYING)[-_][\w-]+(?:\.\d+)*$/;
// Plain-text files that tools read as config or input, not prose.
const NOT_DOCS_NAME =
  /^(requirements.*|(dev|test)-requirements|constraints.*|CMakeLists|meson_options|conanfile|baseline-prof|robots|llms)\.txt$/i;
const REQUIREMENTS_PATH = /(^|\/)requirements\/[^/]+\.txt$/i;
// Tapioca writes these Ruby type files. People write the ones in `sorbet/rbi/shims`.
const TAPIOCA_RBI_PATH = /(^|\/)sorbet\/rbi\/(?:gems|dsl|annotations)\/.+\.rbi$/;

/**
 * Sorts a changed file by its path alone, using common naming conventions. Lockfiles and build
 * output count as generated, and test support (mocks, fixtures, snapshots) is kept apart from the
 * tests themselves, and prose (Markdown, plain text) is its own kind, so a reviewer can see how much of a change is logic.
 */
export function isTestChangedFile(path: string): boolean {
  const kind = classifyChangedFile(path);
  return kind === "tests" || kind === "mocks";
}

function isCppTest(name: string, lowerCaseDirs: ReadonlyArray<string>): boolean {
  if (!CPP_FILE.test(name)) return false;
  return (
    CPP_UNITTEST_NAME.test(name) ||
    lowerCaseDirs.includes("unittests") ||
    (CPP_CLASS_TEST_NAME.test(name) && lowerCaseDirs.some((dir) => CPP_CLASS_TEST_DIR.test(dir)))
  );
}

// `go mod vendor` copies modules under their host, such as `vendor/github.com/spf13/cobra/`. Only
// `.go` files count: a folder such as `vendor/acme.ui/` can hold product code in another language.
const GO_VENDOR_PATH = /(^|\/)vendor\/(?:modules\.txt$|[a-z\d.-]+\.[a-z]+\/.+\.go$)/;

// Paths come from Git, where `/` is the only separator and `\` is a legal filename character.
export function classifyChangedFile(path: string): ChangedFileKind {
  const segments = path.split("/");
  const name = segments.pop() ?? "";
  const dirs = segments.map((segment) => segment.toLowerCase());
  const inDir = (set: ReadonlySet<string>) => dirs.some((dir) => set.has(dir));
  if (
    GENERATED_FILES.has(name.toLowerCase()) ||
    PYLOCK_NAME.test(name) ||
    PNPM_BRANCH_LOCKFILE.test(name) ||
    GENERATED_NAME.test(name) ||
    FLUTTER_LANGUAGE_NAME.test(name) ||
    name === "wire_gen.go" ||
    YARN_DOWNLOAD_PATH.test(path) ||
    inDir(GENERATED_DIRS)
  )
    return "generated";
  if (TAPIOCA_RBI_PATH.test(path)) return "generated";
  if (
    MOCK_NAME.test(name) ||
    DOTNET_SNAPSHOT_NAME.test(name) ||
    MOCK_PREFIX.test(name) ||
    JS_TEST_SUPPORT.test(name) ||
    JS_CAMEL_TEST_FIXTURE.test(name) ||
    dirs.some((dir) => PLAYWRIGHT_SNAPSHOT_DIR.test(dir)) ||
    inDir(MOCK_DIRS)
  )
    return "mocks";
  if (
    TEST_NAME.test(name) ||
    CLASS_TEST_NAME.test(name) ||
    STANDALONE_JS_TEST.test(name) ||
    inDir(TEST_DIRS) ||
    (!JVM_MAIN_SOURCE.test(path) &&
      (CLASS_SPEC_NAME.test(name) ||
        (inDir(SPEC_DIRS) &&
          !SPEC_DOC_NAME.test(name) &&
          !(
            OPENAPI_NAME.test(name) &&
            dirs.findIndex((dir) => SPEC_DIRS.has(dir)) === dirs.length - 1
          )))) ||
    segments.some((segment) => DOTNET_TEST_DIR.test(segment)) ||
    PERL_TEST_PATH.test(path) ||
    GRADLE_TEST_PATH.test(path) ||
    XCODE_TEST_PATH.test(path) ||
    isCppTest(name, dirs)
  )
    return "tests";
  if (GO_VENDOR_PATH.test(path)) return "generated";
  // After mocks and tests, so a snapshot in a fixture folder stays test support.
  if (MIGRATION_SNAPSHOT_PATH.test(path)) return "generated";
  if (ROOM_SCHEMA_PATH.test(path)) return "generated";
  if (SQLX_QUERY_PATH.test(path)) return "generated";
  if (
    (DOCS_NAME.test(name) || LICENSE_VARIANT_NAME.test(name)) &&
    !NOT_DOCS_NAME.test(name) &&
    !REQUIREMENTS_PATH.test(path)
  )
    return "docs";
  if (UNITY_META_PATH.test(path)) return "generated";
  // After docs, so prose in these folders stays visible when tests are hidden.
  if (INTEGRATION_TEST_PATH.test(path)) return "tests";
  if (FLUTTER_PLUGIN_PATH.test(path)) return "generated";
  return "code";
}
