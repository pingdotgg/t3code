import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  BLENDER_ANIMATION_MAX_FRAMES,
  BLENDER_ANIMATION_TIMEOUT_SECONDS,
  BLENDER_RENDER_TIMEOUT_SECONDS,
  BlenderRequestError,
  EnvironmentAuthorizationError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  formatBlenderEngineName,
  isBlenderJobTerminal,
  type BlenderJob,
  type BlenderRenderOutput,
  type BlenderSceneAnimation,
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
import {
  ApertureIcon,
  BoxIcon,
  FilmIcon,
  ImageIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  RepeatIcon,
  RotateCwIcon,
  SendIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useAssetUrlCreator, useAssetUrlState } from "~/assets/assetUrls";
import type { AttachPreviewFile } from "~/components/media/mediaContent";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle } from "~/components/ui/toggle";
import { useLiveRefresh, LIVE_REFRESH_MIN_INTERVAL_MS } from "~/hooks/useLiveRefresh";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { formatBytes } from "~/lib/formatBytes";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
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
import { ViewerDock, ViewerDockBar } from "./ViewerDock";

const ModelViewer = lazy(() => import("./ModelViewer"));
const isBlenderRequestError = Schema.is(BlenderRequestError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
/** Match the model viewer's single breakpoint where the right dock drops text labels. */
const COMPACT_MAX_WIDTH = 420;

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

/** Width of the preview's own box, so its docks fold at the same threshold as the model viewer. */
function useCompact() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folds the dock to compact layout when the preview's width crosses the threshold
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
  };
}

