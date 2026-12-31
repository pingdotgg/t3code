import { textDirection } from "@t3tools/shared/textDirection";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryPath,
} from "@t3tools/client-runtime/operations/projects";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind, ScopedProjectRef } from "@t3tools/contracts/environment";
import { ProjectIgnoredFile } from "@t3tools/contracts/project";
import { type ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { type ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type CloneProtocol,
  cloneUrlForProtocol,
  cloneUrlProtocol,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ProjectCloneToasts } from "../../services/ProjectCloneToasts.ts";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiAtom from "effect/ui/UiAtom";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { ArrowRight } from "lucide";
import { msg, part, plural } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { ProjectItem } from "../../model.ts";
import { ListIgnoredFiles } from "../../queries/ListIgnoredFiles.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { environmentRouter } from "../../queries/environment.ts";
import { FilesApi } from "../../services/FilesApi.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import {
  Button,
  Checkbox,
  Dialog,
  Input,
  Label,
  LucideIcon,
  Select,
  ToggleGroup,
} from "../../ui/index.ts";
import { formatBytes } from "../settings/DataFormat.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";

// Port of apps/web/src/components/AddProjectToMachineDialog.tsx: clones a project onto another
// connected machine and brings the ignored files the user picks (copied once the clone is done).

/** Matches the server's read cap: a larger file would arrive truncated. */
const COPYABLE_FILE_MAX_BYTES = 1024 * 1024;
/** The server lists at most this many ignored files, so one pick never exceeded it. */
const COPIED_FILES_MAX_COUNT = 200;
const DEFAULT_COPIED_FILE_NAME = /^(?:\.env(?:\..+)?|\.envrc|\.dev\.vars)$/;

/**
 * A complete read decodes a leading UTF-8 BOM away; it is the only way the text can come out
 * exactly 3 bytes shorter than the bytes read, since decoding is strict.
 */
export const withDecodedBom = (read: { readonly contents: string; readonly byteLength: number }) =>
  read.byteLength - new TextEncoder().encode(read.contents).length === 3
    ? `\uFEFF${read.contents}`
    : read.contents;

/** Env files are the ignored files people almost always want on a new machine. */
const isDefaultCopiedFile = (path: string) =>
  DEFAULT_COPIED_FILE_NAME.test(path.split("/").at(-1) ?? path);

export const AddProjectTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
});
export type AddProjectTarget = typeof AddProjectTarget.Type;

/** A file read on the source machine for the copy: its contents, or why it can't be copied. */
export const CopiedFileRead = Schema.Struct({
  relativePath: Schema.String,
  contents: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type CopiedFileRead = typeof CopiedFileRead.Type;

/** A copy still running (`failures: null`), or one whose files failed until dismissed. */
export const ProjectFileCopy = Schema.Struct({
  failures: Schema.NullOr(Schema.Array(Schema.String)),
  targetLabel: Schema.String,
});
export type ProjectFileCopy = typeof ProjectFileCopy.Type;

const fileCopyAtom = Atom.family((_projectKey: string) =>
  Atom.make<ProjectFileCopy | null>(null).pipe(Atom.keepAlive),
);

/**
 * apps/web's useFileCopies: ignored-file copies still owed to a cloned project, by its scoped key.
 * They outlive the dialog and the page that opened it, so the clone's new thread holds sends until
 * the copy lands, and shows a failed copy until dismissed.
 */
export const ProjectFileCopies = UiAtom.family(fileCopyAtom, {
  name: "ProjectFileCopies",
  schema: Schema.NullOr(ProjectFileCopy),
});

export const AddProjectToMachineProps = Schema.Struct({
  project: ProjectItem,
  sourceLabel: Schema.NullOr(Schema.String),
  sourceMachine: EnvironmentMachineKind,
  /** apps/web's useAddProjectTargets for the project. */
  targets: Schema.Array(AddProjectTarget),
  /** The machine picked in the composer's submenu; null lets the dialog offer every target. */
  initialTargetId: Schema.NullOr(EnvironmentId),
  /**
   * apps/web's `onReady`: the caller uses the project as soon as it exists there, so the dialog
   * stays open until the clone finishes and its files are copied, then emits `Ready`.
   */
  waitUntilReady: Schema.optional(Schema.Boolean),
});
export type AddProjectToMachineProps = typeof AddProjectToMachineProps.Type;

export const AddProjectToMachineEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** The clone started; the picked files copy into it once it finishes (`ProjectFileCopies`). */
  StartedClone: { project: ScopedProjectRef },
  /** With `waitUntilReady`: the clone finished and its files are in place. */
  Ready: { project: ScopedProjectRef },
});
export type AddProjectToMachineEvents = typeof AddProjectToMachineEvents.Type;

const Protocol = Schema.Literals(["ssh", "https"]);

