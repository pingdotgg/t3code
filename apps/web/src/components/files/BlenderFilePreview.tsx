import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  BLENDER_RENDER_TIMEOUT_SECONDS,
  BlenderRequestError,
  EnvironmentAuthorizationError,
  formatBlenderEngineName,
  isBlenderJobTerminal,
  type BlenderJob,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { formatModelTriangles } from "@t3tools/client-runtime/model-preview/format";
import type { ModelSummary } from "@t3tools/client-runtime/model-preview/load";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT } from "gt-react";
import { ApertureIcon, BoxIcon, RefreshCwIcon, SendIcon, XIcon } from "lucide-react";
import {
  lazy,
  Suspense,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useAssetUrlCreator, useAssetUrlState } from "~/assets/assetUrls";
import { readComposerImageBytes } from "~/components/chat/composerAttachmentFiles";
import { Button } from "~/components/ui/button";
import { Toggle } from "~/components/ui/toggle";
import { useLiveRefresh, LIVE_REFRESH_MIN_INTERVAL_MS } from "~/hooks/useLiveRefresh";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { formatBytes } from "~/lib/formatBytes";
import { dataUrlToFile, readFileAsDataUrl } from "~/lib/imageCompression";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceUnavailable,
} from "./fileSurfaceChrome";
import { ModelNotesTargetContext } from "./modelNotes";
import { ViewerDock } from "./ViewerDock";

const ModelViewer = lazy(() => import("./ModelViewer"));
const isBlenderRequestError = Schema.is(BlenderRequestError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
/** Match the model viewer's phone layout and its narrower layout beside a file tree. */
const COMPACT_MAX_WIDTH = 480;
/** Below this, as in the web's phone-width panel, a running render's dock cannot also name
 * Camera Render. */
const TIGHT_MAX_WIDTH = 380;
const NARROW_MAX_WIDTH = 340;

type Gt = ReturnType<typeof useGT>;

/** `14 objects · 31.2k tris · Cycles`, leaving out what is not known yet. */
function sceneStatsLabel(
  scene: { readonly objectCount: number; readonly renderEngine: string } | undefined,
  summary: ModelSummary | null,
  gt: Gt,
  locale: string | undefined,
) {
  const parts = [
    ...(scene
      ? [
          gt`${plural(
            { count: scene.objectCount },
            {
              one: part`${{ count: scene.objectCount }} object`,
              other: part`${{ count: scene.objectCount }} objects`,
            },
          )}`,
        ]
      : []),
    ...(summary
      ? [gt`${{ triangles: formatModelTriangles(summary.triangles, locale) }} tris`]
      : []),
    ...(scene ? [formatBlenderEngineName(scene.renderEngine)] : []),
  ];
  return parts.join(" · ");
}

/** Width of the preview's own box, so its docks fold like the model viewer's. */
function useCompact() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folds the dock to the phone layout when the preview's width crosses the threshold
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeResize(element, (entries) => {
      const entry = entries.at(-1);
      if (entry) setWidth(entry.contentRect.width);
    });
  }, []);
  return {
    ref,
    compact: width !== null && width < COMPACT_MAX_WIDTH,
    tight: width !== null && width < TIGHT_MAX_WIDTH,
    // Narrower than a phone, as beside an open file tree, the dock has no room for the switch.
    narrow: width !== null && width < NARROW_MAX_WIDTH,
  };
}

/**
 * Workspace `.blend` preview: cached GLB viewport plus on-demand Camera Render when enabled,
 * or the file's dimmed saved thumbnail with an inline enable dock when off.
 */
export function BlenderFilePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  /** Relative to the workspace root. */
  readonly path: string;
  readonly name: string;
  /** A thread that has not started yet has no workspace on the environment to run Blender in. */
  readonly draft: boolean;
  readonly workspaceMutationId: string | null;
  readonly actionsTarget: HTMLElement | null | undefined;
}) {
  const gt = useGT();
  const environment = useEnvironment(props.environmentId);
  const enabled = environment?.serverConfig?.settings.blender.enabled ?? null;
  if (props.draft) {
    return (
      <FileSurfaceUnavailable
        message={gt`Blender previews open once this thread has started. Send a message, then open the file again.`}
      />
    );
  }
  if (enabled === null) return <FileSurfaceLoading />;
  return enabled ? (
    <BlenderScene {...props} />
  ) : (
    <BlenderDisabled {...props} environmentLabel={environment?.label ?? ""} />
  );
}

