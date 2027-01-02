import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { AppRoute } from "../../routes.ts";
import { AgentSessionScanResult, AgentSessionSource } from "@t3tools/contracts/agentSessions";
import { ServerProvider, ServerTelemetryStatus } from "@t3tools/contracts/server";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProjectId, EnvironmentId, CommandId } from "@t3tools/contracts/baseSchemas";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { M as Messages } from "gt-i18n";
import { msg, plural, part as gtPart } from "gt-i18n";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { DeclineNavigation } from "../../lib/navigationBlocks.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as TelemetryFleet from "../../services/TelemetryFleet.ts";
import { hostNote } from "../settings/TelemetrySettings.ts";
import { managedTelemetryOffMessage } from "@t3tools/client-runtime/contract-labels";
import { FolderSearch } from "lucide";
import { DesktopSignInStep } from "./DesktopSignInStep.ts";

import { Alert, Button, Checkbox, InlineButton, LucideIcon, Toast } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { WelcomePhone } from "./WelcomePhone.ts";
import { WelcomeAgents } from "./WelcomeAgents.ts";
import { WelcomeAgentsEnvironment } from "./welcomeAgentsState.ts";
import { interleave, part } from "../workflows/workflowUi.ts";
import {
  defaultProjectPaths,
  groupWelcomeAgents,
  EMPTY_IMPORT_PROGRESS,
  importedThreadTotal,
  importWarning,
  landingProject,
  WelcomeImportProgress,
  type WelcomeImportWarning,
  pickedPaths,
  selectionOf,
  WelcomeImportSelection,
  welcomeImportSelectionKey,
} from "./welcomeLogic.ts";
import { storedJson } from "../../lib/storage.ts";

const ImportProject = Schema.Struct({
  path: Schema.String,
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
});

const pickedFrom = (
  candidates: ReadonlyArray<{ readonly path: string }>,
  paths: ReadonlyArray<string>,
) =>
  Object.fromEntries(
    candidates.map((candidate) => [candidate.path, paths.includes(candidate.path)]),
  );

const SCAN_LIMIT_MESSAGE = msg(
  "Scan limit reached. Some projects or conversations may be missing.",
);

const IMPORT_SOURCE_NAMES: Record<AgentSessionSource, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

const PRIVACY_POLICY_URL = "https://t3.codes/privacy-policy";

const TelemetryOff = Schema.Struct({
  /** The organization whose policy turns product usage data off. */
  organization: Schema.NullOr(Schema.String),
  /** This computer's lock while it holds telemetry at Off. */
  lock: Schema.NullOr(
    Schema.Struct({
      state: Schema.Literals(["editable", "locked", "read_only", "offline", "unsupported"]),
      status: ServerTelemetryStatus,
    }),
  ),
});

export const WelcomeModel = Schema.Struct({
  /** The computer this page sets up, once the resume link is read; null is the primary. */
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.NullOr(Schema.String),
  os: Schema.String,
  cwd: Schema.String,
  providers: Schema.NullOr(Schema.Array(ServerProvider)),
  binaryPaths: Schema.Record(Schema.String, Schema.String),
  codexModes: Schema.Record(Schema.String, Schema.String),
  loadError: Schema.NullOr(Schema.String),
  actionError: Schema.NullOr(Schema.String),
  /** The computer as its agents' setup reads it, kept current while an agent installs. */
  agents: Schema.NullOr(WelcomeAgentsEnvironment),
  /** The agent a chat banner's Set up asked for; never one on another computer. */
  setupInstanceId: Schema.NullOr(ProviderInstanceId),
  scan: Schema.NullOr(AgentSessionScanResult),
  /** When the scan answered (epoch ms): recent projects are counted back from it. */
  scannedAt: Schema.Number,
  scanError: Schema.NullOr(Schema.String),
  /** Which found projects to import, by path. */
  picked: Schema.Record(Schema.String, Schema.Boolean),
  reviewingProjects: Schema.Boolean,
  /**
   * A `#agents:` visit with an earlier entry of this app to return to, which Back and Escape go
   * back to. A browser sign-in that returns here has none: the entry before it is the sign-in site.
   */
  backInHistory: Schema.Boolean,
  /** Settings opened the page to import projects, which then show without a ready agent. */
  importOnly: Schema.Boolean,
  /** Agent history is read only after the user asks, with "Find my projects". */
  scanRequested: Schema.Boolean,
  /** Finding projects also allows usage stats from the agents it reads. */
  includeUsage: Schema.Boolean,
  /** From Start until the landing: leaving earlier would drop the import or the landing. */
  finishing: Schema.Boolean,
  /** The stored project choices, once read; null when there are none. */
  selection: Schema.NullOr(WelcomeImportSelection),
  /** apps/web's import refs, so a second Start resumes instead of adding the projects again. */
  importProgress: WelcomeImportProgress,
  /** The last import's selection, threads it could not bring, and its warning, for the landing. */
  lastImport: Schema.NullOr(
    Schema.Struct({
      selection: Schema.Array(Schema.String),
      importedProjects: Schema.Number,
      skippedThreads: Schema.Number,
    }),
  ),
  /**
   * apps/web's DesktopSignInStep before plain first-run setup: unknown until the hash is read, then
   * shown, or passed for a shortcut into one part of setup.
   */
  signInStep: Schema.Literals(["unknown", "show", "passed"]),
  /** Why usage data is off, for the notice: the policy's organization, or this computer's lock. */
  telemetryOff: TelemetryOff,
});
export type WelcomeModel = typeof WelcomeModel.Type;

