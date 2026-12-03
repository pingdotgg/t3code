// Guards stop paths Kin can't support yet in the branded copy with a clear message. An Effect.fn
// gets a last combinator that fails first (an early return would make the body unreachable and
// break type narrowing); a plain function returns null first. A target found other than once
// fails the run, so an upstream rename can't silently drop a guard.
import { Lang, parse, type Edit, type NapiConfig, type SgNode } from "@ast-grep/napi";

const NO_RELEASES = "Avalon Flow doesn't publish releases yet; run Avalon Flow from source.";
const NO_TRIAGE =
  "Avalon Flow has no triage yet: this flow files issues into T3 Code's repository. Report Avalon Flow problems to Avalon Flow's maintainers.";
const NO_MOBILE_DEV_CLIENT =
  "Avalon Flow has no prebuilt mobile dev client yet; this installs T3 Code's. Build Avalon Flow's with Expo prebuild (apps/mobile).";

export type Guard = {
  readonly file: string;
  readonly reason: string;
} & (
  | /** `Effect.fn("<span>")(function* …)`, which fails with `error` instead. */
    { readonly span: string; readonly error: string }
  /** `function <name>(…)`, which returns `null` first. */
  | { readonly function: string }
  /**
   * An ast-grep `pattern` (whitespace-insensitive) that is replaced with `replace`. A fragment
   * that isn't a statement, such as an object property, takes a `context` and a `selector`.
   */
  | {
      readonly pattern: string | { readonly context: string; readonly selector: string };
      readonly replace: string;
    }
);

