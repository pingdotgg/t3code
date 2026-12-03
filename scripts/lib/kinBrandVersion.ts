import * as Schema from "effect/Schema";
import type { Guard } from "./kinBrandGuards.ts";

export const decodeBrandVersion = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String.check(Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)),
    }),
  ),
);

const mobileConfig = "apps/mobile/app.config.ts";
const mobileUpstream = 'repoEnv.T3CODE_MOBILE_VERSION ?? "2.4.1"';

const pair = (source: string) => ({ context: `({ ${source} })`, selector: "pair" });

export function versionGuards(version: string): ReadonlyArray<Guard> {
  const display = JSON.stringify(version);
  const displayOnly = "Show the Avalon Flow version without changing upstream release identity.";
  const mobileMetadata = "Keep mobile wire and integration metadata on the upstream version.";
  return [
    {
      file: mobileConfig,
      reason: "Use the Avalon Flow marketing version even under EAS TestFlight's override.",
      pattern: pair(`version: ${mobileUpstream}`),
      replace: `version: ${display}`,
    },
    {
      file: mobileConfig,
      reason: mobileMetadata,
      pattern: pair("appVariant: APP_VARIANT"),
      replace: `appVariant: APP_VARIANT,\n    t3codeReleaseVersion: ${mobileUpstream}`,
    },
    {
      file: "apps/mobile/fingerprint.config.js",
      reason: "Salt the OTA runtime with the branded app's major, not an upstream env override.",
      pattern: "const version = process.env.T3CODE_MOBILE_VERSION ?? $DEFAULT;",
      replace: String.raw`const version = appConfig.match(/^ {2}version: "([^"]+)"/m)?.[1];`,
    },
    ...(
      [
        ["connection/platform.ts", "../lib", false],
        ["features/triage/usePrepareTriage.ts", "../../lib", false],
        ["features/observability/tracing.ts", "../../lib", true],
        ["features/agent-awareness/remoteRegistration.ts", "../../lib", true],
        ["features/threads/McpAppWebView.tsx", "../../lib", false],
      ] as const
    ).flatMap(([path, lib, keepsConstants]) => {
      const file = `apps/mobile/src/${path}`;
      const isMcp = path === "features/threads/McpAppWebView.tsx";
      const use = "Constants.expoConfig?.version";
      const accessor = "kinMobileReleaseVersion()";
      const constantsImport = 'import Constants from "expo-constants";';
      return [
        {
          file,
          reason: mobileMetadata,
          pattern: constantsImport,
          replace:
            (keepsConstants ? `${constantsImport}\n` : "") +
            `import { kinMobileReleaseVersion } from "${lib}/kinMobileReleaseVersion";`,
        },
        ...(isMcp
          ? [
              {
                file,
                reason: mobileMetadata,
                pattern: pair(`hostVersion: ${use} ?? "0.0.0"`),
                replace: `hostVersion: ${accessor} ?? "0.0.0"`,
              },
              {
                file,
                reason: mobileMetadata,
                pattern: pair('userAgent: `t3-code/${Constants.expoConfig?.version ?? "0.0.0"}`'),
                replace: 'userAgent: `t3-code/${kinMobileReleaseVersion() ?? "0.0.0"}`',
              },
            ]
          : [{ file, reason: mobileMetadata, pattern: use, replace: accessor }]),
      ];
    }),
    {
      file: "apps/web/src/branding.ts",
      reason: displayOnly,
      pattern: 'export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";',
      replace:
        'export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";\n' +
        `export const APP_DISPLAY_VERSION = ${display};`,
    },
    {
      file: "apps/web/src/components/settings/AboutVersionTitle.tsx",
      reason: displayOnly,
      pattern: 'import { APP_VERSION } from "../../branding";',
      replace: 'import { APP_DISPLAY_VERSION as APP_VERSION } from "../../branding";',
    },
    {
      file: "apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx",
      reason: displayOnly,
      pattern: pair("clientVersion: APP_VERSION"),
      replace: "clientVersion: APP_DISPLAY_VERSION",
    },
    {
      file: "apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx",
      reason: displayOnly,
      pattern: 'import { APP_VERSION } from "~/branding";',
      replace: 'import { APP_DISPLAY_VERSION } from "~/branding";',
    },
    {
      file: "apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx",
      reason: "The server that serves this copy shares its display version; remote hosts do not.",
      pattern: pair("serverVersion: environment.serverConfig?.environment.serverVersion"),
      replace: `serverVersion: environment.serverConfig && (environment.entry.target._tag === "PrimaryConnectionTarget"
              ? APP_DISPLAY_VERSION
              : environment.serverConfig.environment.serverVersion)`,
    },
    {
      file: "apps/web/src/components/settings/EnvironmentsMapDetails.tsx",
      reason: "Only the host serving this copy shares its display version.",
      pattern: 'import { environmentCatalog } from "~/connection/catalog";',
      replace:
        'import { APP_DISPLAY_VERSION } from "~/branding";\nimport { environmentCatalog } from "~/connection/catalog";',
    },
    {
      file: "apps/web/src/components/settings/EnvironmentsMapDetails.tsx",
      reason:
        "Keep the real remote host version; show the display version only for this copy's host.",
      pattern: "` · ${environment.serverConfig.environment.serverVersion}`",
      replace:
        '` · ${environment.entry.target._tag === "PrimaryConnectionTarget" ? APP_DISPLAY_VERSION : environment.serverConfig.environment.serverVersion}`',
    },
    {
      file: "apps/web/src/routes/__root.tsx",
      reason: displayOnly,
      pattern: 'import { APP_DISPLAY_NAME, APP_VERSION } from "../branding";',
      replace:
        'import { APP_DISPLAY_NAME, APP_DISPLAY_VERSION as APP_VERSION } from "../branding";',
    },
    {
      file: "apps/web/src/lib/bootError.ts",
      reason: displayOnly,
      pattern: { context: "({ version, channel: 0 })", selector: "shorthand_property_identifier" },
      replace: `version: ${display}`,
    },
    {
      file: "apps/desktop/src/app/DesktopAppIdentity.ts",
      reason: displayOnly,
      pattern: pair("applicationVersion: environment.appVersion"),
      replace: `applicationVersion: ${display}`,
    },
    {
      file: "apps/desktop/src/app/DesktopStartupRecovery.ts",
      reason: displayOnly,
      pattern: pair("appVersion: environment.appVersion"),
      replace: `appVersion: ${display}`,
    },
    {
      file: "apps/desktop/src/app/DesktopStartupRecovery.ts",
      reason: displayOnly,
      pattern:
        "`T3 Code ${environment.appVersion} (${environment.platform} ${environment.processArch}) could not start.\\n${failure.value.reason}\\n\\n${failure.value.output}`",
      replace:
        `\`Avalon Flow ${version} (` +
        "${environment.platform} ${environment.processArch}) could not start.\\n${failure.value.reason}\\n\\n${failure.value.output}`",
    },
  ];
}