export const WelcomeMessage = UiSchema.TaggedEnum({
  ReceivedTelemetryOff: { telemetryOff: TelemetryOff },
  /** The page's `#hash`: Settings and setup links resume it at a section of one computer. */
  ReadResumeHash: { hash: Schema.String, canGoBack: Schema.Boolean },
  PassedSignInStep: {},
  SucceededLoadWelcome: { environment: WelcomeAgentsEnvironment },
  FailedLoadWelcome: { message: Schema.String },
  SucceededScanProjects: { scan: AgentSessionScanResult, scannedAt: Schema.Number },
  FailedScanProjects: { message: Schema.String },
  FailedAction: { message: Schema.String },
  PressedOpenSettings: {
    environmentId: Schema.NullOr(EnvironmentId),
    instanceId: Schema.optional(ProviderInstanceId),
  },
  PressedRecheck: {},
  PressedRetryScan: {},
  PressedFindProjects: {},
  ToggledIncludeUsage: { checked: Schema.Boolean },
  FailedAllowUsageAccess: {},
  ToggledProject: { path: Schema.String, checked: Schema.Boolean },
  PressedSelectAllProjects: {},
  ToggledAllProjects: { checked: Schema.Boolean },
  ToggledReviewProjects: {},
  PressedSelectNoProjects: {},
  /** The computer's stored project choices, from a visit cut short. */
  ReadImportSelection: { selection: Schema.NullOr(WelcomeImportSelection) },
  PressedStart: {},
  /** Back or Escape: to Settings after a project review, or to the entry a `#agents:` visit left. */
  PressedBackToSettings: {},
  /** The import ran: what it brought, kept for a second Start, and what it could not. */
  FinishedImport: {
    progress: WelcomeImportProgress,
    selection: Schema.Array(Schema.String),
    importedProjects: Schema.Number,
    skippedThreads: Schema.Number,
  },
  CompletedOnboarding: { project: Schema.NullOr(ScopedProjectRef) },
  FailedCompleteSetup: {},
  /** A navigation tried to leave while setup was finishing; the page holds. */
  TriedLeavingWhileFinishing: {},
});
export type WelcomeMessage = typeof WelcomeMessage.Type;

export const WelcomeEvents = UiSchema.TaggedEnum({
  /** Setup is done; the app lands in the imported project, or else its home. */
  Finished: { project: Schema.NullOr(ScopedProjectRef) },
  /** apps/web's `/settings/providers?environmentId&instanceId`, or the page when no agent is named. */
  RequestedOpenProviderSettings: {
    environmentId: Schema.NullOr(EnvironmentId),
    instanceId: Schema.optional(ProviderInstanceId),
  },
});
export type WelcomeEvents = typeof WelcomeEvents.Type;

const loadWelcome = (api: typeof OnboardingApi.OnboardingApi.Service) =>
  api.welcome.pipe(
    Effect.match({
      onSuccess: (environment) =>
        WelcomeMessage.SucceededLoadWelcome({ environment: agentsEnvironment(environment) }),
      onFailure: (error) =>
        WelcomeMessage.FailedLoadWelcome({ message: OnboardingApi.onboardingErrorText(error) }),
    }),
  );

const agentsEnvironment = (
  environment: OnboardingApi.WelcomeEnvironment,
): WelcomeAgentsEnvironment => ({
  ...environment,
  providers: [...environment.providers],
  binaryPaths: { ...environment.binaryPaths },
  codexModes: { ...environment.codexModes },
  codexCliReady: [...environment.codexCliReady],
});

/**
 * The Router's held blocks warn before unload, but apps/web's finishing hold does not: Electron
 * cancels a quit silently when unload is blocked, and a later visit resumes the import. While it
 * holds, a capture listener on the window runs first and keeps the warning from being raised.
 */
const noUnloadWarning = Stream.callback<never>(() =>
  Effect.asVoid(
    Effect.acquireRelease(
      Effect.sync(() => {
        const quiet = (event: Event) => event.stopImmediatePropagation();
        if (typeof window !== "undefined") {
          window.addEventListener("beforeunload", quiet, { capture: true });
        }
        return quiet;
      }),
      (quiet) =>
        Effect.sync(() => {
          if (typeof window !== "undefined") {
            window.removeEventListener("beforeunload", quiet, { capture: true });
          }
        }),
    ),
  ),
);

/** apps/web's setImportSelection: the new picks, stored for this computer. */
const picksSaved = (
  model: Pick<WelcomeModel, "environmentId" | "scan">,
  props: { readonly primaryEnvironmentId: EnvironmentId | null },
  picked: Readonly<Record<string, boolean>>,
  optedOut: boolean,
) => {
  const environment = selectionEnvironment(model, props);
  return environment === null
    ? []
    : [
        selectionStore(environment).save(
          selectionOf(model.scan?.candidates ?? [], picked, environment, optedOut),
        ),
      ];
};

/** The computer whose stored choices this page reads and writes. */
const selectionEnvironment = (
  model: Pick<WelcomeModel, "environmentId">,
  props: { readonly primaryEnvironmentId: EnvironmentId | null },
) => model.environmentId ?? props.primaryEnvironmentId;

const selectionStore = (environmentId: EnvironmentId) =>
  storedJson(welcomeImportSelectionKey(environmentId), WelcomeImportSelection);

/** apps/web's choices, stored until setup finishes, so a restart during setup keeps them. */
class ReadImportSelection extends Command.Service<ReadImportSelection>()(
  "onboarding/ReadImportSelection",
  { args: { environmentId: EnvironmentId }, success: WelcomeMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ environmentId }) =>
      Effect.map(selectionStore(environmentId).get, (stored) =>
        WelcomeMessage.ReadImportSelection({ selection: Option.getOrNull(stored) }),
      ),
    ),
  );
}

/** apps/web's runImport warning, in its words. */
const importWarningText = (m: Messages, warning: WelcomeImportWarning) => {
  switch (warning.kind) {
    case "imported-and-skipped":
      return `${m(
        msg`${plural({ count: warning.imported }, { one: gtPart`Imported ${{ count: warning.imported }} thread.`, other: gtPart`Imported ${{ count: warning.imported }} threads.` })}`,
      )} ${m(
        msg`${plural({ count: warning.skipped }, { one: gtPart`${{ count: warning.skipped }} thread could not be imported.`, other: gtPart`${{ count: warning.skipped }} threads could not be imported.` })}`,
      )}`;
    case "skipped":
      return m(
        msg`${plural({ count: warning.skipped }, { one: gtPart`${{ count: warning.skipped }} thread could not be imported.`, other: gtPart`${{ count: warning.skipped }} threads could not be imported.` })}`,
      );
    case "some-history-missing":
      return m(
        msg`${plural({ count: warning.imported }, { one: gtPart`Imported ${{ count: warning.imported }} thread. Some thread history could not be imported.`, other: gtPart`Imported ${{ count: warning.imported }} threads. Some thread history could not be imported.` })}`,
      );
    case "nothing-imported":
      return m(msg("Could not import thread history."));
  }
};