export const GUARDS: ReadonlyArray<Guard> = [
  {
    file: "packages/shared/src/providerAuthReturnUrl.ts",
    reason: "Provider sign-in must return to either hosted client, not arbitrary preview origins.",
    pattern: 'url.origin === "https://app.t3.codes"',
    replace: '["https://app.t3.codes", "https://app.avalonflow.app"].includes(url.origin)',
  },
  {
    file: "apps/web/src/components/HostedEmptyState.tsx",
    reason: "The settings page can mint a link for the server address the owner is using.",
    pattern: '<RunOnComputer command="t3 pair" />',
    replace:
      "<p><T>On your Avalon Flow server, open Settings → Sharing &amp; access → Authorized clients and choose Create link.</T></p>",
  },
  {
    file: "apps/web/src/components/auth/ConnectAgentSurface.tsx",
    reason: "Pairing codes are created in Sharing & access, not with an unshipped command.",
    pattern:
      '<T>\n                Get one from Use T3 Code in another app (MCP), Settings → Sharing & access, or{" "}\n                <code>t3 auth pairing create</code> on this machine.\n              </T>',
    replace: "<T>Get a pairing code in Settings → Sharing & access.</T>",
  },
  {
    file: "apps/server/src/cli/up.ts",
    reason: "Do not print examples for managing the upstream boot service.",
    pattern:
      'Command.withExamples([{ command: "t3 up", description: "Choose remote access." }, $$$REST])',
    replace:
      'Command.withExamples([{ command: "node ~/kin-current/apps/server/dist/bin.mjs connect link --headless", description: "Link remote access on the Avalon Flow host." }])',
  },
  {
    file: "apps/server/src/cli/up.ts",
    reason: "Print the actual source command for status.",
    pattern:
      'Command.withExamples([{ command: "t3 status", description: "Show the settings." }, $$$REST])',
    replace:
      'Command.withExamples([{ command: "node ~/kin-current/apps/server/dist/bin.mjs connect status", description: "Check remote access on the Avalon Flow host." }])',
  },
  {
    file: "apps/web/src/browser/ServerBrowserSurface.tsx",
    reason: "Browser sandbox setup belongs to the server owner, not an upstream npm package.",
    pattern: '<CommandBlock command={hostSetup.command} className="w-full max-w-md text-left" />',
    replace:
      '<p className="text-sm text-muted-foreground"><T>Ask the server owner to finish browser setup on the host.</T></p>',
  },
  {
    file: "apps/web/src/browser/ServerBrowserSurface.tsx",
    reason: "The source-host message does not display a shell command.",
    pattern: 'import { CommandBlock } from "~/components/CommandBlock";',
    replace: "",
  },
  {
    file: "apps/web/src/components/ServerUpdateAction.tsx",
    reason:
      "A source-built host has no npm command to copy. Reuse the disabled control for the owner instruction.",
    pattern:
      "const updatesDenial = managedUpdatesDenial(useManagedPolicy(environmentId), messages);",
    replace:
      "const updatesDenial = managedUpdatesDenial(useManagedPolicy(environmentId), messages) ?? (selfUpdate === null ? gt`Ask the server owner to update Avalon Flow on the host.` : undefined);",
  },
  {
    file: "apps/web/src/components/sidebar/updateEverything.logic.ts",
    reason: "Server release tracks cannot be switched with the upstream CLI.",
    pattern: "skip(resolve(msg`run \\`${{ command: $CLI }}\\` there`));",
    replace: 'skip(resolve(msg("Ask the server owner to update Avalon Flow on the host.")));',
  },
  {
    file: "apps/server/src/cli/pair.ts",
    reason: "A mismatched source build cannot be fixed by downloading a T3 Code release.",
    pattern: "`Pair with the matching CLI instead: \\`${this.pairCommand}\\`.`",
    replace:
      '"Ask the server owner for the matching Avalon Flow build, then create a new pairing code."',
  },
  {
    file: "apps/server/src/cli/pair.ts",
    reason: "The diagnostic no longer exposes an upstream npm invocation.",
    pattern: {
      context: "({pairCommand: `npx t3@${$VERSION} pair${baseDirArgs}`})",
      selector: "pair",
    },
    replace: "pairCommand: `node ~/kin-current/apps/server/dist/bin.mjs pair${baseDirArgs}`",
  },
  {
    file: "apps/server/src/cli/connect.ts",
    reason: "Headless status prints the same supported link command as hosted setup.",
    pattern: {
      context: '({link: yield* resolveHostCliHint("connect link", flags.baseDir)})',
      selector: "pair",
    },
    replace: 'link: "node ~/kin-current/apps/server/dist/bin.mjs connect link --headless"',
  },
  {
    file: "apps/server/src/cli/connect.ts",
    reason: "The upstream background service is not how the Avalon Flow host is operated.",
    pattern:
      "`No running server answered, so reachability was not checked. Check the background service with \\`${commands.serviceStatus}\\`.`",
    replace:
      '"No running server answered, so reachability was not checked. Ask the server owner to check the Avalon Flow service."',
  },
  {
    file: "apps/server/src/cli/service.ts",
    reason: "The source host is installed by its owner rather than by the upstream installer.",
    pattern: "`T3 Code service\\n  Status: not installed\\n  Next: Run \\`${commands.install}\\`.`",
    replace:
      '"Avalon Flow service\\n  Status: no upstream background service installed\\n  The server owner manages the Avalon Flow host service separately."',
  },
  {
    file: "apps/server/src/cli/service.ts",
    reason: "An older release command cannot repair a source-built host.",
    pattern:
      "`  Next: Run \\`${commands.update}\\` to match it, or pass \\`--allow-downgrade\\` to \\`${commands.install}\\` explicitly.`",
    replace: '"  Next: ask the server owner to check the running Avalon Flow build."',
  },
  {
    file: "apps/server/src/cli/service.ts",
    reason: "Repair a source-built server via its owner, not the upstream installer.",
    pattern: "`  Next: Run \\`${commands.install}\\` to repair it.`",
    replace: '"  Next: ask the server owner to check the Avalon Flow host service."',
  },
  {
    file: "apps/server/src/cloud/bootService.ts",
    reason: "Tell readers to check Avalon Flow, not the upstream service.",
    pattern: {
      context: 'switch (problem) { case "service-stopped": return $MESSAGE; }',
      selector: "switch_case",
    },
    replace:
      'case "service-stopped": return "The service is not running. Ask the server owner to check the Avalon Flow service and its logs.";',
  },
  {
    file: "apps/server/src/cloud/bootService.ts",
    reason: "The upstream repair command cannot install Avalon Flow.",
    pattern:
      "`The service is not enabled to start automatically. Run \\`${commands.install}\\` to repair it.`",
    replace:
      '"The service does not start automatically. Ask the server owner to check the Avalon Flow service."',
  },
  {
    file: "apps/server/src/cloud/ConnectReachability.ts",
    reason:
      "Avalon Flow keeps startup log policy separate from the probe result and connector recovery.",
    pattern: 'import * as ServerSecretStore from "../auth/ServerSecretStore.ts";',
    replace:
      'import * as ServerSecretStore from "../auth/ServerSecretStore.ts";\n' +
      'import { makeConnectReachabilityLog } from "../kin/host/connectReachabilityLog.ts";',
  },
  {
    file: "apps/server/src/cloud/ConnectReachability.ts",
    reason: "The startup grace window starts when the reachability monitor starts.",
    pattern: "const checkCounter = yield* Ref.make(0);",
    replace:
      "const checkCounter = yield* Ref.make(0);\n" +
      "  const changedConnectReachabilityLog = yield* makeConnectReachabilityLog;",
  },
  {
    file: "apps/server/src/cloud/ConnectReachability.ts",
    reason:
      "A transient startup 530 should not report an outage, but a persistent miss still should.",
    pattern: "const changed = Option.match(previous, $CASES);",
    replace:
      "if (!(yield* isLatest(order))) return result;\n" +
      "    const changed = yield* changedConnectReachabilityLog(result);",
  },
  {
    file: "apps/server/src/cli/update.ts",
    reason: "`t3 update` would find, download and switch this machine to T3 Code's latest release.",
    span: "cli.update.run",
    error: `new CliUpdateError({ reason: ${JSON.stringify(NO_RELEASES)} })`,
  },
  {
    file: "apps/server/src/cli/update.ts",
    reason: "The preview warning must not suggest switching back via the upstream release CLI.",
    pattern:
      "`  will have to switch back to ${currentChannel} yourself with \\`t3 update --channel ${currentChannel} --allow-downgrade\\`.`",
    replace: '"  Ask the server owner to switch back to the previous build."',
  },
  {
    file: "apps/server/src/cli/install.ts",
    reason:
      "`t3 install` links a standalone runtime from T3 Code's installers or npm launcher, and " +
      "without one it points at T3's install scripts.",
    span: "cli.install.install",
    error: `new CliInstallError({ reason: ${JSON.stringify(NO_RELEASES)} })`,
  },
  {
    file: "apps/server/src/cloud/pinnedRuntime.ts",
    reason:
      "Every published runtime install goes through here: `t3 service install` and `t3 up` " +
      "(the boot service), `t3 update`, and the server's self-update. Each would download and " +
      "run T3 Code's release.",
    span: "cloud.pinned_runtime.ensure_installed",
    error: `new PinnedRuntimeInstallError({ step: ${JSON.stringify(`installing a published runtime (${NO_RELEASES.replace(/\.$/, "")})`)} })`,
  },
  {
    file: "apps/server/src/telemetry/AnalyticsService.ts",
    reason:
      "Its default key and host are T3 Code's PostHog project, so a Kin server would report " +
      "usage, including install owners, to T3's account. Off unless T3CODE_TELEMETRY_ENABLED=true.",
    pattern: "const enabledByDefault = !isCiEnvironment(hostEnvironment);",
    // Keeps the import in use so the copy still lints.
    replace: "const enabledByDefault = !isCiEnvironment(hostEnvironment) && false;",
  },
  {
    file: "apps/server/src/cli/triage.ts",
    reason:
      "`t3 triage` investigates T3 Code's source and helps file the issue in pingdotgg/t3code, " +
      "which is the wrong tracker for Kin.",
    pattern: "const explicitBaseDir = Option.getOrUndefined(flags.baseDir);",
    // Stops the handler while its success type stays intact, so the rest keeps its types. A
    // UserError prints as a plain message, not a stack trace.
    replace:
      'const explicitBaseDir = yield* Effect.fail(new CliError.UserError({ cause: "triage", ' +
      `userMessage: ${JSON.stringify(NO_TRIAGE)} })).pipe(` +
      "Effect.as(Option.getOrUndefined(flags.baseDir)));",
  },
  {
    file: "apps/server/src/cli/triage.ts",
    reason: "The `t3 triage` guard above fails with the CLI's own user error.",
    pattern: 'import { Command, Flag } from "effect/cli";',
    replace: 'import { CliError, Command, Flag } from "effect/cli";',
  },
  {
    file: "apps/server/src/environment/ServerEnvironment.ts",
    reason:
      "Every Report issue entry point (the web and mobile command palettes) shows only for a " +
      "server that reports triage, so a Kin server hides them; triage files into T3 Code's " +
      "repository and its fallback suggests `npx t3 triage`, T3's published CLI on ~/.t3.",
    pattern: { context: "({ triage: true })", selector: "pair" },
    replace: "triage: false",
  },
  {
    file: "apps/desktop/src/app/DesktopConfig.ts",
    reason:
      "Kin's desktop app reads its own home override, so a T3CODE_HOME in someone's environment " +
      "never points Kin at T3 Code's data. (The ignore list keeps T3CODE_ names for rules.)",
    pattern: { context: '({ t3Home: trimmedString("T3CODE_HOME") })', selector: "pair" },
    replace: 't3Home: trimmedString("KIN_HOME")',
  },
  {
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    reason:
      "The desktop app has no release stage, so its window, menu and About panel say Avalon Flow, " +
      'never "Avalon Flow (Beta)".',
    pattern: {
      context: "({ displayName: `${APP_BASE_NAME} (${stageLabel})` })",
      selector: "pair",
    },
    replace: "displayName: APP_BASE_NAME",
  },
  {
    file: "apps/desktop/src/app/DesktopAppIdentity.ts",
    reason:
      "The app name labels its macOS menu, which says About, Hide and Quit Avalon Flow, not " +
      '"Avalon Flow Beta".',
    pattern:
      "electronApp.setName(`${environment.branding.baseName} ${environment.branding.stageLabel}`)",
    replace: "electronApp.setName(environment.branding.baseName)",
  },
  {
    file: "apps/web/src/components/chat/TriageDraftHero.tsx",
    reason: "The triage draft's hero suggests `npx t3 triage`; Kin opens no triage drafts.",
    function: "TriageDraftHero",
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    reason:
      "The startup error page suggests `npx t3 triage` (or the desktop's `t3 triage`), which " +
      "runs T3 Code's triage and files into its repository.",
    pattern:
      'element("div", {}, [element("p", { textContent: $TEXT }), ' +
      'element("div", { id: "boot-error-command" }, [command, copyCommand])])',
    replace: "...[]",
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    reason:
      "Nothing shows the triage command once its block is gone; don't ask the desktop for it.",
    pattern: "void resolveTriageCommand(bridge).then((value) => (command.textContent = value));",
    replace: "",
  },
  {
    file: "apps/desktop/src/app/DesktopStartupRecovery.ts",
    reason:
      "Startup recovery's reinstall offer opens a release tag of T3 Code's; Kin publishes no " +
      "releases, so it opens Kin's source instead (see the rules for its text).",
    pattern: "electronShell.openExternal(`${RELEASES_URL}/tag/v${current.version}`)",
    replace: "electronShell.openExternal(RELEASES_URL)",
  },
  {
    file: "apps/server/src/triage/TriageService.ts",
    reason: "The app's Report issue flow: the same triage, aimed at T3 Code's repository.",
    span: "TriageService.prepare",
    error: `new ServerPrepareTriageError({ cause: new Error(${JSON.stringify(NO_TRIAGE)}) })`,
  },
  {
    file: "scripts/mobile-native-client.ts",
    reason:
      "`vp run mobile:install` installs T3's prebuilt dev client (com.t3tools.t3code.dev) from " +
      "T3's shared build cache and opens it with t3code-dev://, so it would run T3 Code's app.",
    span: "nativeClient.main",
    error: `new NativeClientError({ message: ${JSON.stringify(NO_MOBILE_DEV_CLIENT)} })`,
  },
  {
    file: "apps/web/src/components/settings/MobileAppSettingsRow.tsx",
    reason:
      "Its store links install T3 Code's mobile app, which can't open Kin's kin:// pairing links.",
    function: "MobileAppSettingsRow",
  },
  {
    file: "apps/web/src/components/onboarding/WelcomePage.tsx",
    reason:
      "The Welcome page's Phone section shows a QR code for T3 Code's mobile app, which can't " +
      "open Kin's kin:// pairing links.",
    function: "PhoneSection",
  },
  {
    file: "apps/web/src/hostedPairing.ts",
    reason: "Recognize preview origins as hosted without advertising a latest/nightly switch.",
    pattern: "if (configuredHostedAppChannel()) { return true; }",
    replace:
      'if (import.meta.env.VITE_HOSTED_APP_CHANNEL === "avalon" || configuredHostedAppChannel()) { return true; }',
  },
  {
    file: "apps/web/src/components/onboarding/WelcomePage.tsx",
    reason: "Avalon Flow does not send users to T3 Code's privacy policy.",
    function: "TelemetryNotice",
  },
  {
    file: "apps/web/src/components/settings/SettingsPanels.tsx",
    reason: "Do not link to T3 Code's privacy policy from Avalon Flow settings.",
    pattern: '<SettingsRow {...setting("privacy-policy")} $$$PROPS />',
    replace: "{null}",
  },
  {
    file: "scripts/build-desktop-artifact.ts",
    reason:
      "Kin's Windows payload is 109 files, over upstream's cap of 80: Kin keeps the bundled " +
      "server (with its 41-entry compile cache) so a later version can make this computer the " +
      "team's host. The cap still catches a payload that balloons.",
    pattern: "export const WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 80;",
    replace: "export const WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 128;",
  },
];