export const AddProjectToMachineMessage = UiSchema.TaggedEnum({
  PickedTarget: { value: Schema.String },
  RequestedTargetSelect: { open: Schema.Boolean },
  PickedProtocol: { protocol: Protocol },
  UpdatedPath: { value: Schema.String },
  ToggledFile: { file: ProjectIgnoredFile, checked: Schema.Boolean },
  PressedToggleShownFiles: {},
  UpdatedFileQuery: { query: Schema.String },
  ElapsedFileQueryDebounce: { query: Schema.String },
  PressedEscapeInFileQuery: {},
  Submitted: {},
  SucceededStartClone: { projectId: ProjectId },
  FailedStartClone: { message: Schema.String },
  SucceededCloneReady: { projectId: ProjectId },
  RequestedClose: {},
});
export type AddProjectToMachineMessage = typeof AddProjectToMachineMessage.Type;

const AddProjectToMachineModel = Schema.Struct({
  targetId: Schema.NullOr(EnvironmentId),
  targetSelectOpen: Schema.Boolean,
  /** Null keeps the remote's own protocol. */
  protocol: Schema.NullOr(Protocol),
  pathOverride: Schema.NullOr(Schema.String),
  /** Keyed by path with the file kept, so picks made under one search survive the next; null is the defaults. */
  selected: Schema.NullOr(Schema.Array(ProjectIgnoredFile)),
  fileQuery: Schema.String,
  /** The search sent to the server, 120 ms after typing stops (apps/web's debounce). */
  sentFileQuery: Schema.String,
  error: Schema.NullOr(Schema.String),
  /** The machines offered when the clone was submitted: one leaves the live list once it has the project. */
  submittedTargets: Schema.NullOr(Schema.Array(AddProjectTarget)),
});
type AddProjectToMachineModel = typeof AddProjectToMachineModel.Type;

/**
 * Reads the picked files on the source machine first, so the copy reflects them as they were
 * when the user asked, then starts the clone on the target (apps/web's addProjectToMachine).
 */
export class StartCloneToMachine extends Command.Service<StartCloneToMachine>()(
  "t3/AddProjectToMachineStartClone",
  {
    args: {
      source: ScopedProjectRef,
      sourceCwd: Schema.String,
      targetEnvironmentId: EnvironmentId,
      targetLabel: Schema.String,
      title: Schema.String,
      remoteUrl: Schema.String,
      destinationPath: Schema.String,
      files: Schema.Array(Schema.String),
      /** Where the project sits below its repository root, for the copied files' paths. */
      subdirectory: Schema.String,
      /** Both servers carry exact bytes; otherwise only text files copy. */
      base64: Schema.Boolean,
      /** Wait for the clone and the copies, failing when either fails (apps/web's waitUntilReady). */
      waitUntilReady: Schema.optional(Schema.Boolean),
    },
    success: AddProjectToMachineMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<FilesApi | T3Rpc.T3Rpc>();
      const cloneToasts = yield* Effect.serviceOption(ProjectCloneToasts);
      const registry = yield* AtomRegistry.AtomRegistry;
      return (input) =>
        Effect.gen(function* () {
          const reads = yield* Effect.forEach(
            input.files,
            (relativePath) =>
              route
                .effect(
                  input.source.environmentId,
                  Effect.flatMap(FilesApi, (files) =>
                    files.readFile({
                      cwd: input.sourceCwd,
                      relativePath,
                      ...(input.base64 ? { encoding: "base64" as const } : {}),
                    }),
                  ),
                )
                .pipe(
                  Effect.match({
                    onSuccess: (file): CopiedFileRead =>
                      file.truncated
                        ? { relativePath, contents: null, error: msg("Too large to copy.") }
                        : {
                            relativePath,
                            contents: input.base64 ? file.contents : withDecodedBom(file),
                            error: null,
                          },
                    onFailure: (error): CopiedFileRead => ({
                      relativePath,
                      contents: null,
                      error: failureReason(error.cause),
                    }),
                  }),
                ),
            { concurrency: "unbounded" },
          );
          // A reused project's earlier clone can still be listed when the start reply arrives.
          const earlierClones = yield* route.effect(input.targetEnvironmentId, currentClones);
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const requested = {
            environmentId: input.targetEnvironmentId,
            projectId: ProjectId.make(SecureRandom.uuidV4Unsafe()),
          };
          // apps/web's toast hold: the clone list can arrive before the start reply, and the
          // project this dialog opens shows the clone's progress itself.
          const toasts = (silenced: boolean) =>
            Option.match(cloneToasts, {
              onNone: () => Effect.void,
              onSome: (service) =>
                silenced ? service.silence(requested) : service.unsilence(requested),
            });
          yield* toasts(true);
          const started = yield* route
            .effect(
              input.targetEnvironmentId,
              Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
                Effect.flatMap((client) =>
                  client[WS_METHODS.projectCloneStart]({
                    projectId: requested.projectId,
                    title: input.title,
                    createdAt,
                    remoteUrl: input.remoteUrl,
                    destinationPath: input.destinationPath,
                  }),
                ),
              ),
            )
            .pipe(Effect.result);
          if (started._tag === "Failure") {
            yield* toasts(false);
            return AddProjectToMachineMessage.FailedStartClone({
              message: failureReason(started.failure),
            });
          }
          const { projectId, cwd } = started.success;
          const finish = (stopOnFailure: boolean) =>
            route.effect(
              input.targetEnvironmentId,
              finishClone({
                projectId,
                cwd,
                subdirectory: input.subdirectory,
                base64: input.base64,
                reads,
                earlierStart: earlierClones.find((clone) => clone.projectId === projectId)
                  ?.startedAt,
                stopOnFailure,
              }),
            );
          if (input.waitUntilReady === true) {
            const finished = yield* finish(true);
            yield* toasts(false);
            return finished._tag === "Copied" && finished.failures.length === 0
              ? AddProjectToMachineMessage.SucceededCloneReady({ projectId })
              : AddProjectToMachineMessage.FailedStartClone({
                  message:
                    finished._tag === "Copied" ? finished.failures.join("\n") : finished.message,
                });
          }
          if (Option.isSome(cloneToasts) && projectId !== requested.projectId) {
            yield* cloneToasts.value.silence({
              environmentId: input.targetEnvironmentId,
              projectId,
            });
          }
          // apps/web's `void finish()`: the copy outlives this dialog and the page that opened it.
          if (reads.length > 0) {
            const copy = fileCopyAtom(
              scopedProjectKey({ environmentId: input.targetEnvironmentId, projectId }),
            );
            registry.set(copy, { failures: null, targetLabel: input.targetLabel });
            yield* finish(false).pipe(
              Effect.tap((finished) =>
                Effect.sync(() =>
                  registry.set(
                    copy,
                    finished._tag === "Copied" && finished.failures.length > 0
                      ? { failures: finished.failures, targetLabel: input.targetLabel }
                      : null,
                  ),
                ),
              ),
              Effect.forkDetach,
            );
          }
          return AddProjectToMachineMessage.SucceededStartClone({ projectId });
        });
    }),
  );
}