/** The project-import section, which `#projects:<environment>` scrolls to. */
const ProjectsSection = Html.ref("WelcomeProjectsSection", "section");

class ReadResumeHash extends Command.Service<ReadResumeHash>()("onboarding/ReadResumeHash", {
  args: {},
  success: WelcomeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) => () =>
        Effect.sync(() =>
          WelcomeMessage.ReadResumeHash({
            hash: router.location().hash.replace(/^#/, ""),
            canGoBack: router.location().index > 0,
          }),
        ),
    ),
  );
}

/** The computer a command acts on; null is the app root's, the primary. */
const Environment = Schema.NullOr(EnvironmentId);

class LoadWelcome extends Command.Service<LoadWelcome>()("onboarding/LoadWelcome", {
  args: { environmentId: Environment, refresh: Schema.Boolean },
  success: WelcomeMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId, refresh }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            (refresh ? api.refreshProviders.pipe(Effect.ignore) : Effect.void).pipe(
              Effect.andThen(loadWelcome(api)),
            ),
          ),
    ),
  );
}

class ScanProjects extends Command.Service<ScanProjects>()("onboarding/ScanProjects", {
  args: { environmentId: Environment },
  success: WelcomeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            Effect.all([api.scanProjects, Clock.currentTimeMillis]).pipe(
              Effect.match({
                onSuccess: ([scan, scannedAt]) =>
                  WelcomeMessage.SucceededScanProjects({ scan, scannedAt }),
                onFailure: (error) =>
                  WelcomeMessage.FailedScanProjects({
                    message: OnboardingApi.onboardingErrorText(error),
                  }),
              }),
            ),
          ),
    ),
  );
}

class AllowUsageAccess extends Command.Service<AllowUsageAccess>()("onboarding/AllowUsageAccess", {
  args: { environmentId: Environment },
  success: Schema.Union([WelcomeMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.forEnvironment,
      (apiIn) =>
        ({ environmentId }) =>
          Effect.flatMap(apiIn(environmentId), (api) =>
            api.allowUsageAccess.pipe(
              Effect.match({
                onSuccess: () => Component.noop,
                onFailure: () => WelcomeMessage.FailedAllowUsageAccess(),
              }),
            ),
          ),
    ),
  );
}

/**
 * apps/web's runImport: adds each picked project (with ids kept from an earlier Start, so a retry
 * sends the same command) and imports its threads. A project that fails is left for the next
 * Start; the rest go on. Projects an earlier Start finished are skipped.
 */
export class RunImport extends Command.Service<RunImport>()("onboarding/RunImport", {
  args: {
    environmentId: Environment,
    /** Whose project list an earlier, cut-short Start's project is found in. */
    listedIn: Schema.NullOr(EnvironmentId),
    projects: Schema.Array(ImportProject),
    progress: WelcomeImportProgress,
  },
  success: WelcomeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const apiIn = yield* OnboardingApi.forEnvironment;
      return ({ environmentId, listedIn, projects, progress: start }) =>
        Effect.gen(function* () {
          const api = yield* apiIn(environmentId);
          const attempts = { ...start.attempts };
          const imported = { ...start.imported };
          const withHistory = { ...start.withHistory };
          const threads = { ...start.threads };
          let importedProjects = projects.filter(
            (project) => imported[project.path] !== undefined,
          ).length;
          let skippedThreads = 0;
          for (const project of projects) {
            if (imported[project.path] !== undefined) continue;
            let projectId =
              project.projectId ??
              (listedIn === null
                ? null
                : Option.getOrNull(yield* api.projectAt(listedIn, project.path)));
            if (projectId === null) {
              const fresh = ProjectId.make(SecureRandom.uuidV4Unsafe());
              const ids = attempts[project.path] ?? {
                projectId: fresh,
                commandId: CommandId.make(`onboarding:project:create:${fresh}`),
              };
              attempts[project.path] = ids;
              projectId = ids.projectId;
              const created = yield* Effect.exit(
                api.createProject({
                  projectId,
                  commandId: ids.commandId,
                  title: project.title,
                  workspaceRoot: project.path,
                }),
              );
              if (created._tag === "Failure") {
                delete attempts[project.path];
                continue;
              }
            }
            const result = yield* Effect.exit(
              api.importThreads({ projectId, workspaceRoot: project.path }),
            );
            if (result._tag === "Failure") {
              delete attempts[project.path];
              continue;
            }
            threads[project.path] = (threads[project.path] ?? 0) + result.value.importedCount;
            skippedThreads += result.value.skippedCount;
            if (result.value.importedCount > 0) withHistory[project.path] = projectId;
            if (result.value.skippedCount === 0) {
              importedProjects += 1;
              imported[project.path] = projectId;
            }
          }
          return WelcomeMessage.FinishedImport({
            progress: { attempts, imported, withHistory, threads },
            selection: projects.map((project) => project.path),
            importedProjects,
            skippedThreads,
          });
        });
    }),
  );
}

// apps/web's waitForProject: a project that never reaches the client finishes setup without
// landing in it.
const PROJECT_ARRIVAL_TIMEOUT = "10 seconds";

/**
 * apps/web's finishAfterImport and finish: waits for the landing project to reach this client,
 * then marks setup done.
 */
