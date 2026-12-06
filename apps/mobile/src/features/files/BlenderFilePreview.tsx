import { useAtomValue } from "@effect/atom-react";
import type { ModelCameraView } from "@t3tools/client-runtime/model-preview/annotations";
import { formatModelTriangles } from "@t3tools/client-runtime/model-preview/format";
import type { ModelSummary } from "@t3tools/client-runtime/model-preview/load";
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
  type ThreadId,
} from "@t3tools/contracts";
import { useFocusEffect } from "@react-navigation/native";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { fetch } from "expo/fetch";
import { Image } from "expo-image";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { useContentBottomInset, useContentTopInset } from "../../components/ui/useBarInset";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { COMPOSER_ATTACHMENT_DIRECTORY } from "../../lib/composerAttachmentFiles";
import type { DraftComposerAttachment } from "../../lib/composerImages";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { uuidv4 } from "../../lib/uuid";
import { useFreshAssetUrl } from "../../state/assets";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { appendComposerDraftAttachments } from "../../state/use-composer-drafts";
import { ModelComposer } from "./ModelComposer";
import { DockButton, ModelFilePreview } from "./ModelFilePreview";
import { bytesToBase64 } from "./model-viewer-protocol";
import { sendComposerDraft } from "./modelNotes";

