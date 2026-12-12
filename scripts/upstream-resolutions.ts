import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encode = Schema.encodeSync(fromJsonStringPretty(Schema.Unknown));

function catalog(source: string) {
  const parsed = Option.getOrUndefined(decode(source));
  if (!parsed || !source.startsWith("{\n") || !source.endsWith("\n}\n")) return;
  const rows = new Map<string, string>();
  for (const row of source.slice(2, -3).split(/,\n(?=  "[a-f0-9]{16}": )/)) {
    const key = /^  "([a-f0-9]{16})": /.exec(row)?.[1];
    if (!key || rows.has(key)) return;
    rows.set(key, row);
  }
  if (rows.size === Object.keys(parsed).length) return rows;
}

export function mergeCatalog(base: string, upstream: string, t4: string, english?: string) {
  const original = catalog(base);
  const incoming = catalog(upstream);
  const fork = catalog(t4);
  if (!original || !incoming || !fork) return;
  for (const [key, row] of original) if (fork.get(key) !== row) return;
  let seeds;
  for (const [key, row] of fork) {
    if (original.has(key)) continue;
    const translated = incoming.get(key);
    if (translated !== undefined && translated !== row) {
      // GT seeds new keys with English. An upstream translation wins over that exact seed.
      if (!english) return;
      seeds ??= catalog(english);
      if (seeds?.get(key) !== row) return;
    } else incoming.set(key, row);
  }
  return "{\n" + Array.from(incoming.values()).join(",\n") + "\n}\n";
}

function manifest(source: string) {
  const value = Option.getOrUndefined(decode(source));
  if (value && encode(value) + "\n" === source) return value;
}

