// The built-in verification-with-evidence workflow: deterministic checks run
// first, then an independent checker stage verdicts the work with evidence. A
// deterministic failure routes straight back to work without a checker turn.
// The body is journaled: a change here is a NEW VERSION kept alongside this one.
import {
  BotId,
  BotProfile,
  BotSkill,
  botRuntimeMode,
  botThreadTag,
  DeterministicCheckResult,
  DeterministicCheckSpec,
  Pipeline,
  type PipelineStage,
  ProjectId,
  resolveVerificationVerdict,
  RuntimeMode,
  Team,
  VerificationEvidenceItem,
  VerificationReport,
  VerificationVerdict,
} from "@t3tools/contracts";
import { botPrompt } from "@t3tools/shared/botPrompt";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { botInstructions, type BotInstructionsTeam } from "../bots/botInstructions.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import type { BotStore } from "../bots/BotStore.ts";
import type { PipelineStore } from "../bots/PipelineStore.ts";
import type { TeamStore } from "../bots/TeamStore.ts";
import { step, stop, title, workflow, type WorkflowDefinition } from "./workflow.ts";
import { agent, ask, type AgentThread } from "./workflowAgent.ts";

export const VERIFIED_PIPELINE_WORKFLOW_NAME = "simplycode.pipeline.verified";

export const VerifiedPipelinePayload = Schema.Struct({
  pipelineId: Pipeline.fields.id,
  task: Schema.String,
  projectId: ProjectId,
  /** Stage threads launch with no more access than this; unset means each bot's own mode. */
  runtimeCeiling: Schema.optional(RuntimeMode),
  /** Sources the request itself cites; the worker's own sources join these. */
  sources: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Checks run after the work, before the checker is asked. */
  deterministicChecks: Schema.optionalKey(Schema.Array(DeterministicCheckSpec)),
});
export type VerifiedPipelinePayload = typeof VerifiedPipelinePayload.Type;

export const VerifiedPipelineResult = Schema.Struct({
  status: VerificationVerdict,
  rounds: Schema.Int,
  summary: Schema.String,
  report: VerificationReport,
});
export type VerifiedPipelineResult = typeof VerifiedPipelineResult.Type;

const StageBotSnapshot = Schema.Struct({
  bot: BotProfile,
  soul: Schema.String,
  memory: Schema.String,
  skills: Schema.Array(BotSkill),
  skillsDir: Schema.String,
});

const TeamMemberSnapshot = Schema.Struct({
  id: BotId,
  name: Schema.String,
  role: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  enabled: Schema.Boolean,
});

const PipelineSnapshot = Schema.Struct({
  pipeline: Pipeline,
  team: Team,
  members: Schema.Array(TeamMemberSnapshot),
  bots: Schema.Record(Schema.String, StageBotSnapshot),
});

const WorkArtifactOutput = Schema.Struct({
  summary: Schema.String,
  artifact: Schema.String,
  sources: Schema.Array(Schema.String),
});

const CheckerOutput = Schema.Struct({
  verdict: VerificationVerdict,
  summary: Schema.String,
  findings: Schema.Array(Schema.String),
  evidence: Schema.Array(VerificationEvidenceItem),
});

const ONE_MORE = "One more round";
const STOP = "Stop";

const findingsKey = (findings: ReadonlyArray<string>) =>
  findings
    .map((finding) => finding.trim().toLowerCase())
    .sort()
    .join("\n");

const checksTable = (checks: ReadonlyArray<DeterministicCheckResult>): string =>
  checks.length === 0
    ? "No deterministic checks were configured."
    : checks
        .map(
          (check) =>
            `- ${check.name}: ${check.status} (exit ${check.exitCode === null ? "none" : check.exitCode}) - ${check.summary}`,
        )
        .join("\n");

export interface VerifiedPipelineDefinitionDeps {
  readonly bots: BotStore["Service"];
  readonly teams: TeamStore["Service"];
  readonly pipelines: PipelineStore["Service"];
  /** The Labs gate; the run stops before doing anything when this is off. */
  readonly isEnabled: () => Effect.Effect<boolean>;
  /** Without a runner no check ever fabricates a pass: each is skipped with the reason. */
  readonly runDeterministicCheck?: (input: {
    readonly projectId: ProjectId;
    readonly check: DeterministicCheckSpec;
  }) => Effect.Effect<DeterministicCheckResult>;
}