export class CompleteSetup extends Command.Service<CompleteSetup>()("onboarding/CompleteSetup", {
  args: {
    /** Where the landing project lives; null without a known computer, which cannot land. */
    environmentId: Schema.NullOr(EnvironmentId),
    onboardingEnvironmentId: Environment,
    landing: Schema.NullOr(ProjectId),
  },
  success: WelcomeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const apiIn = yield* OnboardingApi.forEnvironment;
      return ({ environmentId, onboardingEnvironmentId, landing }) =>
        Effect.gen(function* () {
          const api = yield* apiIn(onboardingEnvironmentId);
          const arrived =
            landing === null || environmentId === null
              ? null
              : (yield* api.awaitProject(environmentId, landing, PROJECT_ARRIVAL_TIMEOUT))
                ? landing
                : null;
          return yield* api.completeOnboarding.pipe(
            Effect.as(
              WelcomeMessage.CompletedOnboarding({
                project:
                  arrived === null || environmentId === null
                    ? null
                    : { environmentId, projectId: arrived },
              }),
            ),
            Effect.orElseSucceed(() => WelcomeMessage.FailedCompleteSetup()),
          );
        });
    }),
  );
}

const Section = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  title: string,
  body: C,
  anchor?: string,
) =>
  (anchor === undefined ? h.section : h.section.ref(ProjectsSection).attr("id", anchor))
    .attr("aria-label", title)
    .class("grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]")
    .children(
      h.h2.class("text-sm leading-10 text-muted-foreground").children(title),
      h.div.class("min-w-0").children(body),
    );

export const WelcomeViewProps = Schema.Struct({
  /** The user's keymap, which the setup terminal's shortcuts follow. */
  keybindings: ResolvedKeybindingsConfig,
  /** The computer this page sets up unless a resume link names another known one. */
  primaryEnvironmentId: Schema.NullOr(EnvironmentId),
  /** Every computer this client knows, which a resume link may name. */
  environmentIds: Schema.Array(EnvironmentId),
  /** An agent to start setting up on arrival, as a chat banner's Set up asks. */
  setupInstanceId: Schema.NullOr(ProviderInstanceId),
});

/** apps/web's TelemetryNotice at the foot of the page. */
const TelemetryNotice = <Msg>(
  h: Html.H<Msg>,
  telemetryOff: typeof TelemetryOff.Type,
  m: Messages,
) => {
  const policyOff = managedTelemetryOffMessage(
    telemetryOff.organization === null
      ? undefined
      : { organization: telemetryOff.organization, limits: { telemetry: false } },
    m,
  );
  const lockedOff =
    telemetryOff.lock === null
      ? undefined
      : `${m(msg("Telemetry is off on this computer."))} ${hostNote(telemetryOff.lock, m)}.`;
  const off = policyOff ?? lockedOff;
  const link = h.a
    .class("underline decoration-current/40 underline-offset-2 hover:text-muted-foreground")
    .attr("href", PRIVACY_POLICY_URL)
    .attr("target", "_blank")
    .attr("rel", "noreferrer noopener")
    .children(m(msg("privacy policy")));
  return h.p
    .class("mt-auto pt-12 text-[0.6875rem] leading-relaxed text-muted-foreground/70")
    .children(
      off === undefined
        ? interleave(
            m(
              msg`T3 Code collects pseudonymous product usage data to improve the app. To change the level or turn it off, open Settings. For details, see the ${{ link: part("link") }}.`,
            ),
            { link },
          )
        : [off, " ", ...interleave(m(msg`See the ${{ link: part("link") }}.`), { link })],
    );
};

