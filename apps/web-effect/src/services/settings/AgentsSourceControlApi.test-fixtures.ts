import {
  DEFAULT_SERVER_SETTINGS,
  IssueTrackerKind,
  ProviderInstanceId,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";
import {
  SOURCE_CONTROL_INHERITANCE_KEYS,
  type AgentsHostCredentials,
  type AgentsSourceControlSettings,
} from "../../domain/settings/AgentsSourceControlModel.ts";
import { type AgentsSourceControlApi } from "./AgentsSourceControlApi.ts";

const MEMORY_CODEX = ProviderInstanceId.make("codex");

const MEMORY_SOURCE_CONTROL_SETTINGS: AgentsSourceControlSettings = {
  inheritance: Struct.pick(DEFAULT_SERVER_SETTINGS, SOURCE_CONTROL_INHERITANCE_KEYS),
  writingMode: "repo_conventions",
  customInstructions: "",
  followChangeRequestTemplates: true,
  reviewGuidesEnabled: false,
  reviewGuideInstructions: "",
  writerModel: null,
  reviewGuideModel: null,
  textGenerationModel: { instanceId: MEMORY_CODEX, model: "gpt-5-mini" },
  models: [
    { instanceId: MEMORY_CODEX, instanceLabel: "Codex", model: "gpt-5", modelName: "GPT-5" },
    {
      instanceId: MEMORY_CODEX,
      instanceLabel: "Codex",
      model: "gpt-5-mini",
      modelName: "GPT-5 mini",
    },
  ],
  textGeneratorIds: [],
  unusableProjectModels: {},
  defaultAutoPull: false,
  removeAgentCreditsOnMerge: false,
  pullRequestMergeMethod: null,
  credentials: { github: { hosts: {}, tokens: {}, signIns: {} } },
  hostSettings: {},
  issueTrackerAccounts: true,
  managedBy: {},
};

const MEMORY_ISSUE_TRACKERS: IssueTrackerConnectionList = {
  trackers: [
    {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: "https://linear.app/settings/api" },
      connected: false,
      account: null,
      detail: null,
      scopes: [],
    },
  ],
  accounts: [],
  bindings: {},
  accountBindings: {},
};

/** Merges a sourceControlHosts patch the way the server does: per kind, patched fields whole. */
function mergeHosts(
  settings: AgentsSourceControlSettings,
  hosts: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): AgentsSourceControlSettings {
  const credentials = { ...settings.credentials };
  const hostSettings = { ...settings.hostSettings };
  for (const [kind, fields] of Object.entries(hosts)) {
    const current = credentials[kind];
    if (current) {
      credentials[kind] = {
        hosts: (fields["hosts"] as AgentsHostCredentials["hosts"] | undefined) ?? current.hosts,
        tokens: fields["tokens"]
          ? Object.fromEntries(
              Object.entries(fields["tokens"] as Record<string, unknown>).filter(
                ([, value]) => value !== "",
              ),
            )
          : current.tokens,
        signIns: fields["signIns"]
          ? Object.fromEntries(
              Object.entries(fields["signIns"] as Record<string, string>).filter(
                ([, value]) => value !== "",
              ),
            )
          : current.signIns,
      };
    } else {
      hostSettings[kind] = { ...hostSettings[kind], ...fields };
    }
  }
  return { ...settings, credentials, hostSettings };
}

export const makeMemory = Effect.gen(function* () {
  const settingsRef = yield* Ref.make(MEMORY_SOURCE_CONTROL_SETTINGS);
  const trackersRef = yield* Ref.make(MEMORY_ISSUE_TRACKERS);
  return {
    sourceControlSettings: Ref.get(settingsRef),
    saveSourceControlSettings: (patch) =>
      Ref.update(settingsRef, (settings) => {
        const next: AgentsSourceControlSettings = {
          ...settings,
          writingMode: patch.writingStyle?.mode ?? settings.writingMode,
          customInstructions: patch.writingStyle?.customInstructions ?? settings.customInstructions,
          followChangeRequestTemplates:
            patch.writingStyle?.followChangeRequestTemplates ??
            settings.followChangeRequestTemplates,
          reviewGuidesEnabled: patch.reviewGuidesEnabled ?? settings.reviewGuidesEnabled,
          reviewGuideInstructions:
            patch.reviewGuideInstructions ?? settings.reviewGuideInstructions,
          writerModel: patch.writerModel === undefined ? settings.writerModel : patch.writerModel,
          reviewGuideModel:
            patch.reviewGuideModel === undefined
              ? settings.reviewGuideModel
              : patch.reviewGuideModel,
          defaultAutoPull: patch.defaultAutoPull ?? settings.defaultAutoPull,
          removeAgentCreditsOnMerge:
            patch.removeAgentCreditsOnMerge ?? settings.removeAgentCreditsOnMerge,
          pullRequestMergeMethod:
            patch.pullRequestMergeMethod === undefined
              ? settings.pullRequestMergeMethod
              : patch.pullRequestMergeMethod,
        };
        return patch.sourceControlHosts ? mergeHosts(next, patch.sourceControlHosts) : next;
      }),
    startSourceControlSignIn: () =>
      Effect.succeed({
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        expiresAt: Date.UTC(2026, 0, 1, 0, 15),
      }),
    waitSourceControlSignIn: ({ provider, host }) =>
      Ref.update(settingsRef, (settings) =>
        mergeHosts(settings, { [provider]: { signIns: { [host]: "memory-session" } } }),
      ).pipe(Effect.as("octocat")),
    cancelSourceControlSignIn: () => Effect.void,
    issueTrackers: Ref.get(trackersRef),
    connectIssueTracker: (input) =>
      Ref.update(trackersRef, (list) => ({
        ...list,
        trackers: list.trackers.map((tracker) =>
          tracker.tracker === input.tracker
            ? {
                ...tracker,
                connected: input.token !== null,
                account: input.token === null ? null : "dev@example.com",
                scopes: input.token === null ? [] : [{ key: "ENG", name: "Engineering" }],
              }
            : tracker,
        ),
        ...(input.token === null ? { bindings: {} } : {}),
      })),
    bindIssueTrackerProject: (input) =>
      Ref.update(trackersRef, (list) => {
        const { [input.projectId]: _previous, ...rest } = list.bindings;
        return {
          ...list,
          bindings: input.binding === null ? rest : { ...rest, [input.projectId]: input.binding },
        };
      }),
  } satisfies AgentsSourceControlApi;
});