/**
 * Workspace `.blend` preview: cached GLB viewport plus on-demand Camera Render (still or
 * animation) when enabled, or the file's dimmed saved thumbnail with an inline enable dock when off.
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
  readonly onAttachFile?: AttachPreviewFile | undefined;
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
    case "too-many-frames":
      return gt`This animation exceeds the ${{ max: BLENDER_ANIMATION_MAX_FRAMES }}-frame preview limit.`;
    case "timed-out":
      return job.outputs.includes("animation")
        ? gt`The animation render took longer than ${{ minutes: BLENDER_ANIMATION_TIMEOUT_SECONDS / 60 }} minutes and was stopped.`
        : job.outputs.includes("render")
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

function renderAttachmentFileName(sceneName: string, output: BlenderRenderOutput) {
  const stem = sceneName.replace(/\.blend$/i, "") || "scene";
  return output === "animation" ? `camera-animation-${stem}.mp4` : `camera-render-${stem}.png`;
}

function BlenderScene(props: Parameters<typeof BlenderFilePreview>[0]) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { environmentId, threadRef, path } = props;
  const threadId = threadRef.threadId;
  const canRun = useAtomValue(serverEnvironment.blenderOpenScene.permissionAtom(environmentId));
  const openScene = useAtomCommand(serverEnvironment.blenderOpenScene, { reportFailure: false });
  const renderScene = useAtomCommand(serverEnvironment.blenderRenderScene, {
    reportFailure: false,
  });
  const cancelJob = useAtomCommand(serverEnvironment.blenderCancelJob, { reportFailure: false });
  const createAssetUrl = useAssetUrlCreator(environmentId);
  const { ref, compact } = useCompact();
  const [opened, setOpened] = useState<Opened>({ request: 0, job: undefined, error: undefined });
  const [mode, setMode] = useState<"viewport" | "render">("viewport");
  const [selectedRenderKind, setSelectedRenderKind] = useState<BlenderRenderOutput | null>(null);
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
  const stillRenders = sceneJobs.filter((job) => job.outputs.includes("render"));
  const animationRenders = sceneJobs.filter((job) => job.outputs.includes("animation"));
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
  const sceneFacts =
    currentPreview?.result?.scene ??
    stillRenders[0]?.result?.scene ??
    animationRenders[0]?.result?.scene;
  const statsLabel = sceneStatsLabel(sceneFacts, summary, gt, locale);

  const hasAnimation = sceneFacts?.animation !== undefined || animationRenders.length > 0;
  const latestAnimationSequence = animationRenders[0]?.sequence ?? -1;
  const latestStillSequence = stillRenders[0]?.sequence ?? -1;
  const defaultRenderKind: BlenderRenderOutput =
    hasAnimation && latestAnimationSequence >= latestStillSequence ? "animation" : "render";
  const renderKind: BlenderRenderOutput = hasAnimation
    ? (selectedRenderKind ?? defaultRenderKind)
    : "render";
  const activeRenderJob = renderKind === "animation" ? animationRenders[0] : stillRenders[0];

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

  const tooManyAnimationFrames =
    sceneFacts?.animation !== undefined &&
    sceneFacts.animation.frameCount > BLENDER_ANIMATION_MAX_FRAMES;

  const canAutoRender = (output: BlenderRenderOutput) => {
    if (!canRun || !stream.isSuccess) return false;
    const existing = output === "animation" ? animationRenders[0] : stillRenders[0];
    if (existing !== undefined) return false;
    if (output === "animation" && tooManyAnimationFrames) return false;
    return true;
  };

  const startRender = async (output: BlenderRenderOutput) => {
    setMode("render");
    setSelectedRenderKind(output);
    setRenderError(null);
    const result = await renderScene({ environmentId, input: { threadId, path, output } });
    if (!AsyncResult.isSuccess(result)) {
      setRenderError(requestErrorText(Cause.squash(result.cause), gt));
    }
  };
  const cancel = (job: BlenderJob) =>
    void cancelJob({ environmentId, input: { threadId, jobId: job.id } });
  const sendRender = (job: BlenderJob, output: BlenderRenderOutput) => {
    if (!props.onAttachFile) return;
    setSending(true);
    setRenderError(null);
    const mimeType = output === "animation" ? "video/mp4" : "image/png";
    const fileName = renderAttachmentFileName(props.name, output);
    void props
      .onAttachFile(
        async () => {
          const signed = await createAssetUrl({
            _tag: "blender-output",
            threadId,
            jobId: job.id,
            output,
          });
          if (!signed?.url) throw new Error("The render has no signed URL.");
          const response = await fetch(signed.url);
          if (!response.ok) throw new Error(`Render request failed (${response.status}).`);
          const blob = await response.blob();
          return new File([blob], fileName, { type: mimeType });
        },
        { send: true },
      )
      .catch(() => setRenderError(gt`The render could not be sent to the chat.`))
      .finally(() => setSending(false));
  };

  const viewportLabel = gt({ context: "3D view mode of a Blender scene" })`Viewport`;
  const cameraRenderLabel = gt`Camera Render`;
  // Icon-only in both modes so switching between Viewport and Camera Render never shifts the dock.
  const switcher = (
    <div className="flex items-center gap-0.5 rounded-(--dock-radius)">
      <SharedTooltipTrigger
        label={viewportLabel}
        render={
          <Toggle
            size="dock"
            pressed={mode === "viewport"}
            onPressedChange={(pressed) => pressed && setMode("viewport")}
            aria-label={viewportLabel}
          >
            <BoxIcon />
          </Toggle>
        }
      />
      <SharedTooltipTrigger
        label={cameraRenderLabel}
        render={
          <Toggle
            size="dock"
            pressed={mode === "render"}
            onPressedChange={(pressed) => {
              if (!pressed) return;
              setMode("render");
              if (canAutoRender(renderKind)) void startRender(renderKind);
            }}
            aria-label={cameraRenderLabel}
          >
            <ApertureIcon />
          </Toggle>
        }
      />
    </div>
  );

  const renderView = (
    <CameraRenderView
      compact={compact}
      job={activeRenderJob}
      renderKind={renderKind}
      hasAnimation={hasAnimation}
      sceneAnimation={sceneFacts?.animation}
      environmentId={environmentId}
      threadId={threadId}
      name={props.name}
      error={renderError}
      canRun={canRun}
      canSend={props.onAttachFile !== undefined && !sending}
      switcher={switcher}
      onSelectRenderKind={(next) => {
        setSelectedRenderKind(next);
        setRenderError(null);
        if (canAutoRender(next)) void startRender(next);
      }}
      onRender={() => void startRender(renderKind)}
      onCancel={cancel}
      onSend={(job) => sendRender(job, renderKind)}
    />
  );

  const updatingPill =
    updating && preview ? (
      <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
        <p
          role="status"
          className="flex h-7 items-center gap-2 rounded-xl border bg-popover/94 py-1.5 pr-3 pl-2.5 text-xs text-muted-foreground"
        >
          <RefreshCwIcon aria-hidden className="size-3.5" />
          {gt`Updating from Blender`}
        </p>
      </div>
    ) : null;

  const placeholderDock = (
    <ViewerDockBar
      compact={compact}
      label={gt`Blender preview controls`}
      left={switcher}
      right={
        props.onAttachFile ? (
          <SharedTooltipTrigger
            label={gt`Add a pin or capture a view first`}
            render={
              <span className="inline-flex">
                <Button variant="ghost" size="icon-dock" aria-label={gt`Send to chat`} disabled>
                  <SendIcon />
                </Button>
              </span>
            }
          />
        ) : null
      }
    />
  );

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
        <Suspense
          fallback={
            mode === "render" ? (
              <div className="relative flex min-h-0 flex-1">{renderView}</div>
            ) : (
              <div className="relative flex min-h-0 flex-1 flex-col">
                <FileSurfaceLoading />
                {placeholderDock}
              </div>
            )
          }
        >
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
            dockLead={() => switcher}
            hideDock={mode === "render"}
            formatStats={(shown) => sceneStatsLabel(sceneFacts, shown, gt, locale)}
            overlay={
              mode === "render" ? (
                <div className="absolute inset-0 flex bg-background">{renderView}</div>
              ) : (
                <>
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
        <div className="relative flex min-h-0 flex-1">{renderView}</div>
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
          {placeholderDock}
        </div>
      )}
    </div>
  );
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
  readonly job: BlenderJob | undefined;
  readonly renderKind: BlenderRenderOutput;
  readonly hasAnimation: boolean;
  readonly sceneAnimation: BlenderSceneAnimation | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ScopedThreadRef["threadId"];
  readonly name: string;
  readonly error: string | null;
  readonly canRun: boolean;
  readonly canSend: boolean;
  readonly switcher: ReactNode;
  readonly onSelectRenderKind: (kind: BlenderRenderOutput) => void;
  readonly onRender: () => void;
  readonly onCancel: (job: BlenderJob) => void;
  readonly onSend: (job: BlenderJob) => void;
}) {
  const gt = useGT();
  const { job, compact, renderKind, sceneAnimation } = props;
  const isAnimation = renderKind === "animation";
  const running = job !== undefined && !isBlenderJobTerminal(job);
  const now = useNow(running);
  const done =
    job?.status === "succeeded" &&
    (isAnimation ? job.result?.animation !== undefined : job.result?.render !== undefined);
  const outputBytes = isAnimation ? job?.result?.animation?.bytes : job?.result?.render?.bytes;
  const maxSendBytes = isAnimation
    ? PROVIDER_SEND_TURN_MAX_FILE_BYTES
    : PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
  const tooLargeToSend = done && outputBytes !== undefined && outputBytes > maxSendBytes;
  const tooManyFrames =
    isAnimation &&
    sceneAnimation !== undefined &&
    sceneAnimation.frameCount > BLENDER_ANIMATION_MAX_FRAMES;

  const asset = useAssetUrlState(
    props.environmentId,
    done
      ? { _tag: "blender-output", threadId: props.threadId, jobId: job.id, output: renderKind }
      : null,
  );
  const progress = job?.progress ?? 0;
  const percent = Math.round(progress * 100);
  const elapsed =
    job?.startedAt === undefined ? null : formatElapsed((job.finishedAt ?? now) - job.startedAt);
  const failure =
    props.error ??
    (job?.status === "failed"
      ? jobFailureText(job, gt)
      : job?.status === "cancelled"
        ? gt`The render was cancelled.`
        : null);

  const stillLabel = gt({ context: "still image camera render mode" })`Still`;
  const animationLabel = gt({ context: "animated video camera render mode" })`Animation`;
  const sendLabel = isAnimation ? gt`Send animation to chat` : gt`Send render to chat`;
  const sendTooltip = !done
    ? gt`Render the scene first`
    : tooLargeToSend
      ? gt`Too large to attach (${{ size: formatBytes(outputBytes) }} exceeds ${{ limit: formatBytes(maxSendBytes) }})`
      : sendLabel;
  const cancelLabel = gt({ context: "verb, stops a running render" })`Cancel`;
  const renderLabel = gt({ context: "verb, renders a 3D scene" })`Render`;

  const idleHint = isAnimation
    ? tooManyFrames
      ? gt`This animation has ${{ frames: sceneAnimation.frameCount }} frames, which exceeds the ${{ max: BLENDER_ANIMATION_MAX_FRAMES }}-frame preview limit.`
      : sceneAnimation !== undefined
        ? gt`Render a ${{ frames: sceneAnimation.frameCount }}-frame animation (${{ fps: sceneAnimation.fps }} fps) through the scene camera.`
        : gt`Render the scene's frame range through the scene camera.`
    : gt`Render the scene's active camera with its own render engine.`;

  const animationMeta = job?.result?.animation;

  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center p-6 pb-20">
      {done && asset._tag === "Success" && !running ? (
        isAnimation ? (
          <CameraAnimationPlayer
            key={job.id}
            src={asset.url}
            label={gt`Camera animation of ${{ name: props.name }}`}
            frames={animationMeta?.frames ?? sceneAnimation?.frameCount ?? 0}
            fps={animationMeta?.fps ?? sceneAnimation?.fps ?? 0}
            compact={compact}
          />
        ) : (
          <div className="flex max-h-full max-w-full overflow-hidden rounded-xl border border-border/70 bg-card shadow-sm">
            <img
              src={asset.url}
              alt={gt`Camera render of ${{ name: props.name }}`}
              className="block max-h-full max-w-full object-contain"
            />
          </div>
        )
      ) : running ? (
        <div className="flex max-w-xs flex-col items-center gap-3 px-4 text-center">
          <p role="status" className="text-xs text-muted-foreground">
            {isAnimation
              ? gt`Rendering animation through the scene camera…`
              : gt`Rendering through the scene camera…`}
          </p>
          <div className="flex items-center gap-2.5">
            <div
              role="progressbar"
              aria-label={gt`Render progress`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="h-1.5 w-32 overflow-hidden rounded-full bg-input"
            >
              <div className="h-full bg-primary" style={{ width: `${percent}%` }} />
            </div>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {elapsed === null ? `${percent}%` : `${percent}% · ${elapsed}`}
            </span>
          </div>
        </div>
      ) : (
        <p
          role={failure ? "alert" : "status"}
          className="max-w-xs px-4 text-center text-xs text-muted-foreground"
        >
          {failure ?? idleHint}
        </p>
      )}
      <ViewerDockBar
        compact={compact}
        label={gt`Camera render controls`}
        left={
          <>
            {props.switcher}
            {props.hasAnimation ? (
              <>
                <div aria-hidden className="mx-0.5 h-4.5 w-px shrink-0 bg-border" />
                <div className="flex items-center gap-0.5 rounded-(--dock-radius)">
                  <SharedTooltipTrigger
                    label={stillLabel}
                    render={
                      <Toggle
                        size="dock"
                        pressed={renderKind === "render"}
                        onPressedChange={(pressed) => pressed && props.onSelectRenderKind("render")}
                        aria-label={stillLabel}
                      >
                        <ImageIcon />
                      </Toggle>
                    }
                  />
                  <SharedTooltipTrigger
                    label={animationLabel}
                    render={
                      <Toggle
                        size="dock"
                        pressed={renderKind === "animation"}
                        onPressedChange={(pressed) =>
                          pressed && props.onSelectRenderKind("animation")
                        }
                        aria-label={animationLabel}
                      >
                        <FilmIcon />
                      </Toggle>
                    }
                  />
                </div>
              </>
            ) : null}
          </>
        }
        right={
          <>
            {running ? (
              <SharedTooltipTrigger
                label={cancelLabel}
                render={
                  <Button
                    variant="outline"
                    size={compact ? "icon-dock" : "dock"}
                    aria-label={cancelLabel}
                    onClick={() => props.onCancel(job)}
                  >
                    <XIcon />
                    {compact ? null : cancelLabel}
                  </Button>
                }
              />
            ) : (
              <SharedTooltipTrigger
                label={renderLabel}
                render={
                  <span className="inline-flex">
                    <Button
                      variant={done ? "ghost" : "default"}
                      size={compact ? "icon-dock" : "dock"}
                      aria-label={renderLabel}
                      disabled={!props.canRun || tooManyFrames}
                      onClick={props.onRender}
                    >
                      {isAnimation ? <FilmIcon /> : <ApertureIcon />}
                      {compact ? null : renderLabel}
                    </Button>
                  </span>
                }
              />
            )}
            <SharedTooltipTrigger
              label={sendTooltip}
              render={
                <span className="inline-flex">
                  <Button
                    variant={done && !tooLargeToSend ? "default" : "ghost"}
                    size="icon-dock"
                    aria-label={sendLabel}
                    disabled={!done || !props.canSend || tooLargeToSend}
                    onClick={() => done && props.onSend(job)}
                  >
                    <SendIcon />
                  </Button>
                </span>
              }
            />
          </>
        }
      />
    </div>
  );
}

function CameraAnimationPlayer(props: {
  readonly src: string;
  readonly label: string;
  readonly frames: number;
  readonly fps: number;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [stableSrc, setStableSrc] = useState(props.src);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [looping, setLooping] = useState(true);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  const attachVideo = (video: HTMLVideoElement) => {
    videoRef.current = video;
    const pauseWhenHidden = () => {
      if (document.hidden) video.pause();
    };
    document.addEventListener("visibilitychange", pauseWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      video.pause();
      if (videoRef.current === video) videoRef.current = null;
      setPlaying(false);
    };
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      if (video.ended) video.currentTime = 0;
      void video.play()?.catch(() => {});
    } else {
      video.pause();
    }
  };

  const progressRatio = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
  const progressPercent = progressRatio * 100;
  const currentFrame =
    props.frames > 0
      ? duration > 0
        ? Math.min(props.frames, Math.max(1, Math.floor(progressRatio * props.frames) + 1))
        : 1
      : null;
  const frameReadout =
    currentFrame !== null
      ? props.fps > 0 && !props.compact
        ? `${currentFrame} / ${props.frames} · ${props.fps} fps`
        : `${currentFrame} / ${props.frames}`
      : duration > 0
        ? `${currentTime.toFixed(1)}s / ${duration.toFixed(1)}s`
        : null;

  if (failed) {
    return (
      <div
        role="alert"
        className="flex flex-col items-center gap-3 rounded-xl border border-border/70 bg-card px-6 py-5 text-center text-xs text-muted-foreground shadow-sm"
      >
        <span className="inline-flex items-center gap-1.5">
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          {gt`Video unavailable`}
        </span>
        <Button
          size="xs"
          variant="secondary"
          onClick={() => {
            setStableSrc(props.src);
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        >
          <RotateCwIcon />
          {gt`Retry video`}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex max-h-full max-w-full flex-col overflow-hidden rounded-xl border border-border/70 bg-card shadow-sm">
      <video
        key={attempt}
        ref={attachVideo}
        src={stableSrc}
        aria-label={props.label}
        autoPlay={!reducedMotion}
        loop={looping}
        muted
        playsInline
        preload="auto"
        onClick={togglePlay}
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration)) setDuration(video.duration);
          if (!reducedMotion) void video.play()?.catch(() => {});
        }}
        onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => {
          setPlaying(false);
          setFailed(true);
        }}
        className="block min-h-0 max-h-full max-w-full flex-1 cursor-pointer object-contain"
      />
      <div className="flex items-center gap-2 border-t border-border/60 bg-popover/94 px-2 py-1.5">
        <SharedTooltipTrigger
          label={playing ? gt`Pause` : gt`Play`}
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={playing ? gt`Pause` : gt`Play`}
              onClick={togglePlay}
            >
              {playing ? <PauseIcon /> : <PlayIcon />}
            </Button>
          }
        />
        <div className="relative flex h-6 min-w-24 flex-1 items-center rounded-full has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring">
          <div className="h-1 w-full overflow-hidden rounded-full bg-input">
            <div className="h-full bg-primary" style={{ width: `${progressPercent}%` }} />
          </div>
          <div
            aria-hidden
            className="pointer-events-none absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-background bg-primary shadow-xs"
            style={{ left: `${progressPercent}%` }}
          />
          <input
            type="range"
            min={0}
            max={duration > 0 ? duration : 1}
            step={props.fps > 0 ? 1 / props.fps : 0.01}
            value={Math.min(currentTime, duration > 0 ? duration : 1)}
            aria-label={gt`Animation timeline`}
            onChange={(event) => {
              const next = Number(event.target.value);
              setCurrentTime(next);
              if (videoRef.current) videoRef.current.currentTime = next;
            }}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </div>
        {frameReadout ? (
          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
            {frameReadout}
          </span>
        ) : null}
        <SharedTooltipTrigger
          label={looping ? gt`Looping on` : gt`Looping off`}
          render={
            <Toggle
              size="xs"
              pressed={looping}
              onPressedChange={setLooping}
              aria-label={gt`Loop animation`}
            >
              <RepeatIcon />
            </Toggle>
          }
        />
      </div>
    </div>
  );
}