function BlenderDisabled(
  props: Parameters<typeof BlenderFilePreview>[0] & { readonly environmentLabel: string },
) {
  const gt = useGT();
  const { ref, compact } = useCompact();
  const input = { threadId: props.threadRef.threadId, path: props.path };
  const file = useEnvironmentQuery(
    serverEnvironment.blenderSceneFile({ environmentId: props.environmentId, input }),
  );
  const thumbnail = useAssetUrlState(
    props.environmentId,
    file.data?.thumbnail ? { _tag: "blender-thumbnail", ...input } : null,
    props.workspaceMutationId,
  );
  const canEnable = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [enabling, setEnabling] = useState(false);
  const enable = async () => {
    setEnabling(true);
    await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { blender: { enabled: true } } },
    }).finally(() => setEnabling(false));
  };
  const environment = props.environmentLabel;
  const offText = gt`Blender previews are off on ${{ environment }}`;
  const settingsLink = (
    <Link
      to="/settings/labs"
      hash="blender"
      className={cn(
        "inline-flex items-center justify-center font-medium whitespace-nowrap text-muted-foreground hover:text-foreground",
        compact
          ? "h-10 min-w-0 shrink grow basis-32 rounded-lg bg-input px-2 text-sm"
          : "h-7 px-2 text-xs",
      )}
    >
      <span className="truncate">
        {gt({ context: "link to the Labs page of Settings" })`Settings → Labs`}
      </span>
    </Link>
  );
  const enableButton = (
    <Button
      variant="default"
      size="dock"
      className={compact ? "min-w-0 shrink grow basis-32" : undefined}
      disabled={!canEnable || enabling}
      title={
        canEnable
          ? undefined
          : gt`This connection lacks permission to change settings on ${{ environment }}.`
      }
      onClick={() => void enable()}
    >
      <span className="truncate">
        {compact ? gt`Enable previews` : gt`Enable Blender previews`}
      </span>
    </Button>
  );
  return (
    <div ref={ref} className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {file.data && props.actionsTarget
        ? createPortal(
            <span className="ml-2 min-w-0 truncate px-1 text-xs text-muted-foreground">
              {formatBytes(file.data.bytes)}
            </span>,
            props.actionsTarget,
          )
        : null}
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 pb-28">
        <div
          className={cn(
            "flex aspect-video items-center justify-center overflow-hidden rounded-md border bg-card opacity-60",
            compact ? "w-[300px]" : "w-[320px]",
          )}
        >
          {thumbnail._tag === "Success" ? (
            <img
              src={thumbnail.url}
              alt={gt`Saved thumbnail of ${{ name: props.name }}`}
              className="size-full object-contain"
            />
          ) : (
            <BoxIcon aria-hidden className="size-8 text-muted-foreground/60" />
          )}
        </div>
      </div>
      {compact ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-3">
          <div
            role="toolbar"
            aria-label={gt`Blender preview controls`}
            // The phone board's 40 px, 14 px actions keep both labels whole side by side.
            className="pointer-events-auto flex w-full max-w-[366px] flex-col gap-2.5 rounded-xl border bg-popover/94 p-3 shadow-lg/5 [--dock-control:--spacing(10)] [--dock-radius:var(--radius-lg)] [--dock-text:var(--text-sm)]"
          >
            <p className="flex items-center gap-2 text-sm text-foreground">
              <BoxIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              {offText}
            </p>
            {/* Side by side, as the phone board has them, until they no longer fit. */}
            <div className="flex flex-wrap gap-2">
              {settingsLink}
              {enableButton}
            </div>
          </div>
        </div>
      ) : (
        <ViewerDock compact={false} label={gt`Blender preview controls`}>
          <p className="flex items-center gap-2 px-2 text-xs text-foreground">
            <BoxIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            {offText}
          </p>
          {settingsLink}
          {enableButton}
        </ViewerDock>
      )}
    </div>
  );
}

/** The newest answer to opening the scene; a failed reopen keeps the job shown before it. */
interface Opened {
  readonly request: number;
  readonly job: BlenderJob | undefined;
  readonly error: unknown;
}
let openRequestId = 0;
const nextOpenRequestId = () => ++openRequestId;

