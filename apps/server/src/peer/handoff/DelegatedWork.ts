import {
  type EnvironmentId,
  GitRefName,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadHandoffBundle } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as AssetAccess from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { attachmentRelativePath, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import { filesNamedIn, type NamedFile, withPath } from "./TaskPaths.ts";

const REMOTE_REFRESH_TIMEOUT = Duration.seconds(30);

export const delegatedBranch = (workId: string) =>
  GitRefName.make(`${HandoffGit.DELEGATED_BRANCH_PREFIX}${workId}`);

export const workIdOf = (branch: string) => branch.slice(HandoffGit.DELEGATED_BRANCH_PREFIX.length);

/** A checkout here that a task sent elsewhere works in a copy of. */
export interface CopiedCheckout {
  readonly cwd: string;
  readonly branch: string | null;
}

/** A finished subagent's work as the environment it ran in offers it. */
export interface OfferedWork {
  readonly attachmentId: string;
  readonly relativeUrl: string;
  readonly tip: string;
  readonly snapshot: string;
}

/** Files outside git that go with a subagent, as uploaded. */
export interface SentFiles {
  readonly attachmentId: string;
  readonly commit: string;
}

/** Where a file sent along lies, below the folder its machine put them all in. */
export const sentFilePath = ({ path }: NamedFile, index: number) =>
  `${index}/${path.slice(path.lastIndexOf("/") + 1)}`;

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/**
 * The git work of a subagent that runs in a linked environment: its parent's commit on the way
 * there, its own commits on the way back. Uncommitted edits stay out of the first, as in a
 * local subagent's worktree, unless it gets a copy of the checkout, and are kept as a last commit
 * in the second.
 */
export class DelegatedWork extends Context.Service<
  DelegatedWork,
  {
    /**
     * Uploads the commit `cwd` is on, for `t3_delegated_work` there to check out, and what is not
     * committed yet when asked to.
     */
    readonly send: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      environmentId: EnvironmentId,
      input: { readonly cwd: string; readonly workId: string; readonly uncommitted: boolean },
    ) => Effect.Effect<typeof OrchestrationV2ThreadHandoffBundle.Type, OrchestratorMcpFailure>;
    /** Uploads `files`, for `t3_delegated_work` there to place at their `sentFilePath`. */
    readonly sendFiles: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      environmentId: EnvironmentId,
      input: { readonly files: ReadonlyArray<NamedFile>; readonly workId: string },
    ) => Effect.Effect<SentFiles, OrchestratorMcpFailure>;
    /** `TaskPaths.filesNamedIn` this machine. */
    readonly filesNamedIn: (
      task: string,
      checkout: string | undefined,
    ) => Effect.Effect<
      { readonly files: ReadonlyArray<NamedFile>; readonly said: string } | undefined
    >;
    /**
     * Downloads what a thread there offers and puts it on the work's branch in `cwd`'s
     * repository; `branch` is null when the thread added nothing to what `cwd` has.
     */
    readonly receive: (
      environmentId: EnvironmentId,
      input: {
        readonly cwd: string;
        readonly workId: string;
        readonly work: OfferedWork;
      },
    ) => Effect.Effect<
      { readonly branch: string | null; readonly uncommitted: boolean },
      OrchestratorMcpFailure
    >;
    /**
     * Whether a copy of `cwd` elsewhere, next to the branches of its remotes, holds all that `task`
     * can mean here: no commit, branch or ignored file it names stays behind.
     */
    readonly copySuffices: (cwd: string, task: string) => Effect.Effect<boolean>;
    /** The one other checkout of the same repository that `task` names, else `checkout`. */
    readonly checkoutNamedIn: (
      checkout: CopiedCheckout,
      task: string,
    ) => Effect.Effect<CopiedCheckout>;
    /**
     * Checks out here the commit a linked environment sent for its subagent, or returns the
     * checkout an earlier request for the same work made.
     */
    readonly prepare: (input: {
      readonly projectId: ProjectId;
      readonly workId: string;
      readonly bundle: typeof OrchestrationV2ThreadHandoffBundle.Type;
      readonly files?: SentFiles | undefined;
      readonly uploadOwner: string;
      readonly fenced: boolean;
    }) => Effect.Effect<
      { readonly worktreePath: string; readonly filesPath?: string },
      OrchestratorMcpFailure
    >;
    /** Removes the checkout prepared for work that no thread took, and its branch. */
    readonly discard: (input: {
      readonly projectId: ProjectId;
      readonly workId: string;
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
    /**
     * Packs what a thread here did up to the end of `runId` for the linked environment that
     * delegated it. Refused once a later run changes the same checkout.
     */
    readonly offer: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly workId: string;
      /** Who may discard the bundle once it is downloaded. */
      readonly uploadOwner: string;
    }) => Effect.Effect<OfferedWork, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/DelegatedWork") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const git = yield* HandoffGit.HandoffGit;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const signer = yield* AssetSigner.AssetSigner;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const handoffs = yield* HandoffImport.HandoffImport;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A sender that gave up on a slow preparation discards it, which has to wait for its end.
  const checkouts = yield* KeyedLock.make<string>();

  const tempDirectory = fileSystem
    .makeTempDirectoryScoped({ prefix: "t3-delegated-work-" })
    .pipe(Effect.mapError(() => failed("No temporary folder could be made for the Git bundle.")));

  const linkUrl = (environmentId: EnvironmentId) =>
    links.resolve(environmentId).pipe(
      Effect.map((link) => link.url),
      Effect.mapError((error) => failed(error.message)),
    );

  const upload = Effect.fn("DelegatedWork.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    name: string,
    packed: { readonly bundlePath: string; readonly bundleBytes: number },
  ) {
    const prepared = yield* forwarding.call(
      scope,
      AttachmentToolkit.tools.t3_attachment_prepare_upload,
      environmentId,
      {
        upload: {
          type: "file",
          name,
          mimeType: "application/x-git-bundle",
          sizeBytes: packed.bundleBytes,
        },
      },
    );
    const url = yield* linkUrl(environmentId);
    const bytes = yield* fileSystem
      .readFile(packed.bundlePath)
      .pipe(Effect.mapError(() => failed("The Git bundle could not be read.")));
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "application/x-git-bundle")),
        ),
      )
      .pipe(
        // The request error names the signed upload URL, so it is not passed on.
        Effect.mapError(() => failed("The linked environment stopped answering mid-upload.")),
      );
    if (response.status !== 204) {
      return yield* refused(
        `The linked environment refused the Git bundle (HTTP ${response.status}).`,
      );
    }
    return prepared.attachmentId;
  });

  const send: DelegatedWork["Service"]["send"] = Effect.fn("DelegatedWork.send")(function* (
    scope,
    environmentId,
    { cwd, workId, uncommitted },
  ) {
    const packed = yield* git
      .pack({ cwd, handoffId: workId, outDir: yield* tempDirectory, committedOnly: !uncommitted })
      .pipe(Effect.mapError((error) => refused(error.message)));
    return {
      attachmentId: yield* upload(scope, environmentId, `${workId}.bundle`, packed),
      branch: delegatedBranch(workId),
      tip: packed.tip,
      snapshot: packed.snapshot,
    };
  }, Effect.scoped);

  const sendFiles: DelegatedWork["Service"]["sendFiles"] = Effect.fn("DelegatedWork.sendFiles")(
    function* (scope, environmentId, { files, workId }) {
      const outDir = yield* tempDirectory;
      const folder = path.join(outDir, "files");
      const copies = files.flatMap((file, index) =>
        file.holds.map(({ from, to }) => ({
          from,
          target: path.join(folder, sentFilePath(file, index), to),
        })),
      );
      yield* Effect.forEach(copies, ({ from, target }) =>
        fileSystem
          .makeDirectory(path.dirname(target), { recursive: true })
          .pipe(Effect.andThen(fileSystem.copyFile(from, target))),
      ).pipe(Effect.mapError(() => failed("A file the task names could not be read.")));
      const packed = yield* git
        .packFolder({ folder, handoffId: workId, outDir, withIgnored: true })
        .pipe(Effect.mapError((error) => refused(error.message)));
      if (packed.files === null) return yield* refused("The files the task names hold nothing.");
      return {
        attachmentId: yield* upload(scope, environmentId, `${workId}-files.bundle`, packed.files),
        commit: packed.files.commit,
      };
    },
    Effect.scoped,
  );

  const copySuffices: DelegatedWork["Service"]["copySuffices"] = Effect.fn(
    "DelegatedWork.copySuffices",
  )(
    function* (cwd, task) {
      const run = (args: ReadonlyArray<string>, stdin?: string) =>
        driver.execute({
          operation: "DelegatedWork.copySuffices",
          cwd,
          args,
          allowNonZeroExit: stdin !== undefined,
          ...(stdin === undefined ? {} : { stdin }),
        });
      // A project in a folder of its repository would be elsewhere in the copy.
      if ((yield* run(["rev-parse", "--show-prefix"])).stdout.trim() !== "") return false;
      const named = task
        .split(`${cwd}/`)
        .slice(1)
        .flatMap((rest) => /^[^\s"'`()[\]<>,;:]+/.exec(rest)?.[0].replace(/\.+$/, "") || []);
      if (named.length > 0) {
        const ignored = yield* run(["check-ignore", "--stdin", "-z"], named.join("\0"));
        // Exits 1 when it ignores none of them.
        if (Number(ignored.exitCode) !== 1) return false;
      }
      const words = new Set(
        task
          .split(/[^\w./-]+|\.{2,}/)
          .map((word) => word.replace(/^refs\/(?:heads|remotes)\/|\.$/g, "")),
      );
      // The other clone is of `origin`, and may know no other remote.
      const remotes = (yield* run(["remote"])).stdout.split("\n").filter(Boolean);
      const elsewhere = remotes.filter((name) => name !== "origin").map((name) => `${name}/`);
      if ([...words].some((word) => elsewhere.some((prefix) => word.startsWith(prefix)))) {
        return false;
      }
      const branches = (yield* driver.listLocalBranchNames(cwd)).filter((name) => words.has(name));
      const revisions = [
        ...branches.map((name) => `refs/heads/${name}`),
        ...new Set(task.match(/\b[0-9a-f]{7,40}\b/g)),
      ];
      if (revisions.length === 0) return true;
      const left = yield* run([
        "rev-list",
        "--ignore-missing",
        "--max-count=1",
        ...revisions,
        "--not",
        "HEAD",
        "--remotes",
      ]);
      return left.stdout === "";
    },
    Effect.catch((error) =>
      Effect.logDebug("A subagent stays: its checkout could not be read", {
        reason: error.message,
      }).pipe(Effect.as(false)),
    ),
  );

  const checkoutNamedIn: DelegatedWork["Service"]["checkoutNamedIn"] = Effect.fn(
    "DelegatedWork.checkoutNamedIn",
  )(function* (checkout, task) {
    const listed = yield* driver
      .execute({
        operation: "DelegatedWork.checkoutNamedIn",
        cwd: checkout.cwd,
        args: ["worktree", "list", "--porcelain"],
      })
      .pipe(
        Effect.map(({ stdout }) => stdout),
        Effect.orElseSucceed(() => ""),
      );
    // One checkout can lie in another, whose path a path to it starts with.
    const checkouts = listed
      .split("\n\n")
      .flatMap((entry) => {
        const cwd = /^worktree (.+)$/m.exec(entry)?.[1];
        const branch = /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? null;
        return cwd === undefined ? [] : [{ cwd, branch }];
      })
      .toSorted((left, right) => right.cwd.length - left.cwd.length);
    let rest = task;
    const named = checkouts.filter(({ cwd }) => {
      const before = rest;
      rest = withPath(rest, cwd, "");
      return rest !== before && cwd !== checkout.cwd;
    });
    return named.length === 1 ? named[0]! : checkout;
  });

  const receive: DelegatedWork["Service"]["receive"] = Effect.fn("DelegatedWork.receive")(
    function* (environmentId, { cwd, workId, work }) {
      const bundlePath = path.join(yield* tempDirectory, "work.bundle");
      const url = yield* linkUrl(environmentId);
      const unanswered = () => failed("The linked environment stopped answering mid-download.");
      const response = yield* httpClient
        .get(`${url}${work.relativeUrl}`)
        .pipe(Effect.mapError(unanswered));
      if (response.status !== 200) {
        return yield* refused(`The Git bundle did not download (HTTP ${response.status}).`);
      }
      const bytes = yield* response.arrayBuffer.pipe(Effect.mapError(unanswered));
      yield* fileSystem
        .writeFile(bundlePath, new Uint8Array(bytes))
        .pipe(Effect.mapError(() => failed("The Git bundle could not be stored.")));
      const { branch, uncommitted } = yield* git
        .importBranch({
          repoRoot: cwd,
          handoffId: `${workId}-back`,
          bundlePath,
          branch: delegatedBranch(workId),
          tip: work.tip,
          snapshot: work.snapshot,
        })
        .pipe(Effect.mapError((error) => refused(error.message)));
      return { branch, uncommitted };
    },
    Effect.scoped,
  );

  const offer: DelegatedWork["Service"]["offer"] = Effect.fn("DelegatedWork.offer")(function* ({
    threadId,
    runId,
    workId,
    uploadOwner,
  }) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => failed("The thread could not be read.")));
    if (thread === null || thread.deletedAt !== null || thread.worktreePath === null)
      return yield* refused("Its thread has no checkout of its own there.");
    const refuseLaterWork = threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.mapError(() => failed("The thread's runs could not be read.")),
      Effect.flatMap(({ runs }) => {
        const run = runs.find((candidate) => candidate.id === runId);
        // Cancelled in the queue, it did nothing, and the checkout holds another run's work.
        if (run === undefined || run.startedAt === null) return refused("It never started there.");
        return runs.some((later) => later.ordinal > run.ordinal && later.startedAt !== null)
          ? refused("The thread went on with a later message, which changes the same checkout.")
          : Effect.void;
      }),
    );
    yield* refuseLaterWork;
    const packed = yield* git
      .pack({
        cwd: thread.worktreePath,
        handoffId: `${workId}-back`,
        outDir: yield* tempDirectory,
        asCommits: true,
      })
      .pipe(Effect.mapError((error) => refused(error.message)));
    yield* refuseLaterWork;
    // A pending upload: the caller discards it, and the sweep of stale ones is the backstop.
    const attachmentId = createPendingAttachmentId(".bundle");
    yield* uploadOwners.record(attachmentId, uploadOwner);
    yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
      Effect.andThen(
        fileSystem.copyFile(
          packed.bundlePath,
          path.join(
            config.attachmentsDir,
            attachmentRelativePath({
              type: "file",
              id: attachmentId,
              name: `${workId}.bundle`,
              mimeType: "application/x-git-bundle",
              sizeBytes: packed.bundleBytes,
            })!,
          ),
        ),
      ),
      Effect.mapError(() => failed("The Git bundle could not be stored.")),
    );
    const relativeUrl = yield* AssetAccess.issueAttachmentDownloadUrl({
      attachmentId,
      fileName: `${workId}.bundle`,
    }).pipe(
      Effect.provideService(AssetSigner.AssetSigner, signer),
      Effect.mapError(() => failed("The Git bundle could not be offered for download.")),
    );
    return { attachmentId, relativeUrl, tip: packed.tip, snapshot: packed.snapshot };
  }, Effect.scoped);

  const projectRoot = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError(() => failed("The project could not be read.")),
      Effect.flatMap(
        Option.match({
          onNone: () => refused("The project was not found."),
          onSome: (project) => Effect.succeed(project.workspaceRoot),
        }),
      ),
    );

  /** The checkout on the work's own branch, wherever its folder was put. */
  const checkoutOf = Effect.fn("DelegatedWork.checkoutOf")(
    function* (repoRoot: string, workId: string) {
      const candidates = yield* driver.listWorktreePaths(repoRoot, (worktree) =>
        path.basename(worktree).includes(workId),
      );
      for (const worktreePath of candidates) {
        if ((yield* driver.readCurrentBranch(worktreePath)) === delegatedBranch(workId))
          return worktreePath;
      }
      return undefined;
    },
    Effect.mapError((error) => failed(error.message)),
  );

  const prepare: DelegatedWork["Service"]["prepare"] = Effect.fn("DelegatedWork.prepare")(
    function* ({ projectId, workId, bundle, files, uploadOwner, fenced }) {
      const repoRoot = yield* projectRoot(projectId);
      const placed =
        files === undefined
          ? {}
          : { filesPath: yield* handoffs.placeFiles({ handoffId: workId, uploadOwner, files }) };
      const existing = yield* checkoutOf(repoRoot, workId);
      if (existing !== undefined) return { worktreePath: existing, ...placed };
      const prepared = yield* handoffs.applyBundle({
        projectId,
        repoRoot,
        handoffId: workId,
        fenced,
        uploadOwner,
        bundle: { ...bundle, branch: delegatedBranch(workId) },
      });
      yield* prepared.commit ?? Effect.void;
      // Storage cleanup keeps uncommitted work, which these edits are not: the parent has them.
      yield* Effect.gen(function* () {
        const operation = "DelegatedWork.prepare";
        const cwd = prepared.worktreePath;
        const index = (yield* driver.execute({ operation, cwd, args: ["write-tree"] })).stdout;
        const key = HandoffGit.copiedEditsConfigKey(delegatedBranch(workId));
        const value = `${bundle.snapshot} ${index.trim()}`;
        yield* driver.execute({ operation, cwd, args: ["config", key, value] });
      }).pipe(Effect.ignoreCause({ log: true }));
      // The bundle brings the parent's commits only. A diff against a stale `origin/main` would
      // show the work of others as the parent's.
      yield* driver.resolvePrimaryRemoteName(repoRoot).pipe(
        Effect.flatMap((remoteName) => driver.fetchRemote({ cwd: repoRoot, remoteName })),
        Effect.timeout(REMOTE_REFRESH_TIMEOUT),
        Effect.ignoreCause({ log: true }),
      );
      return { worktreePath: prepared.worktreePath, ...placed };
    },
    (effect, { workId }) => checkouts.withLock(workId, effect),
  );

  const discard: DelegatedWork["Service"]["discard"] = Effect.fn("DelegatedWork.discard")(
    function* ({ projectId, workId }) {
      const repoRoot = yield* projectRoot(projectId);
      const worktreePath = yield* checkoutOf(repoRoot, workId);
      if (worktreePath === undefined) return;
      const { threads: active, archivedThreads } = yield* threads
        .getShellSnapshot({ worktreePath })
        .pipe(Effect.mapError(() => failed("The checkout's threads could not be read.")));
      if (active.length + archivedThreads.length > 0)
        return yield* refused("A thread works in that checkout.");
      yield* driver
        .removeWorktree({ cwd: repoRoot, path: worktreePath, force: true })
        .pipe(Effect.mapError((error) => failed(error.message)));
      yield* driver
        .deleteLocalBranch({ cwd: repoRoot, refName: delegatedBranch(workId), force: true })
        .pipe(Effect.ignore);
    },
    (effect, { workId }) => checkouts.withLock(workId, effect),
  );

  return DelegatedWork.of({
    send,
    sendFiles,
    filesNamedIn: Effect.fn("DelegatedWork.filesNamedIn")(
      filesNamedIn,
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
    copySuffices,
    checkoutNamedIn,
    receive,
    prepare,
    discard,
    offer,
  });
});

export const layer = Layer.effect(DelegatedWork, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
