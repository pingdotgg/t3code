import {
  AuthOrchestrationOperateScope,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  MODEL_NOTE_MAX_CHARS,
  type ModelNote,
  type Vec3,
} from "@t3tools/client-runtime/model-preview/annotations";
import type {
  ModelCompanionReader,
  ModelSummary,
} from "@t3tools/client-runtime/model-preview/load";
import {
  MODEL_VIEW_PRESETS,
  ModelScene,
  type ModelShading,
  type ModelViewPreset,
} from "@t3tools/client-runtime/model-preview/scene";
import { disposeThreeObject } from "@t3tools/client-runtime/three/dispose-object";
import type { ModelPreviewKind } from "@t3tools/shared/filePreview";
import { msg, useGT, useMessages } from "gt-react";
import {
  CameraIcon,
  ContrastIcon,
  Grid3x3Icon,
  MapPinIcon,
  MaximizeIcon,
  Rotate3dIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { useAssetUrlCreator } from "~/assets/assetUrls";
import { useComposerSendHeld } from "~/components/chat/preparingComposerImages";
import { composerTargetKey } from "~/composerDraftStore";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { Toggle } from "~/components/ui/toggle";
import { useTheme } from "~/hooks/useTheme";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { m } from "~/i18n/messages";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";

import { FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";
import { fetchModel } from "./modelLoader";
import {
  consumeModelViewRequest,
  fitModelNotes,
  modelNotesKey,
  ModelNotesTargetContext,
  newModelNotesEntry,
  reviseModelNotes,
  sendModelAnnotation,
  useModelCapturePending,
  useModelNotes,
  useModelViewRequest,
  writeModelNotes,
  type ModelNotesEntry,
} from "./modelNotes";
import { modelStatsLabel } from "./modelStats";
import { previewErrorText } from "./previewFailureMessages";
import { ViewerDockBar } from "./ViewerDock";

const SHADING_LABELS = {
  shaded: msg("Shaded"),
  clay: msg("Clay"),
  wireframe: msg("Wireframe"),
} as const;

const PRESET_LABELS = {
  iso: msg("Iso"),
  front: msg("Front"),
  back: msg({ context: "3D camera direction, viewing the model from behind" })`Back`,
  left: msg("Left"),
  right: msg("Right"),
  top: msg("Top"),
} as const;

/** Below this width the right dock drops text labels so both pills stay on one row. */
const COMPACT_DOCK_MAX_WIDTH = 420;
const ORBIT_STEP = Math.PI / 12;
/** A press that moves farther than this is an orbit, not a pin. */
const CLICK_SLOP = 4;

/**
 * A pin being placed or edited: a saved note, or a new point with no note yet, picked on the
 * file revision it names.
 */
type NoteEditor =
  | { readonly kind: "edit"; readonly note: ModelNote }
  | {
      readonly kind: "new";
      readonly point: Vec3;
      readonly normal: Vec3;
      readonly revision: string | null;
    };

const NO_NOTES: ReadonlyArray<ModelNote> = [];
const livePins = (notes: ReadonlyArray<ModelNote>) => notes.filter((note) => !note.stale);

/**
 * Interactive glTF, OBJ, STL and 3MF preview: an edge-to-edge canvas with a compact dock for
 * shading, the floor grid and camera presets. Workspace models read their companion files.
 */
export default function ModelViewer(props: {
  readonly src: string;
  /** A new value reloads `src` in place, swapping scenes once the new one has loaded. */
  readonly contentRevision?: string | undefined;
  /** Identifies a chat attachment's notes apart from other files with the same name. */
  readonly attachmentKey: string;
  readonly name: string;
  readonly format: ModelPreviewKind;
  readonly environmentId: EnvironmentId | null;
  /** The model's workspace path and how to address its siblings; null for chat attachments. */
  readonly workspace: {
    readonly path: string;
    readonly resource: (path: string) => AssetResource;
    /** The companion files the shown scene was read from, each with its server revision. */
    readonly onCompanionRevisions?: (revisions: ReadonlyMap<string, string>) => void;
    readonly onReloadFailed?: () => void;
  } | null;
  readonly onSummary: (summary: ModelSummary | null) => void;
  /** Reauthorizes the file and remounts the viewer; a failed signed URL cannot be refetched. */
  readonly onRetry: () => void;
  /** Controls placed first in the dock, such as a `.blend`'s Viewport and Camera Render switch. */
  readonly dockLead?: (compact: boolean) => ReactNode;
  /** Drawn over the viewport, under the dock. */
  readonly overlay?: ReactNode;
  readonly hideDock?: boolean;
  /** The phone stats bar's text, when the file has its own facts to show. */
  readonly formatStats?: (summary: ModelSummary) => string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { theme, resolvedTheme } = useTheme();
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<ModelScene | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shading, setShading] = useState<ModelShading>("shaded");
  const [grid, setGrid] = useState(true);
  const [preset, setPreset] = useState<ModelViewPreset>("iso");
  const [compact, setCompact] = useState(false);
  const [revision, setRevision] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const [editor, setEditor] = useState<NoteEditor | null>(null);
  const sceneRef = useRef<ModelScene | null>(null);
  const pinLayerRef = useRef<HTMLDivElement>(null);
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const createAssetUrl = useAssetUrlCreator(props.environmentId);
  const workspace = props.workspace;
  const notesTarget = use(ModelNotesTargetContext);
  const composerTarget = notesTarget?.composerTarget ?? null;
  const notesKey = composerTarget
    ? modelNotesKey(composerTarget, {
        path: workspace?.path ?? null,
        attachmentKey: props.attachmentKey,
      })
    : null;
  const entry = useModelNotes(composerTarget, notesKey);
  const capturing = useModelCapturePending(entry?.annotationId ?? null);
  const sendHeld = useComposerSendHeld(composerTarget ? composerTargetKey(composerTarget) : "");
  const notes = entry?.notes ?? NO_NOTES;
  const viewRequest = useModelViewRequest(props.environmentId, workspace?.path ?? null);
  const canSend = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);

  const readCompanion = useEffectEvent(
    async (path: string, signal: AbortSignal, revisions: Map<string, string>) => {
      if (!workspace) return null;
      const signed = await createAssetUrl(workspace.resource(path));
      if (signed?.fileRevision !== undefined) revisions.set(path, signed.fileRevision);
      return signed?.url ? fetch(signed.url, { signal }) : null;
    },
  );
  const installed = useEffectEvent((mounted: ModelScene, previous: ModelScene | null) => {
    mounted.setShading(shading);
    mounted.setGridVisible(grid);
    // A reload of a changed file keeps the camera where the user left it.
    if (previous) mounted.setView(previous.cameraView);
    else if (preset !== "iso") mounted.setPreset(preset);
  });
  const loadedRevision = useEffectEvent((next: string, companions: Map<string, string>) => {
    setRevision(next);
    workspace?.onCompanionRevisions?.(companions);
    if (composerTarget && notesKey && entry) {
      reviseModelNotes(composerTarget, notesKey, entry, next);
    }
  });
  const reportSummary = useEffectEvent((summary: ModelSummary | null) => props.onSummary(summary));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the model into a WebGL scene; a changed file replaces the shown one only once it has loaded
  useEffect(() => {
    const container = canvasRef.current;
    if (!container) return;
    const controller = new AbortController();
    const companions = new Map<string, string>();
    const reader: ModelCompanionReader = (path, signal) => readCompanion(path, signal, companions);
    setError(null);
    void fetchModel({
      src: props.src,
      format: props.format,
      path: workspace?.path ?? null,
      readCompanion: workspace ? reader : undefined,
      signal: controller.signal,
      // A new revision of the shown file: skip the HTTP cache that still holds the old bytes.
      reload: sceneRef.current !== null && props.contentRevision !== undefined,
    })
      .then(({ model, revision: next }) => {
        if (controller.signal.aborted) {
          disposeThreeObject(model.content);
          return;
        }
        const previous = sceneRef.current;
        const mounted = ModelScene.mount(container, model);
        installed(mounted, previous);
        previous?.dispose();
        sceneRef.current = mounted;
        setScene(mounted);
        loadedRevision(next, companions);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        workspace?.onReloadFailed?.();
        setError(previewErrorText(cause, m(msg("This 3D model could not be read."))));
      });
    return () => controller.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The workspace path names the same file as `src`; companions are read through an effect event.
  }, [props.src, props.format, props.contentRevision]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees the WebGL scene's GPU resources when the viewer goes away
  useEffect(
    () => () => {
      sceneRef.current?.dispose();
      sceneRef.current = null;
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the WebGL camera to the view an `Open view` link asked for
  useEffect(() => {
    if (!scene || !viewRequest || !workspace) return;
    scene.setView(viewRequest);
    consumeModelViewRequest(props.environmentId, workspace.path);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A request is for this file's path, which `src` already names.
  }, [scene, viewRequest]);

  const editorPin = editor?.kind === "new" ? editor : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins follow the camera by writing transforms after each WebGL frame, so orbiting never renders React
  useLayoutEffect(() => {
    const layer = pinLayerRef.current;
    if (!scene || !layer) return;
    const place = () => {
      for (const element of layer.querySelectorAll<HTMLElement>("[data-pin-point]")) {
        const [px = 0, py = 0, pz = 0, nx = 0, ny = 0, nz = 0] = (element.dataset.pinPoint ?? "")
          .split(",")
          .map(Number);
        const at = scene.project([px, py, pz], [nx, ny, nz]);
        element.style.visibility = at ? "visible" : "hidden";
        if (!at) continue;
        element.style.transform =
          element.dataset.pinEditor === undefined
            ? `translate(${at.x}px, ${at.y}px)`
            : editorTransform(at, element, layer);
        element.dataset.facing = String(at.facing);
      }
    };
    place();
    return scene.onRender(place);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- New pins and the note editor mount unplaced; they need a position before paint.
  }, [scene, notes, editor]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the WebGL grid and wireframe take their colour from the theme's resolved CSS foreground
  useEffect(() => {
    if (scene && rootRef.current) scene.setThemeColor(getComputedStyle(rootRef.current).color);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A theme switch changes the computed foreground this reads.
  }, [scene, theme, resolvedTheme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the file subheader shows the stats only while it has room; a phone-width viewer shows its own bar
  useEffect(() => {
    reportSummary(scene && !compact ? scene.summary : null);
    return () => reportSummary(null);
  }, [scene, compact]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folds the dock to the phone layout when the viewer's own width crosses the threshold
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return observeResize(root, (entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      setCompact(entry.contentRect.width < COMPACT_DOCK_MAX_WIDTH);
    });
  }, []);

  const changeShading = (next: ModelShading) => {
    setShading(next);
    scene?.setShading(next);
  };
  const toggleGrid = (next: boolean) => {
    setGrid(next);
    scene?.setGridVisible(next);
  };
  const changePreset = (next: ModelViewPreset) => {
    setPreset(next);
    scene?.setPreset(next);
  };
  const fit = () => scene?.setPreset("fit");

  const pinColor = () =>
    pinLayerRef.current ? getComputedStyle(pinLayerRef.current).color : "#346bf1";

  /**
   * Saves notes and, when the pins changed, a new capture taken from the current camera. False
   * when the capture came back empty; the previous capture and its camera then stay in place.
   */
  const saveNotes = (next: ModelNotesEntry, recapture: boolean) => {
    if (!composerTarget || !notesKey || !scene) return false;
    const image = recapture ? scene.capture(livePins(next.notes), pinColor()) : null;
    void writeModelNotes(
      composerTarget,
      notesKey,
      next,
      image ? { image, view: scene.cameraView } : null,
    );
    return !recapture || image !== null;
  };
  const currentEntry = () =>
    entry ??
    (scene && revision
      ? newModelNotesEntry({
          name: props.name,
          path: workspace?.path ?? null,
          revision,
          view: scene.cameraView,
        })
      : null);

  /** False keeps the editor open: the note would not fit in the message with the others. */
  const commitEditor = (text: string) => {
    const current = currentEntry();
    const trimmed = text.trim();
    if (!current || !editor || trimmed === "") {
      setEditor(null);
      return true;
    }
    if (editor.kind === "edit") {
      if (trimmed === editor.note.text) {
        setEditor(null);
        return true;
      }
      const notes = current.notes.map((note) =>
        note.id === editor.note.id ? { ...note, text: trimmed } : note,
      );
      if (!fitModelNotes(notes)) return false;
      setEditor(null);
      saveNotes({ ...current, notes }, false);
      return true;
    }
    // The file changed after the point was picked, so it may no longer be on the surface.
    const stale = editor.revision !== revision;
    const note: ModelNote = {
      id: randomUUID(),
      number: current.nextNumber,
      text: trimmed,
      point: editor.point,
      normal: editor.normal,
      stale,
    };
    const notes = [...current.notes, note];
    if (!fitModelNotes(notes)) return false;
    setEditor(null);
    // A stale pin stays out of the capture, which only a new annotation still needs.
    saveNotes({ ...current, notes, nextNumber: note.number + 1 }, !stale || entry === null);
    return true;
  };
  const deleteNote = (noteId: string) => {
    setEditor(null);
    if (!entry) return;
    const removed = entry.notes.find((note) => note.id === noteId);
    saveNotes(
      { ...entry, notes: entry.notes.filter((note) => note.id !== noteId) },
      removed ? !removed.stale : false,
    );
  };
  const captureView = () => {
    const current = currentEntry();
    if (!current || !composerTarget || !notesKey || !scene) return;
    const image = scene.capture(livePins(current.notes), pinColor());
    if (image) {
      void writeModelNotes(composerTarget, notesKey, current, { image, view: scene.cameraView });
      return;
    }
    // The model is out of frame, so there is nothing to send; the old capture stays as it was.
    const id = toastManager.add({
      type: "warning",
      title: gt`The model is out of view`,
      description: gt`Frame the model to capture this view.`,
      actionProps: {
        children: gt({
          context: "verb, frames the 3D model and captures the view",
        })`Fit and capture`,
        onClick: () => {
          toastManager.close(id);
          fit();
          captureView();
        },
      },
    });
  };
  const sendToChat = () => {
    if (!composerTarget || !entry || !notesTarget) return;
    sendModelAnnotation(composerTarget, entry.annotationId, notesTarget.onSend);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pressRef.current =
      annotating && event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  };
  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const press = pressRef.current;
    pressRef.current = null;
    if (!press || !scene || !annotating) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_SLOP) return;
    const hit = scene.pick(event.clientX, event.clientY);
    setEditor(hit ? { kind: "new", ...hit, revision } : null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!scene || event.target !== event.currentTarget || event.metaKey || event.ctrlKey) return;
    const step = event.shiftKey ? ORBIT_STEP / 3 : ORBIT_STEP;
    const actions: Record<string, () => void> = {
      ArrowLeft: () => scene.orbit(step, 0),
      ArrowRight: () => scene.orbit(-step, 0),
      ArrowUp: () => scene.orbit(0, step),
      ArrowDown: () => scene.orbit(0, -step),
      "+": () => scene.zoom(0.8),
      "=": () => scene.zoom(0.8),
      "-": () => scene.zoom(1.25),
      f: fit,
      F: fit,
    };
    if (event.key === "Escape" && annotating) {
      event.preventDefault();
      setAnnotating(false);
      setEditor(null);
      return;
    }
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  const fitLabel = gt`Fit model to view`;
  const shadingLabel = gt`Shading: ${{ shading: messages(SHADING_LABELS[shading]) }}`;
  const presetLabel = gt`Camera preset: ${{ preset: messages(PRESET_LABELS[preset]) }}`;
  const annotateLabel = gt({
    context: "toggle that places numbered notes on a 3D model",
  })`Annotate`;
  const captureLabel = gt`Capture view`;
  const sendLabel = gt`Send to chat`;
  const sendDisabled = !entry || !canSend || editor !== null || capturing || sendHeld;
  const sendTooltip = entry ? sendLabel : gt`Add a pin or capture a view first`;
  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
    >
      {scene && compact ? (
        <div className="flex h-7 shrink-0 items-center truncate border-b px-4 text-xs text-muted-foreground">
          {props.formatStats?.(scene.summary) ?? modelStatsLabel(scene.summary, gt, locale)}
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <div
          ref={canvasRef}
          role="application"
          tabIndex={0}
          aria-label={gt`3D view of ${{ name: props.name }}. Drag or use the arrow keys to orbit, + and - to zoom, F to fit.`}
          onKeyDown={handleKeyDown}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          className={cn(
            "absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            annotating && "cursor-crosshair",
          )}
        />
        {scene ? (
          // `text-primary` gives the capture its pin colour, whatever the theme.
          <div
            ref={pinLayerRef}
            className="pointer-events-none absolute inset-0 overflow-hidden text-primary"
          >
            {notes.map((note) => (
              <ModelPin
                key={note.id}
                note={note}
                compact={compact}
                selected={editor?.kind === "edit" && editor.note.id === note.id}
                onSelect={() => setEditor({ kind: "edit", note })}
              />
            ))}
            {editorPin ? (
              <ModelPin
                note={{
                  id: "new",
                  number: entry?.nextNumber ?? 1,
                  text: "",
                  point: editorPin.point,
                  normal: editorPin.normal,
                  stale: false,
                }}
                compact={compact}
                selected
              />
            ) : null}
            {editor ? (
              <ModelNoteEditor
                key={editor.kind === "edit" ? editor.note.id : editor.point.join(",")}
                editor={editor}
                number={editor.kind === "edit" ? editor.note.number : (entry?.nextNumber ?? 1)}
                onCommit={commitEditor}
                onCancel={() => setEditor(null)}
                onDelete={editor.kind === "edit" ? () => deleteNote(editor.note.id) : undefined}
              />
            ) : null}
          </div>
        ) : null}
        {error ? (
          <div className="absolute inset-0 flex bg-background">
            <FileSurfaceFailure message={error} onRetry={props.onRetry} />
          </div>
        ) : scene ? null : (
          <div className="pointer-events-none absolute inset-0 flex">
            <FileSurfaceLoading />
          </div>
        )}
        {props.overlay}
        {!props.hideDock && (scene || props.dockLead) ? (
          <ViewerDockBar
            compact={compact}
            label={gt`3D view controls`}
            left={
              scene ? (
                <>
                  {props.dockLead?.(compact)}
                  {props.dockLead ? (
                    <div aria-hidden className="mx-0.5 h-4.5 w-px shrink-0 bg-border" />
                  ) : null}
                  <Menu>
                    <SharedTooltipTrigger
                      label={shadingLabel}
                      render={
                        <MenuTrigger
                          render={
                            <Button variant="ghost" size="icon-dock" aria-label={shadingLabel}>
                              <ContrastIcon />
                            </Button>
                          }
                        />
                      }
                    />
                    <MenuPopup side="top" align="start">
                      <MenuRadioGroup
                        value={shading}
                        onValueChange={(value: ModelShading) => changeShading(value)}
                      >
                        {(Object.keys(SHADING_LABELS) as ModelShading[]).map((value) => (
                          <MenuRadioItem key={value} value={value} closeOnClick>
                            {messages(SHADING_LABELS[value])}
                          </MenuRadioItem>
                        ))}
                      </MenuRadioGroup>
                    </MenuPopup>
                  </Menu>
                  <SharedTooltipTrigger
                    label={gt`Floor grid`}
                    render={
                      <Toggle
                        size="dock"
                        pressed={grid}
                        onPressedChange={toggleGrid}
                        aria-label={gt`Floor grid`}
                      >
                        <Grid3x3Icon />
                      </Toggle>
                    }
                  />
                  <Menu>
                    <SharedTooltipTrigger
                      label={presetLabel}
                      render={
                        <MenuTrigger
                          render={
                            <Button variant="ghost" size="icon-dock" aria-label={presetLabel}>
                              <Rotate3dIcon />
                            </Button>
                          }
                        />
                      }
                    />
                    <MenuPopup side="top" align="start">
                      <MenuRadioGroup
                        value={preset}
                        onValueChange={(value: ModelViewPreset) => changePreset(value)}
                      >
                        {MODEL_VIEW_PRESETS.map((value) => (
                          <MenuRadioItem key={value} value={value} closeOnClick>
                            {messages(PRESET_LABELS[value])}
                          </MenuRadioItem>
                        ))}
                      </MenuRadioGroup>
                    </MenuPopup>
                  </Menu>
                  <SharedTooltipTrigger
                    label={fitLabel}
                    render={
                      <Button variant="ghost" size="icon-dock" aria-label={fitLabel} onClick={fit}>
                        <MaximizeIcon />
                      </Button>
                    }
                  />
                </>
              ) : (
                props.dockLead?.(compact)
              )
            }
            right={
              notesTarget ? (
                scene ? (
                  <>
                    <SharedTooltipTrigger
                      label={annotateLabel}
                      render={
                        <Toggle
                          size="dock"
                          pressed={annotating}
                          onPressedChange={(pressed) => {
                            setAnnotating(pressed);
                            if (!pressed) setEditor(null);
                          }}
                          aria-label={annotateLabel}
                        >
                          <MapPinIcon />
                        </Toggle>
                      }
                    />
                    <SharedTooltipTrigger
                      label={captureLabel}
                      render={
                        <Button
                          variant={entry ? "ghost" : "default"}
                          size={compact ? "icon-dock" : "dock"}
                          aria-label={captureLabel}
                          onClick={captureView}
                          disabled={revision === null}
                        >
                          <CameraIcon />
                          {compact ? null : captureLabel}
                        </Button>
                      }
                    />
                    <SharedTooltipTrigger
                      label={sendTooltip}
                      render={
                        <span className="inline-flex">
                          <Button
                            variant={entry ? "default" : "ghost"}
                            size="icon-dock"
                            aria-label={sendLabel}
                            onClick={sendToChat}
                            disabled={sendDisabled}
                          >
                            <SendIcon />
                          </Button>
                        </span>
                      }
                    />
                  </>
                ) : (
                  <SharedTooltipTrigger
                    label={sendTooltip}
                    render={
                      <span className="inline-flex">
                        <Button variant="ghost" size="icon-dock" aria-label={sendLabel} disabled>
                          <SendIcon />
                        </Button>
                      </span>
                    }
                  />
                )
              ) : null
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function ModelPin(props: {
  readonly note: ModelNote;
  readonly compact: boolean;
  readonly selected: boolean;
  readonly onSelect?: () => void;
}) {
  const gt = useGT();
  const { note } = props;
  return (
    <button
      type="button"
      data-pin-point={[...note.point, ...note.normal].join(",")}
      tabIndex={props.onSelect ? 0 : -1}
      aria-label={
        note.stale
          ? gt`Stale note ${{ number: note.number }}: ${{ text: note.text }}`
          : gt`Note ${{ number: note.number }}: ${{ text: note.text }}`
      }
      onClick={props.onSelect}
      // Positioned after each frame by the viewer; hidden until then so it never flashes at 0,0.
      style={{ visibility: "hidden" }}
      className={cn(
        "pointer-events-auto absolute top-0 left-0 flex items-center justify-center rounded-full font-medium text-xs tabular-nums transition-opacity data-[facing=false]:opacity-45",
        props.compact ? "-mt-2.75 -ml-2.75 size-5.5" : "-mt-2.5 -ml-2.5 size-5",
        note.stale
          ? "border border-muted-foreground bg-black/60 text-muted-foreground"
          : "border-2 border-white bg-primary text-primary-foreground",
        props.selected && "ring-4 ring-primary/45",
      )}
    >
      {note.number}
    </button>
  );
}

const EDITOR_GAP = 16;
const EDITOR_MARGIN = 8;

/** Beside its pin, flipped to the left near the right edge and kept inside the pane. */
function editorTransform(
  at: { readonly x: number; readonly y: number },
  editor: HTMLElement,
  layer: HTMLElement,
) {
  const { offsetWidth: width, offsetHeight: height } = editor;
  const clamp = (value: number, size: number, room: number) =>
    Math.min(Math.max(value, EDITOR_MARGIN), Math.max(EDITOR_MARGIN, room - size - EDITOR_MARGIN));
  const right = at.x + EDITOR_GAP;
  const x = right + width <= layer.clientWidth - EDITOR_MARGIN ? right : at.x - EDITOR_GAP - width;
  return `translate(${clamp(x, width, layer.clientWidth)}px, ${clamp(at.y - height / 2, height, layer.clientHeight)}px)`;
}

/** Writes one pin's note: Enter saves, Escape cancels, and moving focus out of it saves too. */
function ModelNoteEditor(props: {
  readonly editor: NoteEditor;
  readonly number: number;
  /** False keeps the editor open with the text as typed. */
  readonly onCommit: (text: string) => boolean;
  readonly onCancel: () => void;
  readonly onDelete: (() => void) | undefined;
}) {
  const gt = useGT();
  const settledRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer places the editor in a layout effect that runs after this one's mount, and a hidden field cannot take focus
  useEffect(() => inputRef.current?.focus({ preventScroll: true }), []);
  const anchor =
    props.editor.kind === "edit"
      ? [...props.editor.note.point, ...props.editor.note.normal]
      : [...props.editor.point, ...props.editor.normal];
  const settle = (action: () => boolean | void) => {
    if (settledRef.current) return;
    settledRef.current = true;
    if (action() === false) settledRef.current = false;
  };
  const commit = () => settle(() => props.onCommit(inputRef.current?.value ?? ""));
  return (
    <div
      data-pin-point={anchor.join(",")}
      data-pin-editor=""
      style={{ visibility: "hidden" }}
      className="pointer-events-auto absolute top-0 left-0 flex w-60 max-w-[calc(100%-1rem)] items-center gap-1 rounded-lg border bg-popover p-1 shadow-lg/5"
      // Tabbing from the field to Delete stays inside the editor, so it does not save yet.
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) commit();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        settle(props.onCancel);
      }}
    >
      <Input
        ref={inputRef}
        size="compact"
        aria-label={gt`Note ${{ number: props.number }}`}
        placeholder={gt`Describe the change here`}
        maxLength={MODEL_NOTE_MAX_CHARS}
        defaultValue={props.editor.kind === "edit" ? props.editor.note.text : ""}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            commit();
          }
        }}
      />
      {props.onDelete ? (
        <Button
          variant="ghost-destructive"
          size="icon-xs"
          aria-label={gt`Delete note ${{ number: props.number }}`}
          // Safari does not focus a clicked button, so the field's blur would save and unmount it.
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => settle(props.onDelete ?? props.onCancel)}
        >
          <Trash2Icon />
        </Button>
      ) : null}
    </div>
  );
}
