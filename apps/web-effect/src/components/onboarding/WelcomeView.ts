import { Command, Component, Router, Subscription, UiSchema, type View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import {
  AgentSessionScanResult,
  AgentSessionSource,
  ServerProvider,
  ProviderInstanceId,
  ProjectId,
  ResolvedKeybindingsConfig,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg, plural, part as gtPart } from "gt-i18n";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { FolderSearch } from "lucide";

import { Alert, Button, Checkbox, InlineButton, LucideIcon, Toast } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { WelcomePhone } from "./WelcomePhone.ts";
import { WelcomeAgents } from "./WelcomeAgents.ts";
import { WelcomeAgentsEnvironment } from "./welcomeAgentsState.ts";
import { interleave, part } from "../workflows/workflowUi.ts";
import { defaultProjectPaths, groupWelcomeAgents } from "./welcomeLogic.ts";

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
  /** Settings opened the page to import projects, which then show without a ready agent. */
  importOnly: Schema.Boolean,
  /** Agent history is read only after the user asks, with "Find my projects". */
  scanRequested: Schema.Boolean,
  /** Finding projects also allows usage stats from the agents it reads. */
  includeUsage: Schema.Boolean,
});
export type WelcomeModel = typeof WelcomeModel.Type;

export const WelcomeMessage = UiSchema.TaggedEnum({
  /** The page's `#hash`: Settings and setup links resume it at a section of one computer. */
  ReadResumeHash: { hash: Schema.String },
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
  PressedStart: {},
  CompletedOnboarding: {},
});
export type WelcomeMessage = typeof WelcomeMessage.Type;

export const WelcomeEvents = UiSchema.TaggedEnum({
  /** Setup is done; the app moves on to its home. */
  Finished: {},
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
  setupModeLocked: [...environment.setupModeLocked],
});

const failed = (error: { readonly _tag: string; readonly message: string }) =>
  WelcomeMessage.FailedAction({ message: OnboardingApi.onboardingErrorText(error) });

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
          WelcomeMessage.ReadResumeHash({ hash: router.location().hash.replace(/^#/, "") }),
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

/** Adds the picked projects, imports their threads, and marks setup done. */
class ImportAndStart extends Command.Service<ImportAndStart>()("onboarding/ImportAndStart", {
  args: { environmentId: Environment, projects: Schema.Array(ImportProject) },
  success: WelcomeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const apiIn = yield* OnboardingApi.forEnvironment;
      const inEnvironment = yield* makeInEnvironment;
      const rootSidebar = yield* SidebarApi.SidebarApi;
      return ({ environmentId, projects }) =>
        Effect.gen(function* () {
          const api = yield* apiIn(environmentId);
          const addProject = (input: { readonly workspaceRoot: string; readonly title: string }) =>
            environmentId === null
              ? rootSidebar.addProject(input)
              : inEnvironment(
                  environmentId,
                  Effect.flatMap(Effect.service(SidebarApi.SidebarApi), (sidebar) =>
                    sidebar.addProject(input),
                  ),
                );
          for (const project of projects) {
            const projectId =
              project.projectId ??
              (yield* addProject({ workspaceRoot: project.path, title: project.title }));
            yield* api.importThreads({ projectId, workspaceRoot: project.path });
          }
          yield* api.completeOnboarding;
          return WelcomeMessage.CompletedOnboarding();
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              error._tag === "SidebarRequestError"
                ? WelcomeMessage.FailedAction({ message: SidebarApi.sidebarErrorText(error) })
                : failed(error),
            ),
          ),
        );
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
        importOnly: false,
        scanRequested: false,
        includeUsage: true,
      }).run(ReadResumeHash.make({})),
    update: {
      // apps/web's welcome route: `#agents:<env>` and `#projects:<env>` set up that computer once
      // the client knows it; a project review for an unknown one never falls back to another.
      ReadResumeHash: ($, { hash }) => {
        const reviewProjects = hash.startsWith("projects:");
        const named =
          reviewProjects || hash.startsWith("agents:") ? hash.slice(hash.indexOf(":") + 1) : null;
        const known = $.props.environmentIds.find((id) => id === named) ?? null;
        if (known === null && reviewProjects) return $.emit(WelcomeEvents.Finished());
        const environmentId = known ?? $.props.primaryEnvironmentId;
        // A Set up asked for one computer never starts on another.
        const setupInstanceId =
          hash.startsWith("agents:") && known === null ? null : $.props.setupInstanceId;
        const step = $.evolve({ environmentId, setupInstanceId }).run(
          LoadWelcome.make({ environmentId, refresh: true }),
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
      SucceededScanProjects: ($, { scan, scannedAt }) =>
        $.evolve({
          scan,
          scannedAt,
          scanError: null,
          picked: pickedFrom(
            scan.candidates,
            defaultProjectPaths(scan.candidates, scannedAt, { fallback: false }),
          ),
        }),
      FailedScanProjects: ($, { message }) => $.evolve({ scanError: message }),
      FailedAction: ($, { message }) => $.evolve({ actionError: message }),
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
      ToggledProject: ($, { path, checked }) =>
        $.evolve({ picked: (picked) => ({ ...picked, [path]: checked }) }),
      ToggledAllProjects: ($, { checked }) =>
        $.evolve({
          picked: pickedFrom(
            $.model.scan?.candidates ?? [],
            checked
              ? defaultProjectPaths($.model.scan?.candidates ?? [], $.model.scannedAt, {
                  fallback: true,
                })
              : [],
          ),
        }),
      ToggledReviewProjects: ($) => $.evolve({ reviewingProjects: (open) => !open }),
      PressedSelectAllProjects: ($) =>
        $.evolve({
          picked: Object.fromEntries(
            ($.model.scan?.candidates ?? []).map((candidate) => [candidate.path, true]),
          ),
        }),
      PressedSelectNoProjects: ($) =>
        $.evolve({
          picked: Object.fromEntries(
            ($.model.scan?.candidates ?? []).map((candidate) => [candidate.path, false]),
          ),
        }),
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
        return $.evolve({ actionError: null }).run(
          ImportAndStart.make({ environmentId: $.model.environmentId, projects }),
        );
      },
      CompletedOnboarding: ($) => $.emit(WelcomeEvents.Finished()),
    },
    subscriptions: ({ model }) => [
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
      const starting = h.isRunning(ImportAndStart);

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
                    projectsOpen ? WelcomePhone(h, {}) : null,
                  ),
                  h.div.class("mt-6 flex flex-wrap items-center justify-between gap-3").children(
                    projectsOpen
                      ? h.span
                      : h.span
                          .class("text-sm text-muted-foreground/60")
                          .children(m(msg("Projects · after your first agent is ready"))),
                    h.div.class("flex items-center gap-3").children(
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
                  h.p
                    .class(
                      "mt-auto pt-12 text-[0.6875rem] leading-relaxed text-muted-foreground/70",
                    )
                    .children(
                      interleave(
                        m(
                          msg`T3 Code collects pseudonymous product usage data to improve the app. To opt out, see the ${{ link: part("link") }}.`,
                        ),
                        {
                          link: h.a
                            .class(
                              "underline decoration-current/40 underline-offset-2 hover:text-muted-foreground",
                            )
                            .attr("href", PRIVACY_POLICY_URL)
                            .attr("target", "_blank")
                            .attr("rel", "noreferrer noopener")
                            .children(m(msg("privacy policy"))),
                        },
                      ),
                    ),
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
    Component.provide(ImportAndStart.layer),
  );