function requestErrorText(error: unknown, gt: Gt): string {
  if (isAuthorizationError(error)) {
    return gt`Previewing .blend files needs permission to run Blender on this environment.`;
  }
  if (!isBlenderRequestError(error)) return gt`The environment request failed.`;
  switch (error.reason) {
    case "disabled":
      return gt`Blender previews are off on this environment. Turn them on in Settings → Labs.`;
    case "unavailable":
      return gt`Blender is missing or too old on this environment. Check Settings → Labs.`;
    case "file-not-found":
      return gt`This file no longer exists.`;
    case "path-not-allowed":
      return gt`Only .blend files in this thread's workspace can be previewed.`;
    case "thread-not-found":
      return gt`This thread is no longer available.`;
    case "too-many-jobs":
      return gt`Too many Blender jobs are running. Try again when one finishes.`;
    case "job-not-found":
      return gt`That Blender job has ended.`;
  }
}

function jobFailureText(job: BlenderJob, gt: Gt): string {
  switch (job.failure?.reason) {
    case "no-camera":
      return gt`This scene has no active camera. Set one in Blender, then render again.`;
    case "timed-out":
      return job.outputs.includes("render")
        ? gt`The render took longer than ${{ minutes: BLENDER_RENDER_TIMEOUT_SECONDS / 60 }} minutes and was stopped.`
        : gt`Blender took too long to export this scene.`;
    case "spawn-failed":
      return gt`Blender did not start on this environment.`;
    default:
      return job.failure?.message ?? gt`Blender could not finish.`;
  }
}

const formatElapsed = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