/**
 * The `simplycode.pipeline.verified` workflow over live stores, replay-stable
 * through the same snapshot step as `simplycode.pipeline`.
 */
export const makeVerifiedPipelineDefinition = (
  deps: VerifiedPipelineDefinitionDeps,
): WorkflowDefinition =>
  workflow(
    VERIFIED_PIPELINE_WORKFLOW_NAME,
    { version: 1, payload: VerifiedPipelinePayload, returns: VerifiedPipelineResult },
    (payload) =>
      Effect.gen(function* () {
        // The Labs gate runs before any journal entry: a stopped run has nothing to replay.
        if (!(yield* deps.isEnabled())) {
          return yield* stop("Verification with evidence is disabled in Settings -> Labs.");
        }

        const snapshot = yield* step(
          "snapshot",
          { returns: PipelineSnapshot },
          Effect.gen(function* () {
            const pipeline = yield* deps.pipelines.find(payload.pipelineId);
            if (pipeline === undefined) {
              return yield* Effect.die(new Error("The pipeline was not found."));
            }
            const team = yield* deps.teams.find(pipeline.teamId);
            if (team === undefined) {
              return yield* Effect.die(new Error(`The pipeline's team was not found.`));
            }
            const members: Array<typeof TeamMemberSnapshot.Type> = [];
            for (const memberId of team.memberBotIds) {
              const member = yield* deps.bots.find(memberId);
              if (member === undefined) continue;
              members.push({
                id: member.id,
                name: member.name,
                enabled: member.enabled,
                ...(member.role === undefined ? {} : { role: member.role }),
                ...(member.description === undefined ? {} : { description: member.description }),
              });
            }
            const bots: Record<string, typeof StageBotSnapshot.Type> = {};
            for (const stage of pipeline.stages) {
              if (bots[stage.botId] !== undefined) continue;
              const member = members.find((entry) => entry.id === stage.botId);
              if (member === undefined) {
                return yield* Effect.die(new Error(`Stage "${stage.name}"'s bot was not found.`));
              }
              const entry = yield* Effect.orDie(deps.bots.get(stage.botId));
              const {
                soulBytes: _soulBytes,
                memoryBytes: _memoryBytes,
                skills,
                threadTag: _threadTag,
                ...profile
              } = entry.bot;
              bots[stage.botId] = {
                bot: profile,
                soul: entry.soul,
                memory: entry.memory,
                skills,
                skillsDir: entry.skillsDir,
              };
            }
            return { pipeline, team, members, bots };
          }),
        );
        const { pipeline, team } = snapshot;
        yield* title(`${pipeline.name}: ${payload.task.slice(0, 60)}`);

        const instructionsFor = (snap: typeof StageBotSnapshot.Type): string => {
          const teamsLed: Array<BotInstructionsTeam> =
            team.leadBotId === snap.bot.id
              ? [
                  {
                    name: team.name,
                    members: snapshot.members
                      .filter((member) => member.enabled)
                      .map((member) => ({
                        id: member.id,
                        name: member.name,
                        ...(member.role === undefined ? {} : { role: member.role }),
                        ...(member.description === undefined
                          ? {}
                          : { description: member.description }),
                      })),
                  },
                ]
              : [];
          return botInstructions({
            soul: snap.soul,
            memory: snap.memory,
            skills: snap.skills,
            skillsDir: snap.skillsDir,
            teams: teamsLed,
          });
        };

        /** The newest artifact output each work stage produced. */
        const work = new Map<string, typeof WorkArtifactOutput.Type>();
        /** Each stage's own thread, continued across rounds. */
        const threads = new Map<string, AgentThread>();
        let findings: ReadonlyArray<string> = [];
        let previousFail:
          | { readonly stageId: PipelineStage["id"]; readonly key: string }
          | undefined;
        let round = 1;

        const launchBase = (stage: PipelineStage, snap: typeof StageBotSnapshot.Type) => {
          const prior = threads.get(stage.id);
          return {
            prior,
            base: {
              timeout: `${pipeline.limits.stageTimeoutMinutes} minutes` as const,
              ...(prior === undefined
                ? {
                    model: {
                      instanceId: snap.bot.modelSelection.instanceId,
                      model: snap.bot.modelSelection.model,
                      ...(snap.bot.modelSelection.options === undefined
                        ? {}
                        : { options: snap.bot.modelSelection.options }),
                    },
                    project: payload.projectId,
                    title: `${snap.bot.name}: ${stage.name}`,
                    runtimeMode:
                      payload.runtimeCeiling !== undefined &&
                      runtimeModeRank(payload.runtimeCeiling) <
                        runtimeModeRank(botRuntimeMode(snap.bot.approvalMode))
                        ? payload.runtimeCeiling
                        : botRuntimeMode(snap.bot.approvalMode),
                    interactionMode: snap.bot.interactionMode,
                    workspaceConfined: snap.bot.stayInProject,
                    tags: [botThreadTag(snap.bot.id)],
                  }
                : { thread: prior }),
            },
          };
        };

        /**
         * One work or review failure routes back to `onFail` with its findings,
         * asking a person on the round cap or repeated findings.
         */
        const backToWork = Effect.fn("verifiedPipeline.backToWork")(function* (
          stage: PipelineStage,
          failedFindings: ReadonlyArray<string>,
          reason: string,
        ) {
          round += 1;
          const key = findingsKey(failedFindings);
          if (round > pipeline.limits.maxRounds) {
            const answer = yield* ask(`limit-${round}`, {
              title: `${pipeline.name}: ${reason} after ${pipeline.limits.maxRounds} rounds. Last findings: ${failedFindings.join("; ")}`,
              choices: [ONE_MORE, STOP],
              data: { findings: [...failedFindings] },
            });
            if (Option.isNone(answer) || answer.value.choice === STOP) {
              return yield* stop(`stopped by you after ${round - 1} rounds`);
            }
          } else if (previousFail?.stageId === stage.id && previousFail.key === key) {
            const answer = yield* ask(`repeat-${round}`, {
              title: `${pipeline.name}: the same findings repeated.`,
              choices: [ONE_MORE, STOP],
              data: { findings: [...failedFindings] },
            });
            if (Option.isNone(answer) || answer.value.choice === STOP) {
              return yield* stop(`stopped by you after ${round - 1} rounds`);
            }
          }
          previousFail = { stageId: stage.id, key };
          findings = failedFindings;
        });

        const workBrief = (stage: PipelineStage): string => {
          const lines = [
            `Pipeline "${pipeline.name}", stage "${stage.name}" (round ${round} of ${pipeline.limits.maxRounds}).`,
            `Task: ${payload.task}`,
            `Your part: ${stage.instructions}`,
          ];
          const earlier = pipeline.stages.filter(
            (candidate) => candidate.kind === "work" && work.get(candidate.id) !== undefined,
          );
          if (earlier.length > 0) {
            lines.push(
              "Work from earlier stages:",
              ...earlier.map(
                (candidate) => `- ${candidate.name}: ${work.get(candidate.id)!.summary}`,
              ),
            );
          }
          if (findings.length > 0) {
            lines.push("Findings to fix:", ...findings.map((finding) => `- ${finding}`));
          }
          lines.push(
            "When you are done, submit summary, artifact and sources. The artifact is the exact produced work the checker will inspect; never claim completion you cannot show.",
          );
          return lines.join("\n");
        };

        const checkerBrief = (
          stage: PipelineStage,
          checks: ReadonlyArray<DeterministicCheckResult>,
        ): string => {
          const artifacts = pipeline.stages.filter(
            (candidate) => candidate.kind === "work" && work.get(candidate.id) !== undefined,
          );
          const lines = [
            `Pipeline "${pipeline.name}", verification stage "${stage.name}" (round ${round} of ${pipeline.limits.maxRounds}).`,
            `Original request: ${payload.task}`,
            `Your part: ${stage.instructions}`,
          ];
          const sources = [
            ...(payload.sources ?? []),
            ...artifacts.flatMap((candidate) => work.get(candidate.id)!.sources),
          ];
          if (sources.length > 0) {
            lines.push("Cited sources:", ...sources.map((source) => `- ${source}`));
          }
          lines.push(
            "Produced work:",
            ...artifacts.flatMap((candidate) => {
              const output = work.get(candidate.id)!;
              return [
                `- ${candidate.name}, summary: ${output.summary}`,
                `- ${candidate.name}, exact artifact:`,
                output.artifact,
              ];
            }),
            "Deterministic check results:",
            checksTable(checks),
            'Submit verdict, summary, findings and evidence. Verdict "verified" only when the evidence proves the work; "unconfirmed" when you cannot tell; "failed" when the evidence disproves it.',
          );
          return lines.join("\n");
        };

        let index = 0;
        let lastChecks: ReadonlyArray<DeterministicCheckResult> = [];
        while (index < pipeline.stages.length) {
          const stage = pipeline.stages[index]!;
          const snap = snapshot.bots[stage.botId];
          if (snap === undefined) {
            return yield* Effect.die(
              new Error(`Stage "${stage.name}" has no snapshot of bot "${stage.botId}".`),
            );
          }
          const name = `${stage.id}@${round}`;
          const { prior, base } = launchBase(stage, snap);

          if (stage.kind === "work") {
            const brief = workBrief(stage);
            const result = yield* agent(name, {
              ...base,
              brief:
                prior === undefined ? botPrompt(snap.bot, instructionsFor(snap), brief) : brief,
              returns: WorkArtifactOutput,
            });
            threads.set(stage.id, result.thread);
            work.set(stage.id, result.value);
            findings = [];

            // The work for this round is in: run the deterministic checks before any
            // later stage, since their failure is proof no checker can argue away.
            const isLastWorkStage =
              pipeline.stages.findIndex(
                (candidate, candidateIndex) => candidateIndex > index && candidate.kind === "work",
              ) === -1;
            if (isLastWorkStage && (payload.deterministicChecks?.length ?? 0) > 0) {
              const checks: Array<DeterministicCheckResult> = [];
              for (const [checkIndex, spec] of (payload.deterministicChecks ?? []).entries()) {
                const check = yield* step(
                  `check-${checkIndex}@${round}`,
                  { returns: DeterministicCheckResult },
                  deps.runDeterministicCheck !== undefined
                    ? deps.runDeterministicCheck({ projectId: payload.projectId, check: spec })
                    : Effect.succeed({
                        name: spec.name,
                        command: spec.command,
                        status: "skipped" as const,
                        exitCode: null,
                        summary: "No deterministic check runner configured",
                      }),
                );
                checks.push(check);
              }
              lastChecks = checks;
              const failing = checks.filter(
                (check) => check.status === "failed" || check.status === "error",
              );
              if (failing.length > 0) {
                // Proof first: the run loops back to redo the work without asking the checker.
                yield* backToWork(
                  stage,
                  failing.map(
                    (check) =>
                      `Deterministic check "${check.name}" ${check.status === "error" ? "errored" : "failed"}${check.summary.trim().length > 0 ? `: ${check.summary.trim()}` : "."}`,
                  ),
                  "deterministic checks still failing",
                );
                index = pipeline.stages.findIndex((candidate) => candidate.id === stage.id);
                continue;
              }
            }
            index += 1;
            continue;
          }

          // A review stage is the independent checker on its own thread.
          const brief = checkerBrief(stage, lastChecks);
          const verdict = yield* agent(name, {
            ...base,
            brief: prior === undefined ? botPrompt(snap.bot, instructionsFor(snap), brief) : brief,
            returns: CheckerOutput,
          });
          threads.set(stage.id, verdict.thread);

          if (verdict.value.verdict === "failed") {
            yield* backToWork(
              stage,
              verdict.value.findings.length > 0
                ? verdict.value.findings
                : ["The checker failed the work without specifics."],
              "verification still failing",
            );
            index = pipeline.stages.findIndex((candidate) => candidate.id === stage.onFail);
            if (index < 0) {
              return yield* Effect.die(
                new Error(`Stage "${stage.name}"'s onFail stage was not found.`),
              );
            }
            continue;
          }

          // verified or unconfirmed: the run completes with the resolved report.
          const report = resolveVerificationVerdict({
            deterministicChecks: lastChecks,
            checkerVerdict: verdict.value.verdict,
            checkerFindings: verdict.value.findings,
            checkerSummary: verdict.value.summary,
            checkerEvidence: verdict.value.evidence,
          });
          return {
            status: report.verdict,
            rounds: round,
            summary: report.summary,
            report,
          };
        }

        // No review stage at all: no checker could run, so nothing is ever verified.
        const report = resolveVerificationVerdict({
          deterministicChecks: lastChecks,
          checkerVerdict: null,
          checkerFindings: [],
          checkerSummary: "",
          checkerEvidence: [],
          checkerSkippedReason: "The pipeline has no verification stage.",
        });
        return {
          status: report.verdict,
          rounds: round,
          summary: report.summary,
          report,
        };
      }),
  );
