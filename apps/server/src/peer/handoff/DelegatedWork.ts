import {
  type EnvironmentId,
  GitRefName,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadHandoffBundle,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as AssetAccess from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { attachmentRelativePath, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffGit from "./HandoffGit.ts";

/** Branches of subagents that work in a linked environment, the same name on both sides. */
const DELEGATED_BRANCH_PREFIX = "t3code/delegated/";

export const delegatedBranch = (workId: string) =>
  GitRefName.make(`${DELEGATED_BRANCH_PREFIX}${workId}`);

export const workIdOf = (branch: string) => branch.slice(DELEGATED_BRANCH_PREFIX.length);

/** A finished subagent's work as the environment it ran in offers it. */
export interface OfferedWork {
  readonly attachmentId: string;
  readonly relativeUrl: string;
  readonly tip: string;
  readonly snapshot: string;
}

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/**
 * The git work of a subagent that runs in a linked environment: its parent's commit on the way
 * there, its own commits on the way back. Uncommitted edits stay out of the first, as in a
 * local subagent's worktree, and are kept as a last commit in the second.
 */
export class DelegatedWork extends Context.Service<
  DelegatedWork,
  {
    /** Uploads the commit `cwd` is on, for `t3_delegated_work` there to check out. */
    readonly send: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      environmentId: EnvironmentId,
      input: { readonly cwd: string; readonly workId: string },
    ) => Effect.Effect<typeof OrchestrationV2ThreadHandoffBundle.Type, OrchestratorMcpFailure>;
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
    /** Packs the work of a thread here for the linked environment that delegated it. */
    readonly offer: (input: {
      readonly cwd: string;
      readonly workId: string;
      /** Who may discard the bundle once it is downloaded. */
      readonly uploadOwner: string;
    }) => Effect.Effect<OfferedWork, OrchestratorMcpFailure>;
    /** Removes a checkout prepared here that no thread took, and its branch. */
    readonly discard: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly workId: string;
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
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

  const tempDirectory = fileSystem
    .makeTempDirectoryScoped({ prefix: "t3-delegated-work-" })
    .pipe(Effect.mapError(() => failed("No temporary folder could be made for the Git bundle.")));

  const linkUrl = (environmentId: EnvironmentId) =>
    links.resolve(environmentId).pipe(
      Effect.map((link) => link.url),
      Effect.mapError((error) => failed(error.message)),
    );

  const send: DelegatedWork["Service"]["send"] = Effect.fn("DelegatedWork.send")(function* (
    scope,
    environmentId,
    { cwd, workId },
  ) {
    const packed = yield* git
      .pack({ cwd, handoffId: workId, outDir: yield* tempDirectory, committedOnly: true })
      .pipe(Effect.mapError((error) => refused(error.message)));
    const prepared = yield* forwarding.call(
      scope,
      AttachmentToolkit.tools.t3_attachment_prepare_upload,
      environmentId,
      {
        upload: {
          type: "file",
          name: `${workId}.bundle`,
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
    return {
      attachmentId: prepared.attachmentId,
      branch: delegatedBranch(workId),
      tip: packed.tip,
      snapshot: packed.snapshot,
    };
  }, Effect.scoped);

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
    cwd,
    workId,
    uploadOwner,
  }) {
    const packed = yield* git
      .pack({ cwd, handoffId: `${workId}-back`, outDir: yield* tempDirectory })
      .pipe(Effect.mapError((error) => refused(error.message)));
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

  const discard: DelegatedWork["Service"]["discard"] = Effect.fn("DelegatedWork.discard")(
    function* ({ repoRoot, worktreePath, workId }) {
      yield* driver
        .removeWorktree({ cwd: repoRoot, path: worktreePath, force: true })
        .pipe(Effect.mapError((error) => failed(error.message)));
      yield* driver
        .deleteLocalBranch({ cwd: repoRoot, refName: delegatedBranch(workId), force: true })
        .pipe(Effect.ignore);
    },
  );

  return DelegatedWork.of({ send, receive, offer, discard });
});

export const layer = Layer.effect(DelegatedWork, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