export const WelcomeView = Html.component({
  name: "WelcomeView",
  props: WelcomeViewProps,
  model: WelcomeModel,
  message: WelcomeMessage,
  events: WelcomeEvents,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        environmentId: null,
        label: null,
        os: "darwin",
        cwd: "",
        providers: null,
        binaryPaths: {},
        codexModes: {},
        loadError: null,
        actionError: null,
        agents: null,
        setupInstanceId: null,
        scan: null,
        scannedAt: 0,
        scanError: null,
        picked: {},
        reviewingProjects: false,
        backInHistory: false,
        importOnly: false,
        scanRequested: false,
        includeUsage: true,
        finishing: false,
        importProgress: EMPTY_IMPORT_PROGRESS,
        lastImport: null,
        selection: null,
        signInStep: "unknown",
        telemetryOff: { organization: null, lock: null },
      }).run(ReadResumeHash.make({})),
    update: {
      ReceivedTelemetryOff: ($, { telemetryOff }) => $.evolve({ telemetryOff }),
      // apps/web's welcome route: `#agents:<env>` and `#projects:<env>` set up that computer once
      // the client knows it; a project review for an unknown one never falls back to another.
      ReadResumeHash: ($, { hash, canGoBack }) => {
        const reviewProjects = hash.startsWith("projects:");
        const named =
          reviewProjects || hash.startsWith("agents:") ? hash.slice(hash.indexOf(":") + 1) : null;
        const known = $.props.environmentIds.find((id) => id === named) ?? null;
        if (known === null && reviewProjects) {
          return $.emit(WelcomeEvents.Finished({ project: null }));
        }
        const environmentId = known ?? $.props.primaryEnvironmentId;
        // A Set up asked for one computer never starts on another.
        const setupInstanceId =
          hash.startsWith("agents:") && known === null ? null : $.props.setupInstanceId;
        // Plain first-run setup only: a shortcut into one part of setup goes straight there.
        const signInStep =
          reviewProjects || hash.startsWith("agents:") || setupInstanceId !== null
            ? ("passed" as const)
            : ("show" as const);
        const backInHistory = hash.startsWith("agents:") && canGoBack;
        const step = $.evolve({ environmentId, setupInstanceId, signInStep, backInHistory }).run(
          LoadWelcome.make({ environmentId, refresh: true }),
          ...(environmentId === null ? [] : [ReadImportSelection.make({ environmentId })]),
        );
        if (!reviewProjects) return step;
        const reviewing = step
          .evolve({ scanRequested: true, reviewingProjects: true, importOnly: true })
          .run(ScanProjects.make({ environmentId }))
          .run(
            HtmlCommand.scrollIntoView(ProjectsSection, () => Component.noop, { block: "start" }),
          );
        return $.model.includeUsage
          ? reviewing.run(AllowUsageAccess.make({ environmentId }))
          : reviewing;
      },
      PassedSignInStep: ($) => $.evolve({ signInStep: "passed" }),
      SucceededLoadWelcome: ($, { environment }) =>
        $.evolve({
          label: environment.label,
          os: environment.os,
          cwd: environment.cwd,
          providers: environment.providers,
          binaryPaths: environment.binaryPaths,
          codexModes: environment.codexModes,
          agents: environment,
          loadError: null,
        }),
      FailedLoadWelcome: ($, { message }) => $.evolve({ loadError: message }),
      // apps/web reads agent history at once when a stored choice says a visit was cut short.
      ReadImportSelection: ($, { selection }) =>
        selection === null
          ? $.model
          : $.model.scanRequested
            ? $.evolve({ selection })
            : $.evolve({ selection, scanRequested: true }).run(
                ScanProjects.make({ environmentId: $.model.environmentId }),
              ),
      SucceededScanProjects: ($, { scan, scannedAt }) =>
        $.evolve({
          scan,
          scannedAt,
          scanError: null,
          picked: pickedFrom(
            scan.candidates,
            pickedPaths(
              scan.candidates,
              $.model.selection,
              selectionEnvironment($.model, $.props) ?? "",
              scannedAt,
            ),
          ),
        }),
      FailedScanProjects: ($, { message }) => $.evolve({ scanError: message }),
      FailedAction: ($, { message }) => $.evolve({ actionError: message, finishing: false }),
      PressedOpenSettings: ($, { environmentId, instanceId }) =>
        $.emit(WelcomeEvents.RequestedOpenProviderSettings({ environmentId, instanceId })),
      PressedRecheck: ($) =>
        $.run(LoadWelcome.make({ environmentId: $.model.environmentId, refresh: true })),
      PressedRetryScan: ($) =>
        $.evolve({ scanError: null }).run(
          ScanProjects.make({ environmentId: $.model.environmentId }),
        ),
      PressedFindProjects: ($) => {
        const step = $.evolve({ scanRequested: true }).run(
          ScanProjects.make({ environmentId: $.model.environmentId }),
        );
        return $.model.includeUsage
          ? step.run(AllowUsageAccess.make({ environmentId: $.model.environmentId }))
          : step;
      },
      ToggledIncludeUsage: ($, { checked }) => $.evolve({ includeUsage: checked }),
      // Discovery goes ahead either way; Usage asks again for any agent that did not save.
      FailedAllowUsageAccess: ($) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "welcome-usage-access",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not save usage access")),
          }),
        ),
      ToggledProject: ($, { path, checked }) => {
        const picked = { ...$.model.picked, [path]: checked };
        return $.evolve({ picked }).run(...picksSaved($.model, $.props, picked, false));
      },
      ToggledAllProjects: ($, { checked }) => {
        const picked = pickedFrom(
          $.model.scan?.candidates ?? [],
          checked
            ? defaultProjectPaths($.model.scan?.candidates ?? [], $.model.scannedAt, {
                fallback: true,
              })
            : [],
        );
        return $.evolve({ picked }).run(...picksSaved($.model, $.props, picked, !checked));
      },
      ToggledReviewProjects: ($) => $.evolve({ reviewingProjects: (open) => !open }),
      PressedSelectAllProjects: ($) => {
        const picked = Object.fromEntries(
          ($.model.scan?.candidates ?? []).map((candidate) => [candidate.path, true]),
        );
        return $.evolve({ picked }).run(...picksSaved($.model, $.props, picked, false));
      },
      PressedSelectNoProjects: ($) => {
        const picked = Object.fromEntries(
          ($.model.scan?.candidates ?? []).map((candidate) => [candidate.path, false]),
        );
        return $.evolve({ picked }).run(...picksSaved($.model, $.props, picked, false));
      },
      PressedBackToSettings: ($) =>
        $.model.finishing
          ? $.model
          : $.model.reviewingProjects
            ? $.run(
                Router.replace(
                  AppRoute,
                  AppRoute.SettingsSection({ params: { section: "projects" } }),
                ).pipe(Command.asNoop),
              )
            : $.model.backInHistory
              ? $.run(Router.Back.make({}).pipe(Command.asNoop))
              : $.model,
      PressedStart: ($) => {
        // While the projects are hidden, starting skips them.
        const projectsOpen =
          groupWelcomeAgents($.model.providers).readyCount > 0 || $.model.importOnly;
        const projects = (projectsOpen ? ($.model.scan?.candidates ?? []) : [])
          .filter((candidate) => $.model.picked[candidate.path] === true)
          .map((candidate) => ({
            path: candidate.path,
            title: candidate.title,
            projectId: candidate.projectId ?? null,
          }));
        if ($.model.finishing) return $.model;
        return $.evolve({ actionError: null, finishing: true }).run(
          RunImport.make({
            environmentId: $.model.environmentId,
            listedIn: $.model.environmentId ?? $.props.primaryEnvironmentId,
            projects,
            progress: $.model.importProgress,
          }),
        );
      },
      FinishedImport: ($, { progress, selection, importedProjects, skippedThreads }) => {
        const environmentId = $.model.environmentId ?? $.props.primaryEnvironmentId;
        const landing = landingProject(selection, progress);
        return $.evolve({
          importProgress: progress,
          lastImport: { selection, importedProjects, skippedThreads },
        }).run(
          CompleteSetup.make({
            environmentId,
            onboardingEnvironmentId: $.model.environmentId,
            landing,
          }),
        );
      },
      // The hold ends before the landing, so the landing's own navigation goes through.
      CompletedOnboarding: ($, { project }) => {
        const m = messagesFor($.reads.i18n.locale);
        const last = $.model.lastImport;
        const importedThreads =
          last === null ? 0 : importedThreadTotal(last.selection, $.model.importProgress);
        const warning =
          last === null
            ? null
            : importWarning({
                selected: last.selection.length,
                importedProjects: last.importedProjects,
                importedThreads,
                skippedThreads: last.skippedThreads,
              });
        const environment = selectionEnvironment($.model, $.props);
        // apps/web keeps the choices when the project list never loaded, as after a quit.
        const forget =
          environment === null || $.model.scan === null
            ? []
            : [selectionStore(environment).clear()];
        const step = $.evolve({
          finishing: false,
          importProgress: EMPTY_IMPORT_PROGRESS,
          lastImport: null,
          selection: forget.length > 0 ? null : $.model.selection,
        })
          .emit(WelcomeEvents.Finished({ project }))
          .run(...forget);
        if (warning !== null) {
          return step.send(
            Toast.Owner,
            Toast.add({
              id: "welcome-import-warning",
              variant: "warning",
              title: m(msg("Some history was not imported")),
              description: importWarningText(m, warning),
              timeout: 0,
            }),
          );
        }
        return importedThreads > 0
          ? step.send(
              Toast.Owner,
              Toast.add({
                id: "welcome-import-success",
                variant: "success",
                title: m(
                  msg`${plural({ count: importedThreads }, { one: gtPart`Imported ${{ count: importedThreads }} thread`, other: gtPart`Imported ${{ count: importedThreads }} threads` })}`,
                ),
              }),
            )
          : step;
      },
      // apps/web's finish failure: the import's progress stays, so Start again resumes it.
      FailedCompleteSetup: ($) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ finishing: false }).send(
          Toast.Owner,
          Toast.add({
            id: "welcome-complete-error",
            variant: "error",
            title: m(msg("Could not finish setup")),
            description: m(msg("Your settings could not be saved. Try again.")),
          }),
        );
      },
      TriedLeavingWhileFinishing: ($) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "welcome-finishing",
            variant: "info",
            title: messagesFor($.reads.i18n.locale)(msg("Finishing setup")),
            description: messagesFor($.reads.i18n.locale)(msg("One moment.")),
          }),
        ).run(DeclineNavigation.make({})),
    },
    subscriptions: ({ model }) => [
      // apps/web's TelemetryNotice: the computer's policy, else a lock holding it at Off.
      Subscription.make("welcome-telemetry-off", model.environmentId, (environmentId) =>
        Stream.unwrap(
          Effect.map(TelemetryFleet.TelemetryFleet, (fleet) =>
            Stream.zipLatest(
              fleet.state.pipe(
                Stream.map(({ lock }) =>
                  lock?.status.effectiveTier === "off"
                    ? { state: lock.state, status: lock.status }
                    : null,
                ),
              ),
              environmentId === null
                ? Stream.make(null)
                : Stream.unwrap(
                    Effect.map(ServerConfig.ServerConfig, (service) =>
                      service.config.pipe(Stream.map((config) => config.managedPolicy ?? null)),
                    ),
                  ).pipe(
                    EnvironmentServices.streamInEnvironment(environmentId),
                    Stream.catchCause(() => Stream.make(null)),
                  ),
            ).pipe(
              Stream.map(([lock, policy]) =>
                WelcomeMessage.ReceivedTelemetryOff({
                  telemetryOff: {
                    organization: policy?.limits?.telemetry === false ? policy.organization : null,
                    lock,
                  },
                }),
              ),
            ),
          ),
        ),
      ),
      // On the document, after popups and the sign-in terminal, which take Escape first.
      (model.reviewingProjects || model.backInHistory) &&
        HtmlSubscription.onDocument("keydown", (press) =>
          // apps/web: an Escape held on from closing a dialog, or a modified one, stays here.
          press.key === "Escape" &&
          !press.defaultPrevented &&
          !press.composing &&
          !press.repeat &&
          !(press.alt || press.ctrl || press.meta || press.shift)
            ? WelcomeMessage.PressedBackToSettings()
            : undefined,
        ),
      // apps/web's useBlocker while setup finishes. No unload warning: Electron cancels a quit
      // silently when unload is blocked, and a later visit resumes the import.
      model.finishing &&
        Router.blocked("welcome-finishing", () => WelcomeMessage.TriedLeavingWhileFinishing()),
      model.finishing && Subscription.make("welcome-finishing-unload", "", () => noUnloadWarning),
      // The agents change while they install and sign in; the first load names the computer.
      model.label !== null &&
        Subscription.make("welcome-updates", model.environmentId, (environmentId) =>
          Stream.unwrap(
            Effect.map(
              Effect.flatMap(OnboardingApi.forEnvironment, (apiIn) => apiIn(environmentId)),
              (api) =>
                api.welcomeUpdates.pipe(
                  Stream.map((environment) =>
                    WelcomeMessage.SucceededLoadWelcome({
                      environment: agentsEnvironment(environment),
                    }),
                  ),
                  Stream.catch(() => Stream.empty),
                ),
            ),
          ),
        ),
    ],
    view: (h, model) => {
      if (model.signInStep !== "passed") {
        return DesktopSignInStep(h, {
          key: "desktop-sign-in",
          props: { enabled: model.signInStep === "show" },
          onEmit: () => WelcomeMessage.PassedSignInStep(),
        });
      }
      const m = messagesFor(h.reads.i18n.locale);
      const shownEnvironmentId = model.environmentId ?? h.props.primaryEnvironmentId;
      const projectsAnchor =
        shownEnvironmentId === null ? undefined : `projects:${shownEnvironmentId}`;
      const label = model.label ?? m(msg("this computer"));
      const usageLabel = m(
        msg(
          "Also show my usage stats from these agents, which can read their sign-in to check limits",
        ),
      );
      const groups = groupWelcomeAgents(model.providers);
      const agentReady = groups.readyCount > 0;
      // Projects and the phone wait for an agent, unless Settings opened the page to import.
      const projectsOpen = agentReady || model.importOnly;
      const starting = model.finishing;

      const candidates = model.scan?.candidates ?? [];
      const picked = candidates.filter((candidate) => model.picked[candidate.path] === true);
      const newCount = picked.filter((candidate) => candidate.projectId === undefined).length;
      // The scan reads only agents that are turned on, so name only those.
      const sourceNames = AgentSessionSource.literals
        .filter((source) =>
          model.providers?.some((provider) => provider.enabled && provider.driver === source),
        )
        .map((source) => IMPORT_SOURCE_NAMES[source]);
      const importSources = new Intl.ListFormat(h.reads.i18n.locale ?? "en", {
        type: "conjunction",
      }).format(sourceNames);
      const findProjects = h.div.children(
        h.div.class("flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 py-1").children(
          h.span
            .class("flex size-5 shrink-0 items-center justify-center text-muted-foreground")
            .children(LucideIcon(h, FolderSearch, { size: 16 })),
          h.span
            .class("min-w-0 flex-1")
            .children(
              h.span
                .class("block text-sm font-medium text-foreground")
                .children(m(msg("Bring in your projects"))),
              h.span
                .class("block text-xs text-muted-foreground")
                .children(
                  m(
                    msg`T3 Code can read your ${{ sources: importSources }} session history to find the folders you worked in, and their git remotes.`,
                  ),
                ),
            ),
          Button(h, {
            variant: "outline",
            size: "compact",
            disabled: starting,
            onPress: WelcomeMessage.PressedFindProjects(),
          }).children(m(msg("Find my projects"))),
        ),
        h.label.class("flex items-center gap-3 py-1 ps-8 text-xs").children(
          h.span.class("flex size-5 shrink-0 items-center justify-center").children(
            Checkbox(h, {
              key: "welcome-usage-access",
              checked: model.includeUsage,
              label: usageLabel,
              disabled: starting,
              onCheckedChange: (checked) => WelcomeMessage.ToggledIncludeUsage({ checked }),
            }),
          ),
          h.span.class("text-muted-foreground").children(usageLabel),
        ),
      );

      return (
        h.main
          .attr("aria-label", m(msg("Welcome")))
          // apps/web's SidebarInset is a full-height page, so the telemetry notice sits at the bottom.
          .class("flex h-dvh min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground")
          .children(
            h.div.class("scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto").children(
              h.div
                .class("mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20")
                .children(
                  WelcomeAgents(h, {
                    key: `agents:${shownEnvironmentId ?? "primary"}`,
                    props: {
                      environmentId: model.environmentId,
                      environment: model.agents,
                      computerLabel:
                        shownEnvironmentId !== null &&
                        shownEnvironmentId !== h.props.primaryEnvironmentId
                          ? label
                          : null,
                      keybindings: h.props.keybindings,
                      setupInstanceId: model.setupInstanceId,
                    },
                    onEmit: (event) =>
                      event._tag === "RequestedRecheck"
                        ? WelcomeMessage.PressedRecheck()
                        : WelcomeMessage.PressedOpenSettings({
                            environmentId: model.environmentId ?? h.props.primaryEnvironmentId,
                            instanceId: event.instanceId,
                          }),
                  }),
                  model.loadError === null
                    ? null
                    : Alert(h, { variant: "error", size: "sm" })
                        .class("mt-4")
                        .children(m(model.loadError)),
                  model.actionError === null
                    ? null
                    : Alert(h, { variant: "error", size: "sm" })
                        .class("mt-4")
                        .children(m(model.actionError)),
                  h.div.children(
                    !projectsOpen
                      ? null
                      : !model.scanRequested
                        ? sourceNames.length === 0
                          ? null
                          : Section(h, m(msg("Projects")), [findProjects], projectsAnchor)
                        : Section(
                            h,
                            m(msg("Projects")),
                            [
                              model.scanError
                                ? h.div
                                    .class("flex items-center gap-3 text-sm text-muted-foreground")
                                    .children(
                                      h.span.class("min-w-0 flex-1").children(m(model.scanError)),
                                      Button(h, {
                                        variant: "outline",
                                        size: "compact",
                                        onPress: WelcomeMessage.PressedRetryScan(),
                                      }).children(m(msg("Retry"))),
                                    )
                                : model.scan === null
                                  ? h.p
                                      .class("text-sm leading-10 text-muted-foreground")
                                      .children(
                                        m(
                                          msg`Looking for projects in your ${{ sources: importSources }} history…`,
                                        ),
                                      )
                                  : candidates.length === 0
                                    ? h.p
                                        .class("text-sm text-muted-foreground")
                                        .children(
                                          m(
                                            msg(
                                              "No projects found yet. Add one from the sidebar once you start.",
                                            ),
                                          ),
                                        )
                                    : h.div.children(
                                        h.div
                                          .class("flex min-h-10 items-center gap-3 py-1")
                                          .children(
                                            h.div
                                              .class("flex min-w-0 flex-1 items-center gap-3")
                                              .children(
                                                h.span
                                                  .class(
                                                    "flex size-5 shrink-0 items-center justify-center",
                                                  )
                                                  .children(
                                                    Checkbox(h, {
                                                      key: "projects:all",
                                                      checked: picked.length > 0,
                                                      label: m(
                                                        msg("Import projects and their threads"),
                                                      ),
                                                      disabled: starting,
                                                      onCheckedChange: (checked) =>
                                                        WelcomeMessage.ToggledAllProjects({
                                                          checked,
                                                        }),
                                                    }),
                                                  ),
                                                h.span
                                                  .class("min-w-0 flex-1")
                                                  .children(
                                                    h.span
                                                      .class(
                                                        "block text-sm font-medium text-foreground",
                                                      )
                                                      .children(
                                                        picked.length > 0
                                                          ? m(
                                                              msg`${plural({ count: picked.length }, { one: gtPart`Import ${{ count: picked.length }} project and its threads`, other: gtPart`Import ${{ count: picked.length }} projects and their threads` })}`,
                                                            )
                                                          : m(
                                                              msg(
                                                                "Import projects and their threads",
                                                              ),
                                                            ),
                                                      ),
                                                    h.span
                                                      .class("block text-xs text-muted-foreground")
                                                      .children(
                                                        m(
                                                          msg`From your ${{ sources: importSources }} history`,
                                                        ),
                                                      ),
                                                  ),
                                              ),
                                            Button(h, {
                                              variant: "ghost-muted",
                                              size: "xs",
                                              onPress: WelcomeMessage.ToggledReviewProjects(),
                                            })
                                              .attr(
                                                "aria-expanded",
                                                model.reviewingProjects ? "true" : "false",
                                              )
                                              .children(
                                                model.reviewingProjects
                                                  ? m(msg("Hide"))
                                                  : m(
                                                      msg`${plural({ count: candidates.length }, { one: gtPart`Review all ${{ count: candidates.length }}`, other: gtPart`Review all ${{ count: candidates.length }}` })}`,
                                                    ),
                                                h.span
                                                  .class(
                                                    model.reviewingProjects ? "rotate-180" : "",
                                                  )
                                                  .children(Icons.chevronDown(h, 14)),
                                              ),
                                          ),
                                        model.reviewingProjects
                                          ? h.div.class("-mx-1.5 mt-1 min-w-0").children(
                                              h.div
                                                .class(
                                                  "flex items-center justify-between gap-3 px-2 text-xs text-muted-foreground",
                                                )
                                                .children(
                                                  h.span
                                                    .attr("role", "status")
                                                    .children(
                                                      m(
                                                        msg`${plural({ selected: picked.length }, { one: gtPart`${{ selected: picked.length }} of ${{ total: candidates.length }} selected`, other: gtPart`${{ selected: picked.length }} of ${{ total: candidates.length }} selected` })}`,
                                                      ),
                                                    ),
                                                  h.div.class("flex items-center gap-1").children(
                                                    Button(h, {
                                                      variant: "ghost",
                                                      size: "xs",
                                                      disabled: picked.length === candidates.length,
                                                      onPress:
                                                        WelcomeMessage.PressedSelectAllProjects(),
                                                    }).children(m(msg("Select all"))),
                                                    Button(h, {
                                                      variant: "ghost",
                                                      size: "xs",
                                                      disabled: picked.length === 0,
                                                      onPress:
                                                        WelcomeMessage.PressedSelectNoProjects(),
                                                    }).children(m(msg("Select none"))),
                                                  ),
                                                ),
                                              h.ul
                                                .class(
                                                  "mt-1 max-h-80 space-y-0.5 overflow-y-auto pr-3",
                                                )
                                                .children(
                                                  candidates.map((candidate) =>
                                                    h.li
                                                      .key(candidate.path)
                                                      .class(
                                                        "flex min-h-10 items-center gap-3 py-1",
                                                      )
                                                      .children(
                                                        h.span
                                                          .class("grid size-6 place-items-center")
                                                          .children(
                                                            Checkbox(h, {
                                                              key: `project:${candidate.path}`,
                                                              checked:
                                                                model.picked[candidate.path] ===
                                                                true,
                                                              label: m(
                                                                msg`Import ${{ project: candidate.title }}`,
                                                              ),
                                                              disabled: starting,
                                                              onCheckedChange: (checked) =>
                                                                WelcomeMessage.ToggledProject({
                                                                  path: candidate.path,
                                                                  checked,
                                                                }),
                                                            }),
                                                          ),
                                                        h.div
                                                          .class("min-w-0 flex-1")
                                                          .children(
                                                            h.span
                                                              .class(
                                                                "block truncate text-sm font-medium",
                                                              )
                                                              .children(candidate.title),
                                                            h.span
                                                              .class(
                                                                "block truncate font-mono text-xs text-muted-foreground",
                                                              )
                                                              .children(candidate.path),
                                                          ),
                                                        h.span
                                                          .class(
                                                            "shrink-0 text-xs text-muted-foreground tabular-nums",
                                                          )
                                                          .children(
                                                            candidate.alreadyImported
                                                              ? m(msg("Added"))
                                                              : m(
                                                                  msg`${plural({ count: candidate.threadCount }, { one: gtPart`${{ count: candidate.threadCount }} thread`, other: gtPart`${{ count: candidate.threadCount }} threads` })}`,
                                                                ),
                                                          ),
                                                      ),
                                                  ),
                                                ),
                                            )
                                          : null,
                                        model.scan?.truncated
                                          ? h.p
                                              .attr("role", "status")
                                              .class("pl-8 text-xs text-muted-foreground")
                                              .children(m(SCAN_LIMIT_MESSAGE))
                                          : null,
                                      ),
                            ],
                            projectsAnchor,
                          ),
                    projectsOpen
                      ? WelcomePhone(h, {
                          props: {
                            isPrimary: shownEnvironmentId === h.props.primaryEnvironmentId,
                          },
                        })
                      : null,
                  ),
                  h.div.class("mt-6 flex flex-wrap items-center justify-between gap-3").children(
                    projectsOpen
                      ? h.span
                      : h.span
                          .class("text-sm text-muted-foreground/60")
                          .children(m(msg("Projects · after your first agent is ready"))),
                    h.div.class("flex items-center gap-3").children(
                      model.reviewingProjects || model.backInHistory
                        ? InlineButton(h, {
                            tone: "muted",
                            disabled: starting,
                            onPress: WelcomeMessage.PressedBackToSettings(),
                          }).children(m(msg({ context: "verb, leaves without importing" })`Back`))
                        : null,
                      agentReady
                        ? null
                        : InlineButton(h, {
                            tone: "muted",
                            disabled: starting,
                            onPress: WelcomeMessage.PressedStart(),
                          }).children(m(msg("Start without an agent"))),
                      Button(h, {
                        variant: "default",
                        onPress: WelcomeMessage.PressedStart(),
                        disabled: !agentReady || starting,
                      }).children(
                        starting
                          ? picked.length > 0
                            ? m(msg("Importing…"))
                            : m(msg("Starting…"))
                          : newCount > 0
                            ? m(
                                msg`${plural({ count: newCount }, { one: gtPart`Import ${{ count: newCount }} project and start`, other: gtPart`Import ${{ count: newCount }} projects and start` })}`,
                              )
                            : picked.length > 0
                              ? m(msg("Import threads and start"))
                              : m(msg({ context: "verb, finishes setup" })`Start`),
                      ),
                    ),
                  ),
                  TelemetryNotice(h, model.telemetryOff, m),
                ),
            ),
          )
      );
    },
  })
  .pipe(
    Component.provide(ReadResumeHash.layer),
    Component.provide(LoadWelcome.layer),
    Component.provide(ScanProjects.layer),
    Component.provide(AllowUsageAccess.layer),
    Component.provide(RunImport.layer),
    Component.provide(ReadImportSelection.layer),
    Component.provide(CompleteSetup.layer),
    Component.provide(DeclineNavigation.layer),
  );