function BlenderScene(props: Parameters<typeof BlenderFilePreview>[0]) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { environmentId, threadRef, path } = props;
  const threadId = threadRef.threadId;
  const notesTarget = use(ModelNotesTargetContext);
  const canRun = useAtomValue(serverEnvironment.blenderOpenScene.permissionAtom(environmentId));
  const openScene = useAtomCommand(serverEnvironment.blenderOpenScene, { reportFailure: false });
  const renderScene = useAtomCommand(serverEnvironment.blenderRenderScene, {
    reportFailure: false,
  });
  const cancelJob = useAtomCommand(serverEnvironment.blenderCancelJob, { reportFailure: false });
  const createAssetUrl = useAssetUrlCreator(environmentId);
  const { ref, compact, tight, narrow } = useCompact();
  const [opened, setOpened] = useState<Opened>({ request: 0, job: undefined, error: undefined });
  const [mode, setMode] = useState<"viewport" | "render">("viewport");
  const [renderError, setRenderError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ModelSummary | null>(null);
  const [sending, setSending] = useState(false);

  const open = async (retry: boolean) => {
    const request = nextOpenRequestId();
    const result = await openScene({
      environmentId,
      input: { threadId, path, ...(retry ? { retry } : {}) },
    }).catch((error: unknown) => AsyncResult.failure(Cause.die(error)));
    setOpened((previous) =>
      request < previous.request
        ? previous
        : AsyncResult.isSuccess(result)
          ? { request, job: result.value, error: undefined }
          : { request, job: previous.job, error: Cause.squash(result.cause) },
    );
  };
  const openAutomatically = useEffectEvent(() => void open(false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment for this file version's export on open and after each workspace change
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- state changes only when the request answers
    if (canRun) openAutomatically();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each workspace change may be a new version of the scene
  }, [canRun, environmentId, threadId, path, props.workspaceMutationId]);
  // Blender or another editor can save the file without a thread turn; an unchanged file
  // answers with the export it already has.
  useLiveRefresh(() => void open(false), {
    enabled: canRun,
    key: `blender-scene:${environmentId}:${threadId}:${path}`,
    intervalMs: LIVE_REFRESH_MIN_INTERVAL_MS,
  });

  const stream = useEnvironmentQuery(
    serverEnvironment.blenderJobs({ environmentId, input: { threadId } }),
  );
  // The server's canonical path once it answers; aliases of the file match from then on.
  const sceneInput = opened.job?.input ?? path;
  const sceneJobs = stream.data?.filter((job) => job.input === sceneInput) ?? [];
  const exports = sceneJobs.filter((job) => job.outputs.includes("preview"));
  const renders = sceneJobs.filter((job) => job.outputs.includes("render"));
  const liveOpened = exports.find((job) => job.id === opened.job?.id) ?? opened.job;
  const tracked = liveOpened?.cancelledBy === "replaced" ? (exports[0] ?? liveOpened) : liveOpened;
  const currentPreview = exports.find((job) => job.result?.preview?.current);
  const updating = exports.some((job) => !isBlenderJobTerminal(job));
  const previewAsset = useAssetUrlState(
    environmentId,
    currentPreview?.result?.preview
      ? {
          _tag: "blender-output",
          threadId,
          jobId: currentPreview.id,
          output: "preview",
          revision: currentPreview.result.preview.revision,
        }
      : null,
  );
  // Each export or published revision loads once: a re-signed URL must not reload the scene.
  const previewKey = currentPreview?.result?.preview
    ? `${currentPreview.id}:${currentPreview.result.preview.revision}`
    : null;
  const [preview, setPreview] = useState<{ readonly key: string; readonly url: string } | null>(
    null,
  );
  if (previewAsset._tag === "Success" && previewKey !== null && preview?.key !== previewKey) {
    setPreview({ key: previewKey, url: previewAsset.url });
  }
  const sceneFacts = currentPreview?.result?.scene ?? renders[0]?.result?.scene;
  const statsLabel = sceneStatsLabel(sceneFacts, summary, gt, locale);

  const exportFailure =
    opened.error !== undefined
      ? requestErrorText(opened.error, gt)
      : tracked?.status === "failed"
        ? jobFailureText(tracked, gt)
        : tracked?.status === "cancelled" && tracked.cancelledBy !== "replaced"
          ? gt`The export stopped before it finished.`
          : !canRun && stream.isSuccess && currentPreview === undefined
            ? gt`Previewing .blend files needs permission to run Blender on this environment.`
            : null;
  const retryExport = canRun ? () => void open(true) : undefined;

  const latestRender = renders[0];
  const render = async () => {
    setMode("render");
    setRenderError(null);
    const result = await renderScene({ environmentId, input: { threadId, path } });
    if (!AsyncResult.isSuccess(result)) {
      setRenderError(requestErrorText(Cause.squash(result.cause), gt));
    }
  };
  const cancel = (job: BlenderJob) =>
    void cancelJob({ environmentId, input: { threadId, jobId: job.id } });
  const sendRender = (job: BlenderJob) => {
    if (!notesTarget) return;
    setSending(true);
    void createAssetUrl({ _tag: "blender-output", threadId, jobId: job.id, output: "render" })
      .then((signed) => readRenderImage(signed?.url ?? null))
      .then(({ dataUrl, file, width, height }) => {
        const id = randomUUID();
        notesTarget.onSend(
          {
            id,
            pageUrl: path,
            pageTitle: props.name,
            // Read by the agent, so it stays English.
            comment: `Camera render of ${path}`,
            elements: [],
            regions: [],
            strokes: [],
            styleChanges: [],
            screenshot: { dataUrl, width, height, cropRect: { x: 0, y: 0, width, height } },
            createdAt: new Date().toISOString(),
          },
          {
            type: "image",
            id,
            name: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            previewUrl: dataUrl,
            file,
          },
        );
      })
      .catch(() => setRenderError(gt`The render could not be sent to the chat.`))
      .finally(() => setSending(false));
  };

  // A running render's progress and Cancel take the room Camera Render's label needs.
  const renderLabelShown =
    mode === "render" &&
    !(tight && latestRender !== undefined && !isBlenderJobTerminal(latestRender));
  const switcher = (compact: boolean) => (
    <div className="flex items-center gap-0.5 rounded-(--dock-radius) p-0.5">
      {/* The viewport's dock is full, so both modes are icons there; Camera Render names itself,
          and on wide panes names Viewport too, while it shows. */}
      <Toggle
        size={!compact && mode === "render" ? "dock-label" : "dock"}
        pressed={mode === "viewport"}
        onPressedChange={(pressed) => pressed && setMode("viewport")}
        aria-label={gt({ context: "3D view mode of a Blender scene" })`Viewport`}
      >
        <BoxIcon />
        {!compact && mode === "render"
          ? gt({ context: "3D view mode of a Blender scene" })`Viewport`
          : null}
      </Toggle>
      <Toggle
        size={renderLabelShown ? "dock-label" : "dock"}
        pressed={mode === "render"}
        onPressedChange={(pressed) => pressed && setMode("render")}
        aria-label={gt`Camera Render`}
      >
        <ApertureIcon />
        {renderLabelShown ? gt`Camera Render` : null}
      </Toggle>
    </div>
  );

  const renderView = (
    <CameraRenderView
      compact={compact}
      narrow={narrow}
      job={latestRender}
      environmentId={environmentId}
      threadId={threadId}
      name={props.name}
      error={renderError}
      canRun={canRun}
      canSend={notesTarget !== null && !sending}
      switcher={narrow ? null : switcher(compact)}
      onRender={() => void render()}
      onCancel={cancel}
      onSend={sendRender}
    />
  );

  const floatingSwitcher = narrow ? (
    <div className="absolute top-3 left-3 flex rounded-xl border bg-popover/94 p-0.75 shadow-lg/5 [--dock-control:--spacing(7.5)] [--dock-radius:calc(var(--radius-lg)+1px)] [--dock-text:13px]">
      {switcher(true)}
    </div>
  ) : null;
  const updatingPill =
    updating && preview ? (
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 flex justify-center",
          narrow ? "top-14" : "top-3",
        )}
      >
        <p
          role="status"
          className="flex h-7 items-center gap-2 rounded-xl border bg-popover/94 py-1.5 pr-3 pl-2.5 text-xs text-muted-foreground"
        >
          <RefreshCwIcon aria-hidden className="size-3.5" />
          {gt`Updating from Blender`}
        </p>
      </div>
    ) : null;

  return (
    <div ref={ref} className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {props.actionsTarget && statsLabel && (!compact || !preview)
        ? createPortal(
            <span className="ml-2 min-w-0 truncate px-1 text-xs text-muted-foreground">
              {statsLabel}
            </span>,
            props.actionsTarget,
          )
        : null}
      {preview ? (
        <Suspense fallback={<FileSurfaceLoading />}>
          <ModelViewer
            src={preview.url}
            contentRevision={preview.key}
            attachmentKey={path}
            name={props.name}
            format="glb"
            environmentId={environmentId}
            workspace={{
              path,
              resource: (companion) => ({
                _tag: "workspace-file",
                threadId,
                path: companion,
                companion: true,
              }),
            }}
            onSummary={setSummary}
            onRetry={() => setPreview(null)}
            {...(narrow ? {} : { dockLead: switcher })}
            hideDock={mode === "render"}
            formatStats={(shown) => sceneStatsLabel(sceneFacts, shown, gt, locale)}
            overlay={
              mode === "render" ? (
                <div className="absolute inset-0 flex bg-background">
                  {renderView}
                  {floatingSwitcher}
                </div>
              ) : (
                <>
                  {floatingSwitcher}
                  {updatingPill}
                  {exportFailure ? (
                    <p
                      role="alert"
                      className="absolute inset-x-3 top-3 rounded-md border bg-popover/94 px-3 py-1.5 text-center text-xs text-destructive-foreground"
                    >
                      {exportFailure}{" "}
                      {retryExport ? (
                        <button
                          type="button"
                          className="text-foreground underline"
                          onClick={retryExport}
                        >
                          {gt`Try again`}
                        </button>
                      ) : null}
                    </p>
                  ) : null}
                </>
              )
            }
          />
        </Suspense>
      ) : mode === "render" ? (
        <div className="relative flex min-h-0 flex-1">
          {renderView}
          {floatingSwitcher}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {exportFailure ? (
            <FileSurfaceFailure
              message={exportFailure}
              {...(retryExport ? { onRetry: retryExport } : {})}
            />
          ) : (
            <p role="status" className="m-auto text-xs text-muted-foreground">
              {gt`Exporting from Blender…`}
            </p>
          )}
          {narrow ? (
            floatingSwitcher
          ) : (
            <ViewerDock compact={compact} label={gt`Blender preview controls`}>
              {switcher(compact)}
            </ViewerDock>
          )}
        </div>
      )}
    </div>
  );
}

