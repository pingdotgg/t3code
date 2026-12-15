import { OrchestratorMcpFailure, type TrainingOperationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as TrainingService from "../../../training/TrainingService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TrainingToolkit } from "./tools.ts";

const mapTrainingError = (error: TrainingOperationError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code:
      error.code === "not_found" || error.code === "invalid_request"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

export const layer = McpToolAccess.toLayer(TrainingToolkit, {
  training_preview_dataset: McpToolAccess.writesEnvironment((input) =>
    Effect.flatMap(TrainingService.TrainingService, (training) =>
      training.previewDataset(input).pipe(Effect.mapError(mapTrainingError)),
    ),
  ),
  training_create_dataset: McpToolAccess.writesEnvironment((input) =>
    Effect.flatMap(TrainingService.TrainingService, (training) =>
      training.createDataset(input).pipe(Effect.mapError(mapTrainingError)),
    ),
  ),
  training_start_job: McpToolAccess.writesEnvironment((input) =>
    Effect.flatMap(TrainingService.TrainingService, (training) =>
      training.startJob(input).pipe(Effect.mapError(mapTrainingError)),
    ),
  ),
  training_get_job: McpToolAccess.reads((input) =>
    Effect.flatMap(TrainingService.TrainingService, (training) =>
      training.getJob(input).pipe(Effect.mapError(mapTrainingError)),
    ),
  ),
  training_cancel_job: McpToolAccess.writesEnvironment((input) =>
    Effect.flatMap(TrainingService.TrainingService, (training) =>
      training.cancelJob(input).pipe(Effect.mapError(mapTrainingError)),
    ),
  ),
  training_run_eval: McpToolAccess.writesEnvironment((input) =>
    Effect.flatMap(TrainingService.TrainingService, (training) =>
      training.runEval(input).pipe(Effect.mapError(mapTrainingError)),
    ),
  ),
  training_manage: McpToolAccess.either(
    (input) =>
      input.action === "capabilities" ||
      input.action === "list_curated" ||
      input.action === "list_datasets" ||
      input.action === "get_dataset" ||
      input.action === "list_jobs" ||
      input.action === "get_job_logs" ||
      input.action === "list_artifacts" ||
      input.action === "list_evals" ||
      input.action === "get_eval",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const training = yield* TrainingService.TrainingService;
        const requireTraining = <Value>(value: Value | undefined, name: string) =>
          value === undefined
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `This action requires \`${name}\`.`,
                }),
              )
            : Effect.succeed(value);
        switch (input.action) {
          case "capabilities":
            return {
              result: yield* training.getCapabilities.pipe(Effect.mapError(mapTrainingError)),
            };
          case "list_curated":
            return {
              result: yield* training
                .listCuratedThreads(
                  input.bucketName === undefined ? {} : { bucketName: input.bucketName },
                )
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "list_datasets":
            return { result: yield* training.listDatasets.pipe(Effect.mapError(mapTrainingError)) };
          case "get_dataset":
            return {
              result: yield* training
                .getDataset({ datasetId: yield* requireTraining(input.datasetId, "datasetId") })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "list_jobs":
            return { result: yield* training.listJobs.pipe(Effect.mapError(mapTrainingError)) };
          case "get_job_logs":
            return {
              result: yield* training
                .getJobLogs({
                  jobId: yield* requireTraining(input.jobId, "jobId"),
                  ...(input.tailBytes === undefined ? {} : { tailBytes: input.tailBytes }),
                  ...(input.offsetBytes === undefined ? {} : { offsetBytes: input.offsetBytes }),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "list_artifacts":
            return {
              result: yield* training.listArtifacts.pipe(Effect.mapError(mapTrainingError)),
            };
          case "list_evals":
            return {
              result: yield* training
                .listEvals(input.artifactId === undefined ? {} : { artifactId: input.artifactId })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "get_eval":
            return {
              result: yield* training
                .getEval({ evalRunId: yield* requireTraining(input.evalRunId, "evalRunId") })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          default:
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Unsupported read action.",
            });
        }
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const training = yield* TrainingService.TrainingService;
        const requireTraining = <Value>(value: Value | undefined, name: string) =>
          value === undefined
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `This action requires \`${name}\`.`,
                }),
              )
            : Effect.succeed(value);
        switch (input.action) {
          case "set_curated":
            return {
              result: yield* training
                .setCuratedThread({
                  threadId: yield* requireTraining(input.threadId, "threadId"),
                  curated: yield* requireTraining(input.curated, "curated"),
                  ...(input.bucketName === undefined ? {} : { bucketName: input.bucketName }),
                  ...(input.note === undefined ? {} : { note: input.note }),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "convert_dpo_to_sft":
            return {
              result: yield* training
                .convertDpoDatasetToSft({
                  datasetId: yield* requireTraining(input.datasetId, "datasetId"),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "delete_dataset":
            return {
              result: yield* training
                .deleteDataset({ datasetId: yield* requireTraining(input.datasetId, "datasetId") })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "fuse_artifact":
            return {
              result: yield* training
                .fuseArtifact({
                  artifactId: yield* requireTraining(input.artifactId, "artifactId"),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "serve_artifact":
            return {
              result: yield* training
                .serveArtifact({
                  artifactId: yield* requireTraining(input.artifactId, "artifactId"),
                  ...(input.mode === undefined ? {} : { mode: input.mode }),
                  ...(input.autoRegisterInInference === undefined
                    ? {}
                    : { autoRegisterInInference: input.autoRegisterInInference }),
                  ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "stop_served_artifact":
            return {
              result: yield* training
                .stopServedArtifact({
                  artifactId: yield* requireTraining(input.artifactId, "artifactId"),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          case "register_artifact":
            return {
              result: yield* training
                .registerArtifactInInference({
                  artifactId: yield* requireTraining(input.artifactId, "artifactId"),
                  ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
                  ...(input.serverId === undefined ? {} : { serverId: input.serverId }),
                })
                .pipe(Effect.mapError(mapTrainingError)),
            };
          default:
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Unsupported write action.",
            });
        }
      }),
    ),
  ),
});
