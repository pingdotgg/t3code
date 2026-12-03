import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";

import { brandSource, parseBrandRules } from "./kinBrandEngine.ts";
import { applyGuards } from "./kinBrandGuards.ts";
import { brandMobileConfig } from "./kinBrandMobileConfig.ts";
import { decodeBrandVersion, versionGuards } from "./kinBrandVersion.ts";

describe("Avalon Flow version branding", () => {
  it.live(
    "brands each display and metadata site, with an independent web release and OTA salt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const child = yield* ChildProcessSpawner.ChildProcessSpawner;
        const checkout = yield* path.fromFileUrl(new URL("../../", import.meta.url));
        const source = (file: string) => fs.readFileString(path.join(checkout, file));
        const { version } = yield* decodeBrandVersion(yield* source("branding/version.json"));
        const rules = yield* parseBrandRules(yield* source("branding/rules.yaml"));
        const guards = versionGuards(version);
        const files = new Map<string, string>();
        for (const file of new Set(guards.map((guard) => guard.file))) {
          const original = yield* source(file);
          const branded = brandSource(rules, file, original);
          const result = applyGuards(file, branded.output, guards);
          assert.deepStrictEqual(result.problems, [], file);
          assert.strictEqual(
            result.applied,
            guards.filter((guard) => guard.file === file).length,
            file,
          );
          files.set(file, result.output);
        }
        const branded = (file: string) => files.get(file)!;
        for (const [file, expected] of [
          [
            "apps/mobile/src/connection/platform.ts",
            "authClientMetadata(kinMobileReleaseVersion())",
          ],
          [
            "apps/mobile/src/features/triage/usePrepareTriage.ts",
            "authClientMetadata(kinMobileReleaseVersion())",
          ],
          [
            "apps/mobile/src/features/agent-awareness/remoteRegistration.ts",
            "appVersion: kinMobileReleaseVersion()",
          ],
          [
            "apps/mobile/src/features/observability/tracing.ts",
            "serviceVersion: kinMobileReleaseVersion()",
          ],
          [
            "apps/mobile/src/features/threads/McpAppWebView.tsx",
            'hostVersion: kinMobileReleaseVersion() ?? "0.0.0"',
          ],
          [
            "apps/mobile/src/features/threads/McpAppWebView.tsx",
            't3-code/${kinMobileReleaseVersion() ?? "0.0.0"}',
          ],
          [
            "apps/web/src/components/settings/AboutVersionTitle.tsx",
            "APP_DISPLAY_VERSION as APP_VERSION",
          ],
          ["apps/web/src/routes/__root.tsx", "APP_DISPLAY_VERSION as APP_VERSION"],
          ["apps/web/src/lib/bootError.ts", `version: "${version}"`],
          ["apps/web/src/lib/bootError.ts", "const version = import.meta.env.APP_VERSION;"],
          [
            "apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx",
            "clientVersion: APP_DISPLAY_VERSION",
          ],
          [
            "apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx",
            "? APP_DISPLAY_VERSION",
          ],
          ["apps/web/src/components/settings/EnvironmentsMapDetails.tsx", "? APP_DISPLAY_VERSION"],
          ["apps/desktop/src/app/DesktopAppIdentity.ts", `applicationVersion: "${version}"`],
          ["apps/desktop/src/app/DesktopStartupRecovery.ts", `appVersion: "${version}"`],
          ["apps/desktop/src/app/DesktopStartupRecovery.ts", `Avalon Flow ${version} (`],
          [
            "apps/desktop/src/app/DesktopStartupRecovery.ts",
            "lastStartedVersion === environment.appVersion",
          ],
        ] as const) {
          assert.include(branded(file), expected, file);
        }

        const mapFile = "apps/web/src/components/settings/EnvironmentsMapDetails.tsx";
        const gtImport = (yield* source(mapFile)).match(/^import .* from "gt-react";$/m)?.[0];
        assert.isString(gtImport);
        assert.include(branded(mapFile), gtImport!);

        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "kin-brand-version-" });
        const write = Effect.fn("writeFixture")(function* (file: string, content: string) {
          const dest = path.join(scratch, file);
          yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
          yield* fs.writeFileString(dest, content);
        });
        const mobile = brandMobileConfig(branded("apps/mobile/app.config.ts"));
        assert.deepStrictEqual(mobile.problems, []);
        yield* write("apps/mobile/app.config.ts", mobile.output);
        // Name it .cjs so the isolated fixture has the same module format as the app's actual config.
        yield* write(
          "apps/mobile/fingerprint.config.cjs",
          branded("apps/mobile/fingerprint.config.js"),
        );
        for (const file of [
          "scripts/lib/brand-assets.ts",
          "scripts/lib/public-config.ts",
          "apps/mobile/src/lib/kinOnly.ts",
        ]) {
          yield* write(file, yield* source(file));
        }
        const testflightVersion = JSON.parse(yield* source("apps/mobile/eas.json")).build.testflight
          .env.T3CODE_MOBILE_VERSION;
        const runNode = (script: string, env: Record<string, string> = {}) =>
          child.string(
            ChildProcess.make(process.execPath, ["-e", script], {
              cwd: scratch,
              extendEnv: false,
              stderr: "inherit",
              env,
            }),
          );
        const phone = JSON.parse(
          yield* runNode(
            `
        (async () => {
          const { default: config } = await import("./apps/mobile/app.config.ts");
          const major = require("./apps/mobile/fingerprint.config.cjs").extraSources[0].contents;
          console.log(JSON.stringify({ version: config.version, major,
            policy: config.runtimeVersion.policy, wire: config.extra.t3codeReleaseVersion,
            iosBuild: config.ios.buildNumber, androidCode: config.android.versionCode }));
        })().catch((error) => { console.error(error); process.exitCode = 1; });
      `,
            { APP_VARIANT: "production", T3CODE_MOBILE_VERSION: testflightVersion },
          ),
        );
        assert.deepStrictEqual(phone, {
          version,
          major: version.split(".")[0],
          policy: "fingerprint",
          wire: testflightVersion,
        });

        const skewFile = "apps/web/src/versionSkew.ts";
        files.set(skewFile, brandSource(rules, skewFile, yield* source(skewFile)).output);
        const upstream = JSON.parse(yield* source("apps/web/package.json")).version;
        const { outputFiles } = yield* Effect.promise(() =>
          build({
            stdin: {
              contents: `
            import { APP_DISPLAY_VERSION, APP_VERSION } from "./branding";
            import { resolveVersionMismatch } from "./versionSkew";
            console.log(JSON.stringify({ display: APP_DISPLAY_VERSION, release: APP_VERSION,
              skew: resolveVersionMismatch(${JSON.stringify(upstream)}) }));
          `,
              resolveDir: path.join(checkout, "apps/web/src"),
            },
            bundle: true,
            platform: "node",
            format: "cjs",
            write: false,
            define: {
              "import.meta.env.APP_VERSION": JSON.stringify(upstream),
              "import.meta.env.DEV": "false",
              "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify("avalon"),
            },
            plugins: [
              {
                name: "branded-version",
                setup(builder) {
                  builder.onLoad(
                    { filter: /\/apps\/web\/src\/(?:branding|versionSkew)\.ts$/ },
                    ({ path: file }) => ({
                      contents: branded(path.relative(checkout, file)),
                      loader: "ts",
                    }),
                  );
                },
              },
            ],
          }),
        );
        yield* write("web.cjs", outputFiles[0]!.text);
        assert.deepStrictEqual(JSON.parse(yield* runNode('require("./web.cjs")')), {
          display: phone.version,
          release: upstream,
          skew: null,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
