import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type ChatAttachment, type ModelSelection, TextGenerationError } from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type {
  CommitPlanGenerationInput,
  CommitPlanGenerationResult,
  ProviderTextGeneration,
} from "./textGeneration.ts";
import {
  buildTurnCompletionPrompt,
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildCommitPlanPrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  normalizeCommitPlan,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

// Leave space below Codex's 1,048,576-character turn limit for provider-added context.
const COMMIT_PLAN_PROMPT_LIMIT = 900_000;

const generateBoundedCommitPlan = Effect.fn("TextGeneration.generateBoundedCommitPlan")(function* (
  run: Runner,
  input: CommitPlanGenerationInput,
  depth = 0,
): Effect.fn.Return<CommitPlanGenerationResult, TextGenerationError> {
  const fail = (detail: string) =>
    new TextGenerationError({ operation: "generateCommitPlan", detail });
  const generate = Effect.fn("TextGeneration.planPartition")(function* (
    context: typeof input,
    planningPhase?: "partition" | "inspect" | "reconcile",
  ) {
    const request = buildCommitPlanPrompt({
      ...context,
      planningPhase,
      preserveHunkDescriptions: depth > 0,
    });
    if (request.prompt.length > COMMIT_PLAN_PROMPT_LIMIT)
      return yield* fail(
        `Commit planning context exceeds ${COMMIT_PLAN_PROMPT_LIMIT} characters. Select fewer changes or use a single commit with a custom message.`,
      );
    return yield* normalizeCommitPlan(
      yield* run({
        operation: "generateCommitPlan",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...request,
      }),
    );
  });
  if (
    buildCommitPlanPrompt({ ...input, planningPhase: depth > 0 ? "inspect" : undefined }).prompt
      .length <= COMMIT_PLAN_PROMPT_LIMIT
  )
    return yield* generate(input, depth > 0 ? "inspect" : undefined);

  const summaryLines = input.changeUnitSummary.split(/\r?\n/).filter(Boolean);
  if (summaryLines.length <= 1)
    return yield* fail(
      "A single change unit exceeds the commit planner's input limit. Its contents cannot be split safely for planning. Use a single commit with a custom message for this change.",
    );
  const sections = new Map(
    input.annotatedPatch
      .split(/(?=^### H\d+(?:\s|$))/m)
      .filter(Boolean)
      .map((text) => [text.match(/^### (H\d+)/)?.[1], text]),
  );
  const units = summaryLines.map((summary) => ({
    id: summary.split("\t")[0]!,
    summary,
    details: sections.get(summary.split("\t")[0]!),
  }));
  if (units.some((unit) => unit.details === undefined))
    return yield* fail(
      "The oversized commit plan could not be partitioned into complete change units. Select fewer changes or use a single commit with a custom message.",
    );

  const inventory = {
    ...input,
    correction: undefined,
    annotatedPatch: units
      .map((unit) => `${unit.id}\t${unit.details!.length} characters`)
      .join("\n"),
  };
  const partition = depth < 8 ? yield* generate(inventory, "partition") : undefined;
  let groups =
    partition?.commits
      .filter((commit) => commit.hunkIds.length > 0)
      .map((commit) => commit.hunkIds) ?? [];
  if (groups.length < 2) {
    const middle = Math.ceil(units.length / 2);
    groups = [
      units.slice(0, middle).map((unit) => unit.id),
      units.slice(middle).map((unit) => unit.id),
    ];
  }
  const assigned = groups.flat();
  const assignedIds = new Set(assigned);
  if (
    assigned.length !== units.length ||
    assignedIds.size !== units.length ||
    units.some((unit) => !assignedIds.has(unit.id))
  )
    return yield* fail(
      "The reading partitions did not assign every change unit exactly once. No commits were created.",
    );
  const proposals: CommitPlanGenerationResult["commits"] = [];
  for (const ids of groups) {
    const groupIds = new Set(ids);
    const selected = units.filter((unit) => groupIds.has(unit.id));
    const result = yield* generateBoundedCommitPlan(
      run,
      {
        ...input,
        correction: undefined,
        changeUnitSummary: selected.map((unit) => unit.summary).join("\n"),
        annotatedPatch: selected.map((unit) => unit.details!).join("\n"),
      },
      depth + 1,
    );
    proposals.push(...result.commits);
  }
  return yield* generate(
    {
      ...input,
      annotatedPatch: proposals
        .map(
          (commit, index) =>
            `### Proposed commit ${index + 1}\n${commit.subject}\n${commit.body}\nChange units: ${commit.hunkIds.join(", ")}`,
        )
        .join("\n\n"),
    },
    "reconcile",
  );
});

export function fromRunner(
  name: string,
  runner: Runner,
  options?: {
    readonly timesResponse?: boolean;
    /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
    readonly enforcesOutputSchema?: boolean;
  },
): ProviderTextGeneration {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generateCommitPlan: ProviderTextGeneration["generateCommitPlan"] = Effect.fn(
    `${name}.generateCommitPlan`,
  )(function* (input) {
    return yield* generateBoundedCommitPlan(run, input);
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
        additionalContext: input.additionalContext,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
        policy: input.policy,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  return {
    assessTurnCompletion: Effect.fn(`${name}.assessTurnCompletion`)(function* (input) {
      return yield* run({
        operation: "assessTurnCompletion",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        responseTimeout: "30 seconds",
        ...buildTurnCompletionPrompt(input.context),
      });
    }),
    generateCommitMessage,
    generateCommitPlan,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateTranscriptionPostProcessing,
  } satisfies ProviderTextGeneration;
}