/** Where the guard goes: after a function body's `{`, or after an Effect.fn's last argument. */
const insertionPoints = (
  root: SgNode,
  guard: Exclude<Guard, { readonly replace: string }>,
): ReadonlyArray<number> => {
  if ("function" in guard) {
    return root
      .findAll({ rule: { kind: "function_declaration" } })
      .filter((node) => node.field("name")?.text() === guard.function)
      .flatMap((node) => node.field("body") ?? [])
      .map((body) => body.range().start.index + 1);
  }
  // Effect.fn("span")(function* (…) { … }): the inner call names the span, the outer takes the body.
  return root
    .findAll({ rule: { kind: "call_expression" } })
    .filter((outer) => {
      const inner = outer.field("function");
      return (
        inner?.kind() === "call_expression" &&
        inner.field("function")?.text() === "Effect.fn" &&
        inner.field("arguments")?.child(1)?.text() === JSON.stringify(guard.span)
      );
    })
    .flatMap(
      (outer) =>
        outer
          .field("arguments")
          ?.children()
          .filter((arg) => arg.isNamed())
          .at(-1) ?? [],
    )
    .map((last) => last.range().end.index);
};

const label = (guard: Guard) =>
  "span" in guard
    ? `Effect.fn("${guard.span}")`
    : "pattern" in guard
      ? `match for ${typeof guard.pattern === "string" ? guard.pattern : guard.pattern.context}`
      : `function ${guard.function}`;