const isBlenderRequestError = Schema.is(BlenderRequestError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
// Matches the open file's model change check on this screen.
const SCENE_CHECK_MS = 10_000;

type Gt = ReturnType<typeof useGT>;

function sceneStatsLabel(
  scene: { readonly objectCount: number; readonly renderEngine: string } | undefined,
  summary: ModelSummary | null,
  gt: Gt,
  locale: string | undefined,
) {
  return [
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
  ].join(" · ");
}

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

/** A finished render (PNG image or MP4 video) as a composer attachment. */
async function deleteStagedRenderFile(fileUri: string) {
  const { File } = await import("expo-file-system");
  try {
    new File(fileUri).delete();
  } catch {
    // Best-effort cleanup of a rejected staged render file.
  }
}

async function readRenderAttachment(
  url: string,
  sceneName: string,
  output: BlenderRenderOutput,
): Promise<DraftComposerAttachment> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Render request failed (${response.status}).`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const stem = sceneName.replace(/\.blend$/i, "") || "scene";
  if (output === "animation") {
    const { Directory, File, Paths } = await import("expo-file-system");
    const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
    directory.create({ idempotent: true, intermediates: true });
    const name = `camera-animation-${stem}.mp4`;
    const file = new File(directory, `${uuidv4()}-animation.mp4`);
    file.write(bytes);
    return {
      id: uuidv4(),
      type: "file",
      name,
      mimeType: "video/mp4",
      sizeBytes: bytes.byteLength,
      fileUri: file.uri,
    };
  }
  const dataUrl = `data:image/png;base64,${bytesToBase64(bytes)}`;
  return {
    id: uuidv4(),
    type: "image",
    name: `camera-render-${stem}.png`,
    mimeType: "image/png",
    sizeBytes: bytes.byteLength,
    dataUrl,
    previewUri: dataUrl,
  };
}

interface BlenderFilePreviewProps {
  readonly environmentId: EnvironmentId | null;
  /** Null for a thread that has not started, which has no workspace to run Blender in yet. */
  readonly threadId: ThreadId | null;
  /** Relative to the workspace root. */
  readonly path: string;
  readonly name: string;
  readonly draftKey: string | null;
  readonly initialView: ModelCameraView | null;
  readonly onOpenThread?: () => void;
  readonly onOpenLabs: () => void;
}

/**
 * Workspace `.blend` preview: cached GLB viewport plus on-demand Camera Render (still or
 * animation) when enabled, or the file's dimmed saved thumbnail with an inline enable dock when off.
 */
export function BlenderFilePreview(props: BlenderFilePreviewProps) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(props.environmentId);
  const enabled = config?.settings.blender.enabled ?? null;
  if (props.threadId === null || props.environmentId === null) {
    return (
      <View className="flex-1 items-center justify-center px-6">
        <EmptyState
          title={gt`Blender preview unavailable`}
          detail={gt`Blender previews open once this thread has started. Send a message, then open the file again.`}
        />
      </View>
    );
  }
  if (enabled === null) return <View className="flex-1 bg-model-canvas" />;
  const ready = { ...props, environmentId: props.environmentId, threadId: props.threadId };
  return enabled ? (
    <BlenderScene {...ready} />
  ) : (
    <BlenderDisabled {...ready} environmentLabel={config?.environment.label ?? ""} />
  );
}

type ReadyProps = BlenderFilePreviewProps & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

function ComposerBelow(props: ReadyProps) {
  const bottomInset = useContentBottomInset();
  return props.draftKey ? (
    <View className="bg-screen" style={{ paddingBottom: bottomInset }}>
      <ModelComposer
        draftKey={props.draftKey}
        environmentId={props.environmentId}
        annotation={null}
        focusNoteId={null}
        onRemoveNote={() => undefined}
        onSent={() => undefined}
        onOpenThread={props.onOpenThread}
      />
    </View>
  ) : (
    <View style={{ height: bottomInset }} />
  );
}

function StatsBar(props: { readonly text: string }) {
  return (
    <View className="h-7 justify-center border-b border-border bg-screen ps-4">
      <Text numberOfLines={1} className="text-xs text-foreground-muted">
        {props.text || " "}
      </Text>
    </View>
  );
}

function BlenderDisabled(props: ReadyProps & { readonly environmentLabel: string }) {
  const gt = useGT();
  const topInset = useContentTopInset();
  const input = { threadId: props.threadId, path: props.path };
  const file = useEnvironmentQuery(
    serverEnvironment.blenderSceneFile({ environmentId: props.environmentId, input }),
  );
  const thumbnail = useFreshAssetUrl(
    props.environmentId,
    file.data?.thumbnail ? { _tag: "blender-thumbnail", ...input } : null,
    0,
  );
  const thumbnailUrl = AsyncResult.isSuccess(thumbnail) ? thumbnail.value.url : null;
  const canEnable = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "enable Blender previews",
    reportFailure: true,
  });
  const [enabling, setEnabling] = useState(false);
  const enable = async () => {
    setEnabling(true);
    await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { blender: { enabled: true } } },
    }).finally(() => setEnabling(false));
  };
  const environment = props.environmentLabel;
  return (
    <View className="flex-1 bg-model-canvas" style={{ paddingTop: topInset }}>
      <StatsBar text={file.data ? formatBytes(file.data.bytes) : ""} />
      <View className="flex-1">
        <View className="flex-1 items-center justify-center px-6 pb-28">
          <View className="aspect-video w-[300px] items-center justify-center overflow-hidden rounded-md border border-border bg-card opacity-60">
            {thumbnailUrl ? (
              <Image
                source={{ uri: thumbnailUrl }}
                accessibilityLabel={gt`Saved thumbnail of ${{ name: props.name }}`}
                contentFit="contain"
                style={{ width: "100%", height: "100%" }}
              />
            ) : (
              <SymbolView name="cube" size={32} tintColorClassName="accent-foreground-muted" />
            )}
          </View>
        </View>
        <View pointerEvents="box-none" className="absolute inset-x-0 bottom-3 items-center px-3">
          <View className="w-full max-w-[366px] gap-2.5 rounded-xl border border-border bg-card/95 p-3">
            <View className="flex-row items-center gap-2">
              <SymbolView name="cube" size={16} tintColorClassName="accent-foreground-muted" />
              <Text className="min-w-0 shrink text-sm text-foreground">
                {gt`Blender previews are off on ${{ environment }}`}
              </Text>
            </View>
            <View className="flex-row gap-2">
              <Pressable
                accessibilityRole="link"
                onPress={props.onOpenLabs}
                className="h-10 flex-1 items-center justify-center rounded-[9px] bg-grouped-card active:opacity-70"
              >
                <Text className="text-sm font-medium text-foreground">
                  {gt({ context: "link to the Labs page of Settings" })`Settings → Labs`}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: !canEnable || enabling }}
                disabled={!canEnable || enabling}
                onPress={() => void enable()}
                className={cn(
                  "h-10 flex-1 items-center justify-center rounded-[10px] bg-primary active:opacity-70",
                  (!canEnable || enabling) && "opacity-50",
                )}
              >
                <Text className="text-sm font-medium text-primary-foreground">
                  {gt`Enable previews`}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
      <ComposerBelow {...props} />
    </View>
  );
}

/** Icon-only in both modes so switching between Viewport and Camera Render never shifts the dock. */
function Switcher(props: {
  readonly mode: "viewport" | "render";
  readonly onMode: (mode: "viewport" | "render") => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-0.5">
      <DockButton
        label={gt({ context: "3D view mode of a Blender scene" })`Viewport`}
        icon="cube"
        active={props.mode === "viewport"}
        onPress={() => props.onMode("viewport")}
      />
      <DockButton
        label={gt`Camera Render`}
        icon="camera.aperture"
        active={props.mode === "render"}
        onPress={() => props.onMode("render")}
      />
    </View>
  );
}

function BlenderScene(props: ReadyProps) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { environmentId, threadId, path } = props;
  const canRun = useAtomValue(serverEnvironment.blenderOpenScene.permissionAtom(environmentId));
  const openScene = useAtomCommand(serverEnvironment.blenderOpenScene, { reportFailure: false });
  const renderScene = useAtomCommand(serverEnvironment.blenderRenderScene, {
    reportFailure: false,
  });
  const cancelJob = useAtomCommand(serverEnvironment.blenderCancelJob, { reportFailure: false });
  const [opened, setOpened] = useState<{
    readonly job: BlenderJob | undefined;
    readonly error: unknown;
  }>({ job: undefined, error: undefined });
  const [mode, setMode] = useState<"viewport" | "render">("viewport");
  const [selectedRenderKind, setSelectedRenderKind] = useState<BlenderRenderOutput | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  const open = async (again: boolean) => {
    const result = await openScene({
      environmentId,
      input: { threadId, path, ...(again ? { retry: true } : {}) },
    });
    setOpened((previous) =>
      AsyncResult.isSuccess(result)
        ? { job: result.value, error: undefined }
        : { job: previous.job, error: Cause.squash(result.cause) },
    );
  };
  const openAutomatically = useEffectEvent(() => void open(false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment for this file version's export when the scene opens
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- state changes only when the request answers
    if (canRun) openAutomatically();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another scene or environment needs its own export
  }, [canRun, environmentId, threadId, path]);
  // Blender or another editor can save the file without a thread turn; an unchanged file
  // answers with the export it already has.
  useFocusEffect(() => {
    if (!canRun) return;
    const timer = setInterval(openAutomatically, SCENE_CHECK_MS);
    return () => clearInterval(timer);
  });

  const stream = useEnvironmentQuery(
    serverEnvironment.blenderJobs({ environmentId, input: { threadId } }),
  );
  const sceneInput = opened.job?.input ?? path;
  const sceneJobs = stream.data?.filter((job) => job.input === sceneInput) ?? [];
  const exports = sceneJobs.filter((job) => job.outputs.includes("preview"));
  const stillRenders = sceneJobs.filter((job) => job.outputs.includes("render"));
  const animationRenders = sceneJobs.filter((job) => job.outputs.includes("animation"));
  const liveOpened = exports.find((job) => job.id === opened.job?.id) ?? opened.job;
  const tracked = liveOpened?.cancelledBy === "replaced" ? (exports[0] ?? liveOpened) : liveOpened;
  const currentPreview = exports.find((job) => job.result?.preview?.current);
  const updating = exports.some((job) => !isBlenderJobTerminal(job));
  const previewUrl = useFreshAssetUrl(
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
    retry,
  );
  // Each export or published revision loads once: a re-signed URL must not reload the scene.
  const previewKey = currentPreview?.result?.preview
    ? `${currentPreview.id}:${currentPreview.result.preview.revision}`
    : null;
  const [preview, setPreview] = useState<{ readonly key: string; readonly url: string } | null>(
    null,
  );
  if (AsyncResult.isSuccess(previewUrl) && previewKey !== null && preview?.key !== previewKey) {
    setPreview({ key: previewKey, url: previewUrl.value.url });
  }
  const sceneFacts =
    currentPreview?.result?.scene ??
    stillRenders[0]?.result?.scene ??
    animationRenders[0]?.result?.scene;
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
        : !canRun && stream.isSuccess && currentPreview === undefined
          ? gt`Previewing .blend files needs permission to run Blender on this environment.`
          : null;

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
  const renderDone =
    activeRenderJob?.status === "succeeded" &&
    (renderKind === "animation"
      ? activeRenderJob.result?.animation !== undefined
      : activeRenderJob.result?.render !== undefined);
  const renderUrl = useFreshAssetUrl(
    environmentId,
    renderDone
      ? { _tag: "blender-output", threadId, jobId: activeRenderJob.id, output: renderKind }
      : null,
    0,
  );
  const [sending, setSending] = useState(false);
  const sendRender = () => {
    const draftKey = props.draftKey;
    if (!draftKey || !AsyncResult.isSuccess(renderUrl)) return;
    setSending(true);
    void readRenderAttachment(renderUrl.value.url, props.name, renderKind)
      .then(async (attachment) => {
        if (appendComposerDraftAttachments(draftKey, [attachment], { appendReference: true }) > 0) {
          if (attachment.type === "file") {
            await deleteStagedRenderFile(attachment.fileUri);
          }
          setRenderError(gt`The render could not be sent to the chat.`);
          return;
        }
        if (!sendComposerDraft(draftKey)) props.onOpenThread?.();
      })
      .catch(() => setRenderError(gt`The render could not be sent to the chat.`))
      .finally(() => setSending(false));
  };

  const switcher = (
    <Switcher
      mode={mode}
      onMode={(next) => {
        setMode(next);
        if (next === "render" && canAutoRender(renderKind)) void startRender(renderKind);
      }}
    />
  );
  const overlay: ReactNode =
    mode === "render" ? (
      <View className="absolute inset-0 bg-model-canvas">
        <CameraRenderView
          job={activeRenderJob}
          renderKind={renderKind}
          hasAnimation={hasAnimation}
          sceneAnimation={sceneFacts?.animation}
          assetUrl={AsyncResult.isSuccess(renderUrl) ? renderUrl.value.url : null}
          error={renderError}
          canRun={canRun}
          canSend={props.draftKey !== null && !sending}
          switcher={switcher}
          name={props.name}
          onSelectRenderKind={(next) => {
            setSelectedRenderKind(next);
            setRenderError(null);
            if (canAutoRender(next)) void startRender(next);
          }}
          onRender={() => void startRender(renderKind)}
          onCancel={(job) => void cancelJob({ environmentId, input: { threadId, jobId: job.id } })}
          onSend={sendRender}
        />
      </View>
    ) : (
      <>
        {updating && preview ? (
          <View pointerEvents="none" className="absolute inset-x-0 top-3 items-center">
            <View className="h-7 flex-row items-center gap-2 rounded-xl border border-border bg-card/95 py-1.5 pe-3 ps-2.5">
              <SymbolView
                name="arrow.clockwise"
                size={12}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-xs text-foreground-muted">{gt`Updating from Blender`}</Text>
            </View>
          </View>
        ) : null}
        {exportFailure ? (
          <View className="absolute inset-x-3 top-3 items-center">
            <Pressable
              accessibilityRole={canRun ? "button" : "alert"}
              disabled={!canRun}
              onPress={() => void open(true)}
              className="rounded-xl border border-border bg-card/95 px-3 py-2"
            >
              <Text className="text-center text-xs text-danger-foreground">
                {canRun ? gt`${{ problem: exportFailure }} Tap to try again.` : exportFailure}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </>
    );

  return (
    <ModelFilePreview
      name={props.name}
      format="glb"
      uri={preview?.url ?? null}
      environmentId={environmentId}
      attachmentKey={path}
      workspace={{
        path,
        resource: (companion) => ({
          _tag: "workspace-file",
          threadId,
          path: companion,
          companion: true,
        }),
      }}
      draftKey={props.draftKey}
      initialView={props.initialView}
      onRetry={() => {
        setPreview(null);
        setRetry((value) => value + 1);
      }}
      {...(props.onOpenThread ? { onOpenThread: props.onOpenThread } : {})}
      dockLead={switcher}
      overlay={overlay}
      hideDock={mode === "render"}
      statsLabel={(shown) => sceneStatsLabel(sceneFacts, shown, gt, locale)}
      loadingLabel={gt`Exporting from Blender…`}
    />
  );
}

function CameraRenderView(props: {
  readonly job: BlenderJob | undefined;
  readonly renderKind: BlenderRenderOutput;
  readonly hasAnimation: boolean;
  readonly sceneAnimation: BlenderSceneAnimation | undefined;
  readonly assetUrl: string | null;
  readonly error: string | null;
  readonly canRun: boolean;
  readonly canSend: boolean;
  readonly switcher: ReactNode;
  readonly name: string;
  readonly onSelectRenderKind: (kind: BlenderRenderOutput) => void;
  readonly onRender: () => void;
  readonly onCancel: (job: BlenderJob) => void;
  readonly onSend: () => void;
}) {
  const gt = useGT();
  const { job, renderKind, sceneAnimation } = props;
  const isAnimation = renderKind === "animation";
  const running = job !== undefined && !isBlenderJobTerminal(job);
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
  const percent = Math.round((job?.progress ?? 0) * 100);
  const failure =
    props.error ??
    (job?.status === "failed"
      ? jobFailureText(job, gt)
      : job?.status === "cancelled"
        ? gt`The render was cancelled.`
        : null);
  const idleHint = isAnimation
    ? tooManyFrames
      ? gt`This animation has ${{ frames: sceneAnimation.frameCount }} frames, which exceeds the ${{ max: BLENDER_ANIMATION_MAX_FRAMES }}-frame preview limit.`
      : sceneAnimation !== undefined
        ? gt`Render a ${{ frames: sceneAnimation.frameCount }}-frame animation (${{ fps: sceneAnimation.fps }} fps) through the scene camera.`
        : gt`Render the scene's frame range through the scene camera.`
    : gt`Render the scene's active camera with its own render engine.`;
  const renderLabel = gt({ context: "verb, renders a 3D scene" })`Render`;
  const cancelLabel = gt({ context: "verb, stops a running render" })`Cancel`;
  const sendLabel = isAnimation ? gt`Send animation to chat` : gt`Send render to chat`;

  return (
    <View className="flex-1 items-center justify-center px-3 pb-24">
      {done && props.assetUrl && !running ? (
        isAnimation ? (
          <MediaVideoPlayer
            uri={props.assetUrl}
            name={`camera-animation-${props.name}.mp4`}
            thumbnailKey={`blender-animation:${job.id}`}
            autoPlay
            loop
            fitToVideo
            borderRadius={12}
            hideMoreActions
          />
        ) : (
          <View className="aspect-video w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-card">
            <Image
              source={{ uri: props.assetUrl }}
              accessibilityLabel={gt`Camera render of ${{ name: props.name }}`}
              contentFit="contain"
              style={{ width: "100%", height: "100%" }}
            />
          </View>
        )
      ) : running ? (
        <View className="max-w-xs items-center gap-3 px-4">
          <Text className="text-center text-xs text-foreground-muted">
            {isAnimation
              ? gt`Rendering animation through the scene camera…`
              : gt`Rendering through the scene camera…`}
          </Text>
          <View className="flex-row items-center gap-2.5">
            <View
              accessibilityRole="progressbar"
              accessibilityLabel={gt`Render progress`}
              accessibilityValue={{ min: 0, max: 100, now: percent }}
              className="h-1.5 w-32 overflow-hidden rounded-full bg-grouped-card"
            >
              <View className="h-full bg-primary" style={{ width: `${percent}%` }} />
            </View>
            <Text className="font-mono text-xs text-foreground-muted">{`${percent}%`}</Text>
          </View>
        </View>
      ) : (
        <Text
          accessibilityRole={failure ? "alert" : undefined}
          className="max-w-xs px-4 text-center text-xs text-foreground-muted"
        >
          {failure ?? idleHint}
        </Text>
      )}
      <View
        pointerEvents="box-none"
        className="absolute inset-x-0 bottom-3 flex-row items-center justify-between gap-2 px-3"
      >
        <View className="h-[38px] flex-row items-center gap-0.5 rounded-xl border border-border bg-card/95 p-1">
          {props.switcher}
          {props.hasAnimation ? (
            <>
              <View className="mx-0.5 h-[18px] w-px bg-border" />
              <DockButton
                label={gt({ context: "still image camera render mode" })`Still`}
                icon="photo"
                active={renderKind === "render"}
                onPress={() => props.onSelectRenderKind("render")}
              />
              <DockButton
                label={gt({ context: "animated video camera render mode" })`Animation`}
                icon="film"
                active={renderKind === "animation"}
                onPress={() => props.onSelectRenderKind("animation")}
              />
            </>
          ) : null}
        </View>
        <View className="h-[38px] flex-row items-center gap-0.5 rounded-xl border border-border bg-card/95 p-1">
          {running ? (
            <DockButton
              label={cancelLabel}
              text={cancelLabel}
              icon="xmark"
              active
              onPress={() => props.onCancel(job)}
            />
          ) : (
            <DockButton
              label={renderLabel}
              text={renderLabel}
              icon={isAnimation ? "film" : "camera.aperture"}
              primary={!done}
              disabled={!props.canRun || tooManyFrames}
              onPress={props.onRender}
            />
          )}
          <DockButton
            label={sendLabel}
            icon="paperplane"
            primary={done && !tooLargeToSend}
            disabled={!done || !props.canSend || tooLargeToSend}
            onPress={props.onSend}
          />
        </View>
      </View>
    </View>
  );
}