const currentClones = Effect.flatMap(T3Rpc.T3Rpc, (rpc) =>
  rpc
    .follow((client) => client[WS_METHODS.subscribeProjectClones]({}))
    .pipe(
      Stream.runHead,
      Effect.map(Option.getOrElse((): ReadonlyArray<ProjectCloneSnapshot> => [])),
      Effect.orElseSucceed((): ReadonlyArray<ProjectCloneSnapshot> => []),
    ),
);

/**
 * apps/web's addProjectToMachine `finish`: waits on the target until the clone is done, then writes
 * the copied files. A failed clone settles only with `stopOnFailure`; otherwise the composer offers
 * a retry and the copy keeps waiting.
 */
export const finishClone = Effect.fn("AddProjectToMachine.finishClone")(function* (input: {
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly subdirectory: string;
  /** The reads hold exact bytes, base64-encoded. */
  readonly base64: boolean;
  readonly reads: ReadonlyArray<CopiedFileRead>;
  /** When the project's earlier clone, still listed at the start, began; it isn't this one. */
  readonly earlierStart: string | undefined;
  readonly stopOnFailure: boolean;
}) {
  const rpc = yield* T3Rpc.T3Rpc;
  const clone = yield* rpc
    .follow((client) => client[WS_METHODS.subscribeProjectClones]({}))
    .pipe(
      Stream.scan(
        () => ({ seen: false, settled: Option.none<ProjectCloneSnapshot | null>() }),
        (state, clones) => {
          const found = clones.find(
            (entry) =>
              entry.projectId === input.projectId && entry.startedAt !== input.earlierStart,
          );
          const seen = state.seen || found !== undefined;
          return {
            seen,
            settled:
              found !== undefined &&
              (found.phase === "done" || (input.stopOnFailure && found.phase !== "running"))
                ? Option.some(found)
                : found === undefined && seen
                  ? Option.some(null)
                  : Option.none(),
          };
        },
      ),
      Stream.map((state) => state.settled),
      Stream.filter(Option.isSome),
      Stream.runHead,
      Effect.map((settled) => (Option.isSome(settled) ? settled.value.value : null)),
      Effect.orElseSucceed(() => null),
    );
  if (clone?.phase !== "done") {
    return {
      _tag: "CloneFailed" as const,
      message: clone?.error ?? msg("Could not start the clone."),
    };
  }
  const files = yield* FilesApi;
  const failed = yield* Effect.forEach(input.reads, (read) => {
    const { contents } = read;
    if (contents === null) return Effect.succeed([`${read.relativePath}: ${read.error ?? ""}`]);
    const write = (cwd: string, relativePath: string) =>
      files.writeFile({
        cwd,
        relativePath,
        contents,
        ...(input.base64 ? { encoding: "base64" as const } : {}),
      });
    // The server writes only below a registered project's folder, which a nested project's is.
    return (
      input.subdirectory
        ? write(`${input.cwd}/${input.subdirectory}`, read.relativePath).pipe(
            // The project stays at the repository root when the clone lacks the subdirectory.
            Effect.catch((error) =>
              write(input.cwd, `${input.subdirectory}/${read.relativePath}`).pipe(
                Effect.mapError(() => error),
              ),
            ),
          )
        : write(input.cwd, read.relativePath)
    ).pipe(
      Effect.as([]),
      Effect.catch((error) =>
        Effect.succeed([`${read.relativePath}: ${failureReason(error.cause)}`]),
      ),
    );
  });
  return { _tag: "Copied" as const, failures: failed.flat() };
});

