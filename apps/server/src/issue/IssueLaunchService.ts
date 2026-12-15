/**
 * Starting work from an issue on the server, as the clients do: which project the work runs in,
 * the branch it takes, the context the agent reads, and the thread ↔ issue link. Agents reach it
 * through MCP; clients build the same pieces from the shared helpers themselves.
 *
 * @module issue/IssueLaunchService
 */
import {
  IssueOperationError,
  issueTrackerBindingScopes,
  type IssueContextRecord,
  type IssueDetail,
  type IssueError,
  type IssueRef,
  type IssueTrackerProjectBinding,
  type PipelineRunIssue,
  type ProjectId,
  type ThreadId,
  type ThreadIssueLinkSource,
} from "@t3tools/contracts";
import { issueBranchValues, resolveIssueBranchName } from "@t3tools/shared/issueBranchName";
import {
  buildIssueContextRecord,
  buildIssueMarkdown,
  buildIssuePrompt,
} from "@t3tools/shared/issueLaunch";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueService from "./IssueService.ts";

const STANDALONE_TRACKER_NAMES: Readonly<Record<string, string>> = {
  linear: "Linear",
  jira: "Jira",
};

/** How people name a tracker, as clients name it: "GitHub", "Linear", else its kind. */
function issueTrackerName(tracker: string): string {
  return (
    sourceControlDefinitions.find(tracker)?.label ?? STANDALONE_TRACKER_NAMES[tracker] ?? tracker
  );
}

/**
 * Where work from an issue runs: an existing project bound to its scope with any account, else
 * the project a git host's issue was read through, else `fallback` while it exists.
 */
export function issueLaunchProjectId(input: {
  readonly detail: Pick<IssueDetail, "tracker" | "scope" | "projectId">;
  readonly bindings: ReadonlyMap<ProjectId, IssueTrackerProjectBinding>;
  readonly existing: ReadonlySet<ProjectId>;
  readonly fallback: ProjectId | undefined;
}): ProjectId | null {
  const { detail } = input;
  const scope = detail.scope.toLowerCase();
  for (const [projectId, binding] of input.bindings) {
    if (
      binding.tracker === detail.tracker &&
      input.existing.has(projectId) &&
      issueTrackerBindingScopes(binding).some((entry) => entry.toLowerCase() === scope)
    ) {
      return projectId;
    }
  }
  if (sourceControlDefinitions.find(detail.tracker) !== undefined) return detail.projectId;
  return input.fallback !== undefined && input.existing.has(input.fallback) ? input.fallback : null;
}

export interface IssueLaunchPlan {
  readonly detail: IssueDetail;
  /** Where the work runs: a project bound to the issue's scope, its git host's, or the fallback. */
  readonly projectId: ProjectId;
  /** Empty when the issue gives nothing to name one by. */
  readonly branchName: string;
  readonly record: IssueContextRecord;
  /** The issue as text, for a pipeline's first step. */
  readonly markdown: string;
  /** What to ask of a chat the record is attached to. */
  readonly prompt: string;
  /** The link to record on the thread the work runs in. */
  readonly link: PipelineRunIssue;
}

export class IssueLaunchService extends Context.Service<
  IssueLaunchService,
  {
    /**
     * `projectId` is where the work runs when no project is bound to the issue's scope. `detail`
     * is the issue when the caller already read it.
     */
    readonly prepare: (input: {
      readonly ref: IssueRef;
      readonly projectId?: ProjectId | undefined;
      readonly detail?: IssueDetail | undefined;
    }) => Effect.Effect<IssueLaunchPlan, IssueError>;
    /** Linking a linked issue is a no-op. */
    readonly linkThread: (input: {
      readonly threadId: ThreadId;
      readonly issue: PipelineRunIssue;
      readonly source: ThreadIssueLinkSource;
    }) => Effect.Effect<{ readonly alreadyLinked: boolean }, OrchestratorV2Error>;
  }
>()("t3/issue/IssueLaunchService") {}

const launchError = (detail: string, cause?: unknown) =>
  new IssueOperationError({
    operation: "launch",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const make = Effect.gen(function* () {
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;

  const resolveProject = Effect.fn("IssueLaunchService.resolveProject")(function* (
    detail: IssueDetail,
    fallback: ProjectId | undefined,
  ) {
    const shells = yield* projects
      .listShells()
      .pipe(Effect.mapError((cause) => launchError("The project list could not be read.", cause)));
    const bound = yield* bindings
      .list()
      .pipe(
        Effect.mapError((cause) =>
          launchError("The project's issue tracker bindings could not be read.", cause),
        ),
      );
    const projectId = issueLaunchProjectId({
      detail,
      bindings: bound,
      existing: new Set(shells.map((project) => project.id)),
      fallback,
    });
    if (projectId !== null) return projectId;
    return yield* launchError(
      fallback === undefined
        ? `No project is bound to ${issueTrackerName(detail.tracker)} ${detail.scope}. Pass projectId to say where the work runs.`
        : `Project ${fallback} was not found. Pass the projectId of an existing project.`,
    );
  });

  const prepare: IssueLaunchService["Service"]["prepare"] = Effect.fn("IssueLaunchService.prepare")(
    function* (input) {
      const detail = input.detail ?? (yield* issues.detail(input.ref));
      const projectId = yield* resolveProject(detail, input.projectId);
      const { issueBranchTemplates } = yield* settings.getSettings.pipe(
        Effect.mapError((cause) => launchError("The server settings could not be read.", cause)),
      );
      const branchName = resolveIssueBranchName({
        template: issueBranchTemplates[detail.tracker],
        trackerBranchName: detail.branchName,
        values: issueBranchValues(detail),
      });
      const trackerName = issueTrackerName(detail.tracker);
      return {
        detail,
        projectId,
        branchName,
        record: buildIssueContextRecord(detail, { trackerName, branchName }),
        markdown: buildIssueMarkdown(detail, { trackerName, branchName }),
        prompt: buildIssuePrompt(detail, trackerName),
        link: {
          projectId,
          tracker: detail.tracker,
          host: detail.host,
          scope: detail.scope,
          key: detail.key,
          url: detail.url,
          displayKey: detail.displayKey,
          title: detail.title,
        },
      } satisfies IssueLaunchPlan;
    },
  );

  const linkThread: IssueLaunchService["Service"]["linkThread"] = Effect.fn(
    "IssueLaunchService.linkThread",
  )(function* (input) {
    const { issue } = input;
    return yield* threadIssues.link({
      threadId: input.threadId,
      ref: {
        projectId: issue.projectId,
        tracker: issue.tracker,
        host: issue.host,
        scope: issue.scope,
        key: issue.key,
      },
      url: issue.url,
      displayKey: issue.displayKey,
      title: issue.title,
      source: input.source,
    });
  });

  return IssueLaunchService.of({ prepare, linkThread });
});

export const layer = Layer.effect(IssueLaunchService, make);