function dictionary(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeManifest(base: string, upstream: string, t4: string) {
  const original = manifest(base);
  const incoming = manifest(upstream);
  const fork = manifest(t4);
  if (!original || !incoming || !fork) return;
  for (const key of new Set([...Object.keys(original), ...Object.keys(fork)])) {
    if (!Object.hasOwn(original, key) || !Object.hasOwn(fork, key)) return;
    const before = original[key];
    const after = fork[key];
    const target = incoming[key];
    if (encode(before) === encode(after)) continue;
    if (key !== "exports" && key !== "dependencies") return;
    if (!dictionary(before) || !dictionary(after) || !dictionary(target)) return;
    for (const name of Object.keys(before)) {
      if (!Object.hasOwn(after, name) || encode(before[name]) !== encode(after[name])) return;
    }
    for (const [name, value] of Object.entries(after)) {
      if (Object.hasOwn(before, name)) continue;
      if (name === "__proto__" || name.includes("*")) return;
      if (Object.hasOwn(target, name) && encode(target[name]) !== encode(value)) return;
      target[name] = value;
    }
  }
  return encode(incoming) + "\n";
}

// Limit unions to reviewed, independent insertions. Both sides must have inserted
// at an empty base. A similar-looking replacement must stay in conflict.
const insertions: Record<string, readonly [string, string]> = {
  "apps/desktop/src/electron/ElectronProtocol.ts": [
    "import type { CustomFrontendSource }",
    "import { APP_DEVELOPMENT_SCHEME, APP_SCHEME }",
  ],
  "apps/server/src/mcp/linkOrigin.test.ts": [
    'it.effect("records an agent',
    'it.effect("keeps who started a teammate',
  ],
  "apps/web/src/components/Icons.tsx": ["export const GitHubIcon", "export const XBrandIcon"],
  "apps/web/src/components/chat/RightPanelSurfaceContent.tsx": [
    "const PullRequestDetailPanel =",
    "const DesignPanel =",
  ],
  "apps/web/src/components/chat/TimelineWorkGroupRows.tsx": [
    "import { useMcpServerIcon }",
    "import { useNowMinute }",
  ],
  "apps/web/src/components/settings/SettingsSidebarNav.tsx": ["PlugIcon,", "BuildingIcon,"],
  "apps/web/src/components/settings/settingsSearch.ts": [
    '"/settings/tools",',
    '"/settings/connectors",',
  ],
};

function resolveHunk(file: string, upstream: string, base: string, t4: string) {
  if (!base && file === "packages/client-runtime/src/operations/commands.ts") {
    if (
      (t4.trim() === "type OrchestrationV2ThreadBot," &&
        upstream.trim() === "type OrchestrationV2GetThreadProjectionInput,") ||
      (t4.trim() === "readonly bot?: OrchestrationV2ThreadBot;" &&
        upstream.startsWith(
          "    /** The group the new thread starts in. */\n    readonly group?: ThreadGroup;",
        )) ||
      (t4.trim() === "...(bootstrap?.bot === undefined ? {} : { bot: bootstrap.bot })," &&
        upstream.trim() ===
          "...(bootstrap?.group === undefined ? {} : { group: bootstrap.group }),")
    )
      return t4 + upstream;
  }
  if (!base && file === "packages/contracts/src/orchestrationV2.ts") {
    if (
      t4.trim() === "bot: Schema.optional(OrchestrationV2ThreadBot)," &&
      (upstream
        .trimEnd()
        .endsWith("movedSubagentBranches: Schema.optional(Schema.Array(GitRefName)),") ||
        upstream.trimEnd().endsWith("group: Schema.optional(ThreadGroup),")) &&
      !upstream.includes("bot:")
    )
      return upstream + t4;
    if (
      t4.trimEnd().endsWith("respondedBy: Schema.optional(OrchestrationV2MessageAuthor),") &&
      upstream.includes("createdBy: Schema.optional(OrchestrationV2Actor),") &&
      upstream
        .trimEnd()
        .endsWith("creationSource: Schema.optional(OrchestrationV2CreationSource),") &&
      !upstream.includes("respondedBy:")
    )
      return upstream + t4;
  }
  if (
    !base &&
    file === "apps/server/src/orchestration-v2/ThreadSearch.ts" &&
    t4.trim() === "searchableThreadCondition," &&
    upstream.trim() === "plainSearchText,\n  searchableThreadCondition,"
  )
    return upstream;
  if (
    file === "apps/mobile/src/features/threads/floating-working-control.tsx" &&
    base.trim() === 'props.status?.kind === "child-input";' &&
    upstream === base.replace(";", ' ||\n    props.status?.kind === "goal";') &&
    t4 === base.replace(";", ' ||\n    props.status?.kind === "background";')
  ) {
    return upstream.replace(";", ' ||\n    props.status?.kind === "background";');
  }
  if (
    file === "apps/web/src/components/chat/TimelineUserMessageRow.tsx" &&
    base.trim() ===
      'import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";' &&
    upstream ===
      base.replace(
        "{ resolveUserMessagePresentation }",
        "{\n  resolveUserMessagePresentation,\n  splitUserMessageFileQuotes,\n}",
      ) &&
    t4.includes("  resolveUserMessagePresentation,\n  userMessageSenderLabel,")
  ) {
    return t4.replace(
      "  userMessageSenderLabel,",
      "  splitUserMessageFileQuotes,\n  userMessageSenderLabel,",
    );
  }
  if (
    file === "apps/web/src/components/RightPanelTabs.browser.test.tsx" &&
    !upstream &&
    base &&
    t4.replace(/^ +(?:onAddDesign=\{noop\}|designAvailable=\{false\})\n/gm, "") === base
  )
    return "";
  if (
    file === "apps/web/src/routes/_chat.settings.tsx" &&
    upstream.includes('pathname === "/settings/scheduled-tasks"') &&
    t4.trim() ===
      'if (\n    SETTINGS_DEVICE_ONLY_PATHS.has(pathname) ||\n    pathname === "/settings/projects" ||\n    pathname === "/settings/company"\n  ) {' &&
    base.trim() ===
      'if (SETTINGS_DEVICE_ONLY_PATHS.has(pathname) || pathname === "/settings/projects") {'
  ) {
    return upstream.replace(
      'pathname === "/settings/scheduled-tasks"',
      'pathname === "/settings/company" ||\n    pathname === "/settings/scheduled-tasks"',
    );
  }
  if (
    !base &&
    file === "apps/web/src/hooks/useThreadActionMenu.ts" &&
    ((upstream.trimStart().startsWith("const groups = joinableGroups") &&
      t4.trimStart().startsWith("const handOffSource =")) ||
      (upstream.trimStart().startsWith("...(shortcutLabel ?") &&
        t4.trimStart().startsWith("...(handOff ?")))
  )
    return upstream + t4;
  if (file === "apps/web/src/rightPanelStore.ts") {
    const anchor = '              surface.kind !== "files" &&\n';
    const withDesign = anchor + '              surface.kind !== "design" &&\n';
    if (
      upstream.split(anchor).length === 2 &&
      base.includes("  " + anchor) &&
      t4 ===
        base.replace(
          "  " + anchor,
          "  " + anchor + '                surface.kind !== "design" &&\n',
        )
    )
      return upstream.replace(anchor, withDesign);
  }
  if (
    file === "apps/web/src/components/settings/IntegrationsSettings.tsx" &&
    !t4 &&
    upstream.startsWith("const importFailureReason =") &&
    base === "export " + upstream
  )
    return "";
  const before = base.split("\n");
  const after = t4.split("\n");
  if (
    base !== t4 &&
    before.length === after.length &&
    before.every((line, i) => line === after[i] || line.replaceAll("T3 Code", "T4") === after[i])
  )
    return upstream.replaceAll("T3 Code", "T4");
  if (file.endsWith(".test.ts") && base) {
    const unbranded = t4
      .replaceAll("T3_HOME_DIR_NAME", '".t3"')
      .replaceAll("com.t3everything.", "com.t3tools.")
      .replaceAll("t3everything", "t3code")
      .replaceAll("T3Everything", "T3Code");
    if (
      unbranded === base.replaceAll("t3code-v2", "t3code") &&
      (!upstream || file === "apps/server/src/cli/theme.test.ts")
    )
      return upstream;
    if (!upstream && t4.startsWith(base)) {
      const added = t4.slice(base.length);
      if (
        added.trim() === 'import { T3_HOME_DIR_NAME } from "@t3tools/shared/appIdentity";' ||
        added.trim() === 'import * as SecureRandom from "effect/crypto/SecureRandom";' ||
        added.trim() === "BrowserCredentialError,"
      )
        return added;
    }
  }
  if (!base) {
    const pair = insertions[file];
    if (pair && upstream.trimStart().startsWith(pair[0]) && t4.trimStart().startsWith(pair[1]))
      return upstream + t4;
  }
}

const markers = /^(?:<{7}|>{7}|={7}|\|{7})/m;
export function mergeCode(file: string, source: string) {
  if (
    file === "apps/web/src/components/settings/IntegrationsSettings.tsx" &&
    !source.includes(
      'import { importFailureReason, type ImportOutcome } from "./browserImportWizard.logic";',
    )
  )
    return;
  const resolved = source.replace(
    /^<<<<<<< [a-f0-9]+\n(.*?)^\|\|\|\|\|\|\| [a-f0-9]+\n(.*?)^=======\n(.*?)^>>>>>>> [a-f0-9]+\n/gms,
    (match, upstream: string, base: string, t4: string) =>
      markers.test(upstream) || markers.test(base) || markers.test(t4)
        ? match
        : (resolveHunk(file, upstream, base, t4) ?? match),
  );
  if (resolved === source || markers.test(resolved)) return;
  const homeImport = 'import { T3_HOME_DIR_NAME } from "@t3tools/shared/appIdentity";\n';
  return resolved.includes(homeImport) && resolved.split("T3_HOME_DIR_NAME").length === 2
    ? resolved.replace(homeImport, "")
    : resolved;
}