/**
 * A project can be rooted below its repository's top folder. The clone lands at the top, and the
 * copied files land in the project's own folder below it.
 */
const projectSubdirectory = (repositoryRoot: string | undefined, workspaceRoot: string) => {
  if (!repositoryRoot) return "";
  const prefix = repositoryRoot.replace(/[\\/]+$/, "");
  const rest = workspaceRoot.slice(prefix.length);
  return workspaceRoot.startsWith(prefix) && /^[\\/]/.test(rest)
    ? rest.slice(1).replaceAll("\\", "/")
    : "";
};

const defaultSelection = (files: ReadonlyArray<ProjectIgnoredFile>) =>
  files.filter(
    (file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES && isDefaultCopiedFile(file.path),
  );

const sourceUrlOf = (project: ProjectItem) =>
  // An environment on an older version reports the remote URL as configured, login included.
  withoutRemoteUrlCredentials(
    project.repositoryIdentity?.origin?.remoteUrl ??
      project.repositoryIdentity?.locator.remoteUrl ??
      "",
  );

const targetsOf = (model: AddProjectToMachineModel, props: AddProjectToMachineProps) =>
  model.submittedTargets ?? props.targets;

const targetOf = (model: AddProjectToMachineModel, props: AddProjectToMachineProps) => {
  const targets = targetsOf(model, props);
  return targets.find((target) => target.environmentId === model.targetId) ?? targets[0] ?? null;
};

const capabilitiesOf = (config: AsyncResult.AsyncResult<ServerConfig, unknown>) =>
  Option.getOrUndefined(AsyncResult.value(config))?.environment.capabilities;

/** Whether the source machine lists its ignored files, and filters them by a search. */
const fileListingOf = (queries: {
  readonly sourceConfig: AsyncResult.AsyncResult<ServerConfig, unknown>;
}) => {
  const capabilities = capabilitiesOf(queries.sourceConfig);
  const canListFiles = capabilities?.ignoredFileListing === true;
  return {
    canListFiles,
    canSearchFiles: canListFiles && capabilities?.ignoredFileSearch === true,
  };
};

const remoteUrlOf = (model: AddProjectToMachineModel, sourceUrl: string) => {
  const protocol: CloneProtocol | null = model.protocol ?? cloneUrlProtocol(sourceUrl);
  return (protocol === null ? null : cloneUrlForProtocol(sourceUrl, protocol)) ?? sourceUrl;
};

/** Mount it while the dialog is asked for; it always draws open. */
export const AddProjectToMachineDialog = Html.component({
  name: "AddProjectToMachineDialog",
  props: AddProjectToMachineProps,
  model: AddProjectToMachineModel,
  message: AddProjectToMachineMessage,
  events: AddProjectToMachineEvents,
  reads: { i18n: I18n },
  queries: {
    sourceConfig: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.project.environmentId }),
      restore: false,
    },
    targetConfig: {
      query: LiveServerConfig,
      args: ({ model, props }) => {
        const target = targetOf(model, props);
        return target === null ? undefined : { environmentId: target.environmentId };
      },
      restore: false,
      dropPrevious: true,
    },
    allFiles: {
      query: ListIgnoredFiles,
      args: ({ props, queries }) =>
        fileListingOf(queries).canListFiles
          ? { environmentId: props.project.environmentId, cwd: props.project.workspaceRoot }
          : undefined,
      restore: false,
    },
    searchedFiles: {
      query: ListIgnoredFiles,
      args: ({ model, props, queries }) =>
        fileListingOf(queries).canSearchFiles && model.sentFileQuery.length > 0
          ? {
              environmentId: props.project.environmentId,
              cwd: props.project.workspaceRoot,
              query: model.sentFileQuery,
            }
          : undefined,
      restore: false,
    },
  },
}).make({
  init: ($) => ({
    targetId: $.props.initialTargetId,
    targetSelectOpen: false,
    protocol: null,
    pathOverride: null,
    selected: null,
    fileQuery: "",
    sentFileQuery: "",
    error: null,
    submittedTargets: null,
  }),
  update: {
    PickedTarget: ($, { value }) => {
      const target = targetsOf($.model, $.props).find(
        (candidate) => candidate.environmentId === value,
      );
      return target === undefined
        ? $.evolve({ targetSelectOpen: false })
        : $.evolve({ targetId: target.environmentId, targetSelectOpen: false, error: null });
    },
    RequestedTargetSelect: ($, { open }) => $.evolve({ targetSelectOpen: open }),
    PickedProtocol: ($, { protocol }) => $.evolve({ protocol, error: null }),
    UpdatedPath: ($, { value }) => {
      const current = $.model.pathOverride ?? defaultPathOf($.props, $.queries);
      return $.evolve({ pathOverride: resolvePastedPath(current, value), error: null });
    },
    ToggledFile: ($, { file, checked }) => {
      const selected = selectedFilesOf($.model, $.queries);
      if (!checked) return $.evolve({ selected: selected.filter((f) => f.path !== file.path) });
      if (selected.length >= COPIED_FILES_MAX_COUNT) return $.model;
      return $.evolve({ selected: [...selected.filter((f) => f.path !== file.path), file] });
    },
    PressedToggleShownFiles: ($) => {
      const selected = selectedFilesOf($.model, $.queries);
      const copyable = shownFilesOf($.model, $.queries).files.filter(
        (file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES,
      );
      const allSelected = copyable.every((file) => selected.some((f) => f.path === file.path));
      if (allSelected) {
        return $.evolve({
          selected: selected.filter((f) => !copyable.some((file) => file.path === f.path)),
        });
      }
      const next = [...selected];
      for (const file of copyable) {
        if (next.length >= COPIED_FILES_MAX_COUNT) break;
        if (!next.some((f) => f.path === file.path)) next.push(file);
      }
      return $.evolve({ selected: next });
    },
    UpdatedFileQuery: ($, { query }) => $.evolve({ fileQuery: query }),
    ElapsedFileQueryDebounce: ($, { query }) =>
      query === $.model.fileQuery.trim() ? $.evolve({ sentFileQuery: query }) : $.model,
    PressedEscapeInFileQuery: ($) => $.evolve({ fileQuery: "", sentFileQuery: "" }),
    Submitted: ($) => {
      const target = targetOf($.model, $.props);
      if (target === null) return $.model;
      const destinationPath = ($.model.pathOverride ?? defaultPathOf($.props, $.queries)).trim();
      if (destinationPath.length === 0) {
        return $.evolve({ error: msg("Choose a folder on the other machine.") });
      }
      const project = $.props.project;
      const files = selectedFilesOf($.model, $.queries);
      // The defaults follow live machine and file lists, so a retry could pick others.
      return $.evolve({
        error: null,
        submittedTargets: targetsOf($.model, $.props),
        targetId: target.environmentId,
        selected: files,
      }).run(
        StartCloneToMachine.make({
          source: { environmentId: project.environmentId, projectId: project.id },
          sourceCwd: project.workspaceRoot,
          targetEnvironmentId: target.environmentId,
          title: project.title,
          remoteUrl: remoteUrlOf($.model, sourceUrlOf(project)),
          destinationPath,
          targetLabel: target.label,
          files: files.map((file) => file.path),
          subdirectory: projectSubdirectory(
            project.repositoryIdentity?.rootPath,
            project.workspaceRoot,
          ),
          base64:
            capabilitiesOf($.queries.sourceConfig)?.base64FileTransfer === true &&
            capabilitiesOf($.queries.targetConfig)?.base64FileTransfer === true,
          ...($.props.waitUntilReady === true ? { waitUntilReady: true } : {}),
        }),
      );
    },
    SucceededCloneReady: ($, { projectId }) => {
      const target = targetOf($.model, $.props);
      return target === null
        ? $.emit(AddProjectToMachineEvents.Closed())
        : $.emit(
            AddProjectToMachineEvents.Ready({
              project: { environmentId: target.environmentId, projectId },
            }),
          );
    },
    SucceededStartClone: ($, { projectId }) => {
      const target = targetOf($.model, $.props);
      return target === null
        ? $.emit(AddProjectToMachineEvents.Closed())
        : $.emit(
            AddProjectToMachineEvents.StartedClone({
              project: { environmentId: target.environmentId, projectId },
            }),
          );
    },
    FailedStartClone: ($, { message }) =>
      $.evolve({
        error: message.length > 0 ? message : msg("Could not start the clone."),
        submittedTargets: null,
      }),
    RequestedClose: ($) => $.emit(AddProjectToMachineEvents.Closed()),
  },
  subscriptions: ({ model }) => {
    const query = model.fileQuery.trim();
    return [
      query !== model.sentFileQuery &&
        Subscription.make("file-query-debounce", query, () =>
          Stream.fromEffect(
            Effect.sleep("120 millis").pipe(
              Effect.as(AddProjectToMachineMessage.ElapsedFileQueryDebounce({ query })),
            ),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const project = h.props.project;
    const target = targetOf(model, h.props);
    const targets = targetsOf(model, h.props);
    const sourceUrl = sourceUrlOf(project);
    const sshUrl = cloneUrlForProtocol(sourceUrl, "ssh");
    const httpsUrl = cloneUrlForProtocol(sourceUrl, "https");
    const protocol = model.protocol ?? cloneUrlProtocol(sourceUrl);
    const remoteUrl = remoteUrlOf(model, sourceUrl);
    const destinationPath = model.pathOverride ?? defaultPathOf(h.props, h.queries);
    const { canListFiles, canSearchFiles } = fileListingOf(h.queries);
    const allFiles = Option.getOrNull(AsyncResult.value(h.queries.allFiles));
    const shown = shownFilesOf(model, h.queries);
    const files = shown.files;
    const selected = selectedFilesOf(model, h.queries);
    const isSelected = (file: ProjectIgnoredFile) => selected.some((f) => f.path === file.path);
    const copyable = files.filter((file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES);
    const allCopyableSelected = copyable.every(isSelected);
    const atSelectionLimit = selected.length >= COPIED_FILES_MAX_COUNT;
    const selectedBytes = selected.reduce((total, file) => total + file.byteLength, 0);
    const submitting = h.isRunning(StartCloneToMachine);
    // apps/web: what was submitted stays fixed while the clone starts.
    const locked = model.submittedTargets !== null;
    // Submitting before the file list loads would silently skip the default .env copies.
    const unavailable =
      target === null || (canListFiles && AsyncResult.isInitial(h.queries.allFiles));
    const truncated = allFiles?.truncated === true;

    const machineLabel = (kind: EnvironmentMachineKind, label: string, size: number) =>
      h.span
        .class("flex min-w-0 items-center gap-1.5 text-sm font-medium")
        .children(
          MachineIcon(h, kind, size),
          h.span.class("truncate").attr("dir", textDirection(label)).children(label),
        );
    const pathLine = (path: string) =>
      h.span
        .attr("title", path)
        .class("flex min-w-0 truncate font-mono text-xs text-muted-foreground")
        .children(path);

    const targetControl =
      targets.length > 1 && target !== null
        ? Select.Root(h, {
            key: "add-project-target",
            props: {
              open: model.targetSelectOpen,
              items: targets.map((t) => ({ value: t.environmentId, label: t.label })),
              value: target.environmentId,
              disabled: locked,
            },
            onEmit: Select.events(h, {
              onOpen: () => AddProjectToMachineMessage.RequestedTargetSelect({ open: true }),
              onClose: () => AddProjectToMachineMessage.RequestedTargetSelect({ open: false }),
              onPick: (value) => AddProjectToMachineMessage.PickedTarget({ value }),
            }),
            view: (select) =>
              h.div.class("contents").children(
                Select.Trigger(h, select, {
                  size: "sm",
                  icon: MachineIcon(h, target.machine, 14),
                }).attr("aria-label", m(msg("Machine to add the project to"))),
                Select.Content(h, select, {
                  children: targets.map((t) =>
                    Select.Item(h, select, {
                      value: t.environmentId,
                      label: t.label,
                      icon: MachineIcon(h, t.machine, 12),
                    }).key(t.environmentId),
                  ),
                }),
              ),
          })
        : target === null
          ? h.span
              .class("flex min-w-0 items-center gap-1.5 text-sm font-medium")
              .children(h.span.class("truncate").children(m(msg("No machine available"))))
          : machineLabel(target.machine, target.label, 14);

    const protocolToggle =
      sshUrl !== null &&
      httpsUrl !== null &&
      ToggleGroup.Root(h, {
        key: "add-project-protocol",
        props: {
          value: protocol === null ? [] : [protocol],
          items: [{ value: "ssh" }, { value: "https" }],
          disabled: locked,
        },
        onEmit: ({ value }) => {
          const next = value[value.length - 1];
          return next === "ssh" || next === "https"
            ? AddProjectToMachineMessage.PickedProtocol({ protocol: next })
            : undefined;
        },
        view: (toggleGroup) =>
          ToggleGroup.List(h, toggleGroup)
            .attr("aria-label", m(msg("Clone protocol")))
            .children(
              ToggleGroup.Item(h, toggleGroup, { value: "ssh" }).children("SSH"),
              ToggleGroup.Item(h, toggleGroup, { value: "https" }).children("HTTPS"),
            ),
      });

    const fileRow = (file: ProjectIgnoredFile) => {
      const tooLarge = file.byteLength > COPYABLE_FILE_MAX_BYTES;
      const checked = isSelected(file);
      return h.label
        .key(file.path)
        .class(
          "flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm not-last:border-b has-disabled:cursor-not-allowed has-disabled:opacity-64",
        )
        .children(
          Checkbox(h, {
            key: `file:${file.path}`,
            checked,
            disabled: locked || tooLarge || (atSelectionLimit && !checked),
            label: file.path,
            onCheckedChange: (next) =>
              AddProjectToMachineMessage.ToggledFile({ file, checked: next }),
          }),
          h.span.class("min-w-0 flex-1 truncate font-mono text-xs").children(file.path),
          h.span
            .class("shrink-0 text-xs text-muted-foreground tabular-nums")
            .children(tooLarge ? m(msg("Over 1 MB")) : formatBytes(file.byteLength)),
        );
    };

    const filesSection =
      canListFiles &&
      h.div.class("flex flex-col gap-1.5").children(
        h.div.class("flex items-center gap-2").children(
          Label(h)
            .class("flex-1")
            .children(m(msg("Copy ignored files"))),
          copyable.length > 0 &&
            h.span
              .class("text-xs text-muted-foreground")
              .children(
                m(
                  msg`${{ selected: selected.length }} of ${{ total: allFiles?.files.length ?? 0 }}`,
                ),
                selectedBytes > 0 ? ` · ${formatBytes(selectedBytes)}` : "",
              ),
          copyable.length > 0 &&
            Button(h, {
              variant: "ghost",
              size: "xs",
              disabled: locked,
              onPress: AddProjectToMachineMessage.PressedToggleShownFiles(),
            }).children(
              allCopyableSelected
                ? m(msg({ context: "select no files" })`None`)
                : m(msg({ context: "select all files" })`All`),
            ),
        ),
        canSearchFiles &&
          (truncated || model.fileQuery.length > 0) &&
          Input(h, {
            value: model.fileQuery,
            size: "sm",
            onUpdate: (query) => AddProjectToMachineMessage.UpdatedFileQuery({ query }),
          })
            .attr("type", "text")
            .attr("dir", "ltr")
            .attr("role", "searchbox")
            .attr("enterkeyhint", "search")
            .attr("aria-label", m(msg("Search ignored files")))
            .attr("placeholder", m(msg("Search ignored files")))
            .attr("maxlength", "256")
            .attr("spellcheck", "false")
            .attr("autocomplete", "off")
            // Owned by no form, so Enter doesn't submit the clone. Native search inputs would
            // clear on Escape even mid-composition, hence a text input.
            .attr("form", "add-project-to-machine-file-search")
            .on(
              "keydown",
              ({ key, composing, repeat }) =>
                key === "Escape" && !composing && (model.fileQuery.length > 0 || repeat)
                  ? AddProjectToMachineMessage.PressedEscapeInFileQuery()
                  : undefined,
              { preventDefault: true },
            ),
        shown.error
          ? h.p
              .key("ignored-files-error")
              .attr("role", "alert")
              .class("text-xs text-destructive-foreground")
              .children(shown.error)
          : files.length === 0
            ? h.p
                .class("text-xs text-muted-foreground")
                .children(
                  shown.loading
                    ? m(msg("Finding ignored files…"))
                    : shown.searching
                      ? m(msg("No ignored files match."))
                      : m(msg("No ignored files to copy.")),
                )
            : h.div
                .class("max-h-52 overflow-y-auto rounded-md border")
                .children(files.map(fileRow)),
        truncated &&
          h.p.class("text-xs text-muted-foreground").children(
            canSearchFiles
              ? m(
                  msg`${plural(
                    { count: files.length },
                    {
                      one: part`Showing the first ${{ count: files.length }} files. Search to find the rest.`,
                      other: part`Showing the first ${{ count: files.length }} files. Search to find the rest.`,
                    },
                  )}`,
                )
              : m(
                  msg`${plural(
                    { count: files.length },
                    {
                      one: part`Showing the first ${{ count: files.length }} files.`,
                      other: part`Showing the first ${{ count: files.length }} files.`,
                    },
                  )}`,
                ),
          ),
        h.p
          .class("text-xs text-muted-foreground")
          .children(
            m(
              msg(
                "Files are copied after the clone finishes. Folders git ignores whole, like node_modules, are left out.",
              ),
            ),
          ),
      );

    return Dialog.Root(h, {
      key: "add-project-to-machine",
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => AddProjectToMachineMessage.RequestedClose() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          size: "xl",
          resolve: m,
          children: [
            h.form
              .class("flex min-h-0 flex-col")
              .on("submit", () => AddProjectToMachineMessage.Submitted(), { preventDefault: true })
              .children(
                Dialog.Header(h).children(
                  Dialog.Title(h, dialog).children(m(msg("Add to another machine"))),
                  Dialog.Description(h, dialog).children(
                    m(
                      msg`Clone ${{ name: project.repositoryIdentity?.displayName ?? project.title }} and bring the local files git does not track.`,
                    ),
                  ),
                ),
                Dialog.Panel(h).children(
                  h.div
                    .class("grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3")
                    .children(
                      h.div
                        .class("flex min-w-0 flex-col gap-1")
                        .children(
                          machineLabel(
                            h.props.sourceMachine,
                            h.props.sourceLabel ?? m(msg("This machine")),
                            14,
                          ),
                          pathLine(project.workspaceRoot),
                        ),
                      h.div
                        .class(
                          "flex w-28 flex-col items-center gap-0.5 text-xs text-muted-foreground",
                        )
                        .children(
                          // oxlint-disable-next-line t3code/no-untranslated-copy -- git command name
                          h.span.children("git clone"),
                          h.span
                            .class("flex w-full items-center")
                            .children(
                              h.span.class("h-px flex-1 bg-border"),
                              LucideIcon(h, ArrowRight, { size: 14 }).attr(
                                "class",
                                "-ms-1 size-3.5",
                              ),
                            ),
                          h.span.children(
                            selected.length === 0
                              ? m(msg("no files"))
                              : m(
                                  msg`${plural(
                                    { count: selected.length },
                                    {
                                      one: part`+ ${{ count: selected.length }} file`,
                                      other: part`+ ${{ count: selected.length }} files`,
                                    },
                                  )}`,
                                ),
                          ),
                        ),
                      h.div
                        .class("flex min-w-0 flex-col gap-1")
                        .children(targetControl, pathLine(destinationPath)),
                    ),
                  h.div
                    .class("flex flex-col gap-1.5")
                    .children(
                      Label(h).children(m(msg("Clone over"))),
                      protocolToggle,
                      h.span
                        .class("truncate font-mono text-xs text-muted-foreground")
                        .children(remoteUrl),
                    ),
                  h.div.class("flex flex-col gap-1.5").children(
                    Label(h)
                      .attr("for", "add-project-to-machine-path")
                      .children(
                        target === null
                          ? m(msg("Folder on the other machine"))
                          : m(msg`Folder on ${{ machine: target.label }}`),
                      ),
                    Input(h, {
                      value: destinationPath,
                      onUpdate: (value) => AddProjectToMachineMessage.UpdatedPath({ value }),
                    })
                      .attr("id", "add-project-to-machine-path")
                      .attr("readonly", locked ? "" : undefined)
                      .attr("dir", "ltr")
                      .attr("spellcheck", "false")
                      .attr("autocomplete", "off"),
                  ),
                  filesSection,
                  model.error !== null &&
                    h.p
                      .attr("role", "alert")
                      .class("text-sm text-destructive-foreground")
                      .children(m(model.error)),
                ),
                Dialog.Footer(h).children(
                  Button(h, {
                    variant: "outline",
                    onPress: AddProjectToMachineMessage.RequestedClose(),
                  }).children(m(msg("Cancel"))),
                  Button(h, { type: "submit", disabled: unavailable || submitting }).children(
                    submitting
                      ? m(msg("Starting…"))
                      : target === null
                        ? m(msg("Clone to machine"))
                        : m(msg`Clone to ${{ machine: target.label }}`),
                  ),
                ),
              ),
          ],
        }),
    });
  },
});

interface FileQueries {
  readonly allFiles: AsyncResult.AsyncResult<
    { readonly files: ReadonlyArray<ProjectIgnoredFile>; readonly truncated: boolean },
    { readonly cause: unknown }
  >;
  readonly searchedFiles: AsyncResult.AsyncResult<
    { readonly files: ReadonlyArray<ProjectIgnoredFile>; readonly truncated: boolean },
    { readonly cause: unknown }
  >;
}

/** The listed files: a search's while one is sent, else the whole list. */
function shownFilesOf(model: AddProjectToMachineModel, queries: FileQueries) {
  const searching = model.sentFileQuery.length > 0 && !AsyncResult.isInitial(queries.searchedFiles);
  const result = searching ? queries.searchedFiles : queries.allFiles;
  return {
    searching,
    loading: !AsyncResult.isSuccess(result),
    files: Option.getOrUndefined(AsyncResult.value(result))?.files ?? [],
    error: AsyncResult.isFailure(result)
      ? Option.match(AsyncResult.error(result), {
          onNone: () => null,
          onSome: (error) => failureReason(error.cause),
        })
      : null,
  };
}

function selectedFilesOf(
  model: AddProjectToMachineModel,
  queries: FileQueries,
): ReadonlyArray<ProjectIgnoredFile> {
  return (
    model.selected ??
    defaultSelection(Option.getOrUndefined(AsyncResult.value(queries.allFiles))?.files ?? [])
  );
}

function defaultPathOf(
  props: AddProjectToMachineProps,
  queries: { readonly targetConfig: AsyncResult.AsyncResult<ServerConfig, unknown> },
) {
  const settings = Option.getOrUndefined(AsyncResult.value(queries.targetConfig))?.settings;
  return getCloneDestinationPath(
    getAddProjectInitialQuery(settings?.addProjectBaseDirectory),
    getCloneDirectoryPath(sourceUrlOf(props.project), settings?.ghqCloneLayout === true),
  );
}