const insertion = (guard: Exclude<Guard, { readonly replace: string }>) =>
  // Failing ahead of the body keeps the function's success type, so callers still typecheck.
  "span" in guard
    ? `, (effect) => Effect.andThen(Effect.fail(${guard.error}), effect)`
    : "\n  return null;";

/** Applies the guards for `file`; a target that isn't found exactly once is a problem. */
export function applyGuards(
  file: string,
  source: string,
  all: ReadonlyArray<Guard> = GUARDS,
): { readonly output: string; readonly applied: number; readonly problems: ReadonlyArray<string> } {
  const guards = all.filter((guard) => guard.file === file);
  if (guards.length === 0) return { output: source, applied: 0, problems: [] };
  const root = parse(file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript, source).root();
  const edits: Array<Edit> = [];
  const problems: Array<string> = [];
  for (const guard of guards) {
    if ("pattern" in guard) {
      const matcher: string | NapiConfig =
        typeof guard.pattern === "string" ? guard.pattern : { rule: { pattern: guard.pattern } };
      const matches = root.findAll(matcher);
      if (matches.length !== 1) {
        problems.push(`guard expected one ${label(guard)} in ${file}, found ${matches.length}`);
        continue;
      }
      edits.push(matches[0]!.replace(guard.replace));
      continue;
    }
    const points = insertionPoints(root, guard);
    if (points.length !== 1) {
      problems.push(`guard expected one ${label(guard)} in ${file}, found ${points.length}`);
      continue;
    }
    edits.push({ startPos: points[0]!, endPos: points[0]!, insertedText: insertion(guard) });
  }
  if (problems.length > 0) return { output: source, applied: 0, problems };
  return { output: root.commitEdits(edits), applied: edits.length, problems };
}
