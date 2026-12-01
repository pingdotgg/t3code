import {
  AuthFilesystemReadScope,
  EnvironmentAuthorizationError,
  PluginPanelReadError,
  authScopeRequiredResponse,
  type AuthEnvironmentScope,
  type PluginPanelReadInput,
  type PluginPanelReadResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PluginCatalog from "./PluginCatalog.ts";

const text = (value: string) => value.slice(0, 512);

function gitHistoryRows(stdout: string): PluginPanelReadResult["rows"] {
  const rows: Array<PluginPanelReadResult["rows"][number]> = [];
  const fields = stdout.split("\0");
  for (let index = 0; index + 4 < fields.length; index += 5) {
    const [hash, author, date, subject, body] = fields.slice(index, index + 5);
    if (
      !hash ||
      !/^[a-f0-9]{40,64}$/.test(hash) ||
      author === undefined ||
      !date ||
      subject === undefined ||
      body === undefined
    )
      break;
    rows.push({
      id: hash,
      title: text(subject || hash),
      subtitle: text(`${hash.slice(0, 12)} · ${author} · ${date}`),
      detail: [hash, body.trim()].filter(Boolean).join("\n\n").slice(0, 2048),
    });
  }
  return rows;
}

const StatusPayload = Schema.Struct({
  status: Schema.Struct({ description: Schema.String }),
  components: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, status: Schema.String }),
  ),
  incidents: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      status: Schema.String,
      incident_updates: Schema.Array(Schema.Struct({ body: Schema.String })),
    }),
  ),
});
const decodeStatus = Schema.decodeEffect(Schema.fromJsonString(StatusPayload));

const readStatus = Effect.fn("PluginPanelData.readStatus")(
  function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.filterStatusOk,
      HttpClient.withScope,
    );
    const response = yield* client.get("https://www.githubstatus.com/api/v2/summary.json", {
      acceptJson: true,
    });
    const decoder = new TextDecoder();
    const { payload } = yield* response.stream.pipe(
      Stream.runFoldEffect(
        () => ({ payload: "", bytes: 0 }),
        (acc, chunk) => {
          const bytes = acc.bytes + chunk.byteLength;
          return bytes > 512 * 1024
            ? Effect.fail(new PluginPanelReadError({ reason: "status" }))
            : Effect.succeed({
                payload: acc.payload + decoder.decode(chunk, { stream: true }),
                bytes,
              });
        },
      ),
    );
    const status = yield* decodeStatus(payload + decoder.decode());
    return {
      summary: text(status.status.description),
      rows: [
        ...status.incidents.slice(0, 30).map((incident) => ({
          id: text(`incident:${incident.id}`),
          title: text(incident.name),
          subtitle: text(incident.status.replaceAll("_", " ")),
          detail: (incident.incident_updates[0]?.body ?? "").slice(0, 2048),
        })),
        ...status.components.slice(0, 70).map((component) => ({
          id: text(`component:${component.id}`),
          title: text(component.name),
          subtitle: text(component.status.replaceAll("_", " ")),
        })),
      ],
    };
  },
  Effect.scoped,
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.timeout("5 seconds"),
  Effect.mapError(() => new PluginPanelReadError({ reason: "status" })),
);

export const read = Effect.fn("PluginPanelData.read")(function* (
  input: PluginPanelReadInput,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): Effect.fn.Return<
  PluginPanelReadResult,
  PluginPanelReadError | EnvironmentAuthorizationError,
  | PluginCatalog.PluginCatalog
  | ThreadManagement.ThreadManagementService
  | ProjectService.ProjectService
  | GitVcsDriver.GitVcsDriver
  | HttpClient.HttpClient
> {
  const catalog = yield* PluginCatalog.PluginCatalog;
  const enabled = yield* catalog.listEnabled;
  const capability = enabled
    .find(({ id }) => id === input.pluginId)
    ?.contributes?.panels?.find(({ id }) => id === input.panelId)?.data;
  if (capability === undefined || capability === "xai-voice") {
    return yield* new PluginPanelReadError({ reason: "unavailable" });
  }

  if (capability === "git-history" && !scopes.includes(AuthFilesystemReadScope)) {
    return yield* new EnvironmentAuthorizationError({
      message: "The authenticated token is missing required scope: filesystem:read.",
      ...authScopeRequiredResponse(AuthFilesystemReadScope),
    });
  }

  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadError = () => new PluginPanelReadError({ reason: "thread" });
  const thread = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(threadError));
  if (!thread || thread.deletedAt !== null) return yield* threadError();

  if (capability === "github-status") return yield* readStatus();
  if (capability === "git-history") {
    const projects = yield* ProjectService.ProjectService;
    const repositoryError = () => new PluginPanelReadError({ reason: "repository" });
    const project = yield* projects
      .getShell(thread.projectId)
      .pipe(Effect.mapError(repositoryError));
    if (Option.isNone(project)) return yield* repositoryError();
    const git = yield* GitVcsDriver.GitVcsDriver;
    const cwd = thread.worktreePath ?? project.value.workspaceRoot;
    const head = yield* git
      .execute({
        operation: "PluginPanelData.resolveHistoryHead",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        timeoutMs: 5000,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(repositoryError));
    if (head.exitCode === 1) return { rows: [] };
    const revision = head.stdout.trim();
    if (head.exitCode !== 0 || !/^[a-f0-9]{40,64}$/.test(revision)) return yield* repositoryError();
    const log = yield* git
      .execute({
        operation: "PluginPanelData.readGitHistory",
        cwd,
        args: [
          "log",
          "-z",
          "-50",
          "--no-show-signature",
          "--no-notes",
          "--no-decorate",
          "--no-color",
          "--no-patch",
          "--format=%H%x00%an%x00%aI%x00%s%x00%b",
          revision,
          "--",
        ],
        maxOutputBytes: 512 * 1024,
        timeoutMs: 5000,
      })
      .pipe(Effect.mapError(repositoryError));
    return { rows: gitHistoryRows(log.stdout) };
  }

  const { runs } = yield* threads
    .getThreadRecords(input.threadId, ["runs"], {
      latestRunLimit: 20,
    })
    .pipe(Effect.mapError(threadError));
  if (!runs.length) return { rows: [] };
  const { projection } = yield* threads
    .getThreadSnapshotWindow(input.threadId, {
      rowLimit: 80,
    })
    .pipe(Effect.mapError(threadError));
  return {
    rows: [...runs]
      .sort((a, b) => b.ordinal - a.ordinal)
      .map((run) => {
        const events = projection.visibleTurnItems
          .map(({ item }) => item)
          .filter(
            (item) =>
              item.runId === run.id &&
              item.type !== "user_message" &&
              item.type !== "assistant_message",
          )
          .slice(-20);
        return {
          id: text(run.id),
          title: `Run ${run.ordinal}`,
          subtitle: text(`${run.status} · ${run.modelSelection.model}`),
          detail: [
            DateTime.formatIso(run.requestedAt),
            ...events.map((item) => `${item.status} · ${item.title ?? item.type}`),
          ]
            .join("\n")
            .slice(0, 2048),
        };
      }),
  };
});
