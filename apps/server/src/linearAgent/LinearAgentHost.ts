/** The Linear agent's host seam: the shared issue-agent host, configured for Linear. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  IssueAgentHostError,
  makeIssueAgentHost,
  type IssueAgentHostApi,
} from "../issueAgent/IssueAgentHost.ts";
import { policyBlock } from "./LinearAgentService.ts";
import { MIRRORED_ITEM_TYPES } from "./threadMirror.ts";

export type {
  HostEvent,
  HostIssueLink,
  HostLaunchRequest,
  HostProject,
  HostThreadSnapshot,
} from "../issueAgent/IssueAgentHost.ts";

export const LinearAgentHostError = IssueAgentHostError;
export type LinearAgentHostError = IssueAgentHostError;

export class LinearAgentHost extends Context.Service<LinearAgentHost, IssueAgentHostApi>()(
  "t3/linearAgent/LinearAgentHost",
) {}

const make = makeIssueAgentHost({
  tracker: "linear",
  host: "linear.app",
  commandPrefix: "linear-agent",
  stopReason: "Stopped from Linear",
  cancelQueuedOnStop: false,
  linkSource: "linear-agent",
  displayTitle: "Linear",
  mirroredItemTypes: MIRRORED_ITEM_TYPES,
  policyDenied: (policy) => policyBlock(policy)?.organization,
});

/**
 * Needs IssueLaunchService, ThreadLaunchService, ThreadManagementService, OrchestratorV2,
 * PipelineService, ProjectService, IssueTrackerBindingsRepository, ManagedPolicy,
 * ServerSettingsService, ProviderRegistry and ServerEnvironmentIdentity.
 */
export const layer = Layer.effect(LinearAgentHost, make.pipe(Effect.map(LinearAgentHost.of)));