/** A finished render as an image the composer can send, decoded so the send never waits on it. */
async function readRenderImage(url: string | null) {
  if (url === null) throw new Error("The render has no signed URL.");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Render request failed (${response.status}).`);
  const dataUrl = await readFileAsDataUrl(await response.blob());
  const file = dataUrlToFile(dataUrl, `camera-render-${randomUUID()}.png`, "image/png");
  await readComposerImageBytes(file);
  return { dataUrl, file, ...(await imageSize(dataUrl)) };
}

function imageSize(dataUrl: string) {
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const image = new Image();
    image.addEventListener("load", () =>
      resolve({ width: image.naturalWidth, height: image.naturalHeight }),
    );
    image.addEventListener("error", reject);
    image.src = dataUrl;
  });
}

/** Ticks once a second while a render runs, for its elapsed time. */
function useNow(running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a running render's elapsed time follows the wall clock
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

function CameraRenderView(props: {
  readonly compact: boolean;
  /** Narrower than a phone: the switch floats elsewhere and the dock keeps only icons. */
  readonly narrow: boolean;
  readonly job: BlenderJob | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ScopedThreadRef["threadId"];
  readonly name: string;
  readonly error: string | null;
  readonly canRun: boolean;
  readonly canSend: boolean;
  readonly switcher: ReactNode;
  readonly onRender: () => void;
  readonly onCancel: (job: BlenderJob) => void;
  readonly onSend: (job: BlenderJob) => void;
}) {
  const gt = useGT();
  const { job, compact } = props;
  const running = job !== undefined && !isBlenderJobTerminal(job);
  const now = useNow(running);
  const done = job?.status === "succeeded" && job.result?.render !== undefined;
  const image = useAssetUrlState(
    props.environmentId,
    done
      ? { _tag: "blender-output", threadId: props.threadId, jobId: job.id, output: "render" }
      : null,
  );
  const progress = job?.progress ?? 0;
  const elapsed =
    job?.startedAt === undefined ? null : formatElapsed((job.finishedAt ?? now) - job.startedAt);
  const failure =
    props.error ??
    (job?.status === "failed"
      ? jobFailureText(job, gt)
      : job?.status === "cancelled"
        ? gt`The render was cancelled.`
        : null);
  const sendLabel = gt`Send render to chat`;
  const cancelLabel = gt({ context: "verb, stops a running render" })`Cancel`;
  const renderLabel =
    done || failure ? gt`Render again` : gt({ context: "verb, renders a 3D scene" })`Render`;
  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center p-6 pb-24">
      <div className="flex aspect-video max-h-full w-full max-w-[560px] items-center justify-center overflow-hidden border bg-muted/20">
        {image._tag === "Success" ? (
          <img
            src={image.url}
            alt={gt`Camera render of ${{ name: props.name }}`}
            className="size-full object-contain"
          />
        ) : (
          <p
            role={failure ? "alert" : "status"}
            className="max-w-xs px-4 text-center text-xs text-muted-foreground"
          >
            {failure ??
              (running
                ? gt`Rendering through the scene camera…`
                : gt`Render the scene's active camera with its own render engine.`)}
          </p>
        )}
      </div>
      <ViewerDock compact={compact} label={gt`Camera render controls`}>
        {props.switcher}
        {running ? (
          <>
            <div className="flex items-center gap-2 px-1.5">
              <div
                role="progressbar"
                aria-label={gt`Render progress`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(progress * 100)}
                className={cn(
                  "h-1 overflow-hidden rounded-full bg-input",
                  props.narrow ? "w-6" : compact ? "w-11" : "w-18",
                )}
              >
                <div
                  className="h-full bg-primary"
                  style={{ width: `${Math.round(progress * 100)}%` }}
                />
              </div>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {compact || elapsed === null
                  ? `${Math.round(progress * 100)}%`
                  : `${Math.round(progress * 100)}% · ${elapsed}`}
              </span>
            </div>
            <Button
              variant="outline"
              size={props.narrow ? "icon-dock" : "dock"}
              aria-label={cancelLabel}
              onClick={() => props.onCancel(job)}
            >
              {props.narrow ? <XIcon /> : cancelLabel}
            </Button>
          </>
        ) : (
          <Button
            variant={done ? "ghost" : "default"}
            size={props.narrow ? "icon-dock" : "dock"}
            aria-label={renderLabel}
            disabled={!props.canRun}
            onClick={props.onRender}
          >
            <ApertureIcon />
            {props.narrow ? null : renderLabel}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-dock"
          aria-label={sendLabel}
          title={sendLabel}
          disabled={!done || !props.canSend}
          onClick={() => done && props.onSend(job)}
        >
          <SendIcon />
        </Button>
      </ViewerDock>
    </div>
  );
}
