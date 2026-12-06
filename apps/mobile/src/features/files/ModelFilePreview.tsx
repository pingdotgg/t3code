import {
  formatModelViewHash,
  type ModelCameraView,
  type ModelNote,
} from "@t3tools/client-runtime/model-preview/annotations";
import {
  formatModelDimensions,
  formatModelTriangles,
} from "@t3tools/client-runtime/model-preview/format";
import {
  MODEL_COMPANION_MAX_BYTES,
  MODEL_MAX_BYTES,
} from "@t3tools/client-runtime/model-preview/limits";
import type { ModelSummary } from "@t3tools/client-runtime/model-preview/load";
import type { ModelShading, ModelViewPreset } from "@t3tools/client-runtime/model-preview/scene";
import { zipErrorText } from "@t3tools/client-runtime/zip/error-messages";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import type { ModelPreviewKind } from "@t3tools/shared/filePreview";
import { fetch } from "expo/fetch";
import { File } from "expo-file-system";
import { msg, part, plural, T, useGT, useMessages, type useGT as UseGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { WebView } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { useContentBottomInset, useContentTopInset } from "../../components/ui/useBarInset";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { refreshAssetGrant } from "../../state/assets";
import { getComposerDraftSnapshot, useComposerDraft } from "../../state/use-composer-drafts";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { ModelComposer } from "./ModelComposer";
import { ModelViewerBridge } from "./model-viewer-bridge";
import { modelViewerDocument } from "./model-viewer-document";
import { modelViewerScript } from "./model-viewer-script";
import {
  isModelTransferTooLargeError,
  modelByteBudget,
  modelStream,
  modelViewerEvent,
  ModelTransferTooLargeError,
  type ModelByteBudget,
  type ModelViewerEvent,
  type ModelViewerFailureCode,
} from "./model-viewer-protocol";
import {
  addModelPin,
  draftModelAnnotations,
  draftModelNotes,
  editModelNote,
  editModelNoteText,
  modelNotesFile,
  newModelNotesEntry,
  sendComposerDraft,
  staleModelNotes,
  updateModelNotes,
  writeModelCapture,
  type ModelNotesEntry,
} from "./modelNotes";

type Failure = ModelViewerFailureCode | "unavailable" | "crashed";

const STARTUP_TIMEOUT_MS = 15_000;
const FIRST_PAGE = { attempt: 0, ready: false, recoveries: 0, crashed: false };
const NO_NOTES: ReadonlyArray<ModelNote> = [];
// A crashed or silent page is replaced once by itself before the viewer asks for a retry.
const AUTOMATIC_RECOVERIES = 1;

const SHADING_LABELS: Record<ModelShading, string> = {
  shaded: msg("Shaded"),
  clay: msg("Clay"),
  wireframe: msg("Wireframe"),
};
const PRESET_LABELS: Record<ModelViewPreset | "fit", string> = {
  iso: msg("Iso"),
  front: msg("Front"),
  back: msg("Back"),
  left: msg("Left"),
  right: msg("Right"),
  top: msg("Top"),
  fit: msg("Fit"),
};
const PRESETS = ["iso", "front", "back", "left", "right", "top"] as const;

const MODEL_FAILURE_MESSAGES = {
  "model-invalid": msg("This 3D model could not be read."),
  "model-too-large": msg("This 3D model is too large to preview."),
  "model-missing-data": msg("This 3D model's geometry data is missing or outside the workspace."),
  "model-webgl-unavailable": msg("3D previews need WebGL, which is unavailable."),
  unavailable: msg("The 3D model could not be downloaded."),
  crashed: msg("The 3D viewer stopped."),
};

const modelFailureText = (failure: Failure, resolve: ReturnType<typeof useMessages>) =>
  Object.hasOwn(MODEL_FAILURE_MESSAGES, failure)
    ? resolve(MODEL_FAILURE_MESSAGES[failure as keyof typeof MODEL_FAILURE_MESSAGES])
    : zipErrorText(failure as Parameters<typeof zipErrorText>[0], resolve);

/** `6 meshes · 12.8k tris · 124 × 80 × 92 mm`, for the stats bar under the header. */
const modelStatsLabel = (
  summary: ModelSummary,
  gt: ReturnType<typeof UseGT>,
  locale: string | undefined,
) =>
  gt`${plural(
    { count: summary.meshes },
    {
      one: part`${{ count: summary.meshes }} mesh`,
      other: part`${{ count: summary.meshes }} meshes`,
    },
  )} · ${{ triangles: formatModelTriangles(summary.triangles, locale) }} tris · ${{
    dimensions: formatModelDimensions(summary, locale),
  }}`;

const isLocalUri = (uri: string) => /^(file|content):/.test(uri);

/** Bytes of a signed URL or a local file, read a little at a time and refused past `budget`. */
async function openByteReader(uri: string, budget: ModelByteBudget, signal: AbortSignal) {
  if (isLocalUri(uri)) {
    const file = new File(uri);
    if ((file.size ?? 0) > budget.remaining) throw new ModelTransferTooLargeError();
    return file.readableStream().getReader();
  }
  const response = await fetch(uri, { signal });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Model request failed (${response.status}).`);
  }
  if (Number(response.headers.get("content-length")) > budget.remaining) {
    void response.body.cancel().catch(() => undefined);
    throw new ModelTransferTooLargeError();
  }
  return response.body.getReader();
}

export function DockButton(props: {
  readonly label: string;
  readonly icon?: AppSymbolName;
  readonly text?: string;
  readonly active?: boolean;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.active === true, disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "h-[30px] flex-row items-center justify-center gap-1",
        props.text ? (props.primary ? "px-3" : "px-2") : "w-[34px]",
        props.primary ? "rounded-[10px] bg-primary" : "rounded-[9px]",
        props.active && "bg-grouped-card",
        props.disabled && "opacity-50",
      )}
    >
      {props.icon ? (
        <SymbolView
          name={props.icon}
          size={props.text ? 14 : 16}
          tintColorClassName={props.primary ? "accent-primary-foreground" : "accent-foreground"}
        />
      ) : null}
      {props.text ? (
        <Text
          className={cn(
            "text-[13px] font-medium",
            props.primary ? "text-primary-foreground" : "text-foreground",
          )}
        >
          {props.text}
        </Text>
      ) : null}
    </Pressable>
  );
}

/** One model load: the source it reads, the companions it read and their shared allowance. */
interface ActiveLoad {
  readonly id: number;
  readonly uri: string;
  readonly workspace: ModelFilePreviewProps["workspace"];
  readonly environmentId: EnvironmentId | null;
  readonly controller: AbortController;
  readonly companionBudget: ModelByteBudget;
  /** Each companion's server revision, checked later to tell when one changed. */
  readonly companions: Map<string, string>;
}

interface ModelFilePreviewProps {
  readonly name: string;
  readonly format: ModelPreviewKind;
  /** A signed asset URL or a local file; null while it resolves. A new URL reloads in place. */
  readonly uri: string | null;
  readonly environmentId: EnvironmentId | null;
  /** Identifies a chat attachment's notes apart from other files with the same name. */
  readonly attachmentKey: string;
  /** The model's workspace path and how to sign its companions; null for chat attachments. */
  readonly workspace: {
    readonly path: string;
    readonly resource: (path: string) => AssetResource;
  } | null;
  /** The composer draft pins are written to; null where nothing can receive them. */
  readonly draftKey: string | null;
  /** A camera to open at, from an `Open view` or `#view=` link. */
  readonly initialView: ModelCameraView | null;
  /** Bumped while the file stays open; each bump re-checks the companions the scene read. */
  readonly changeCheck?: number;
  /** Mints a fresh URL after a failed load; a failed signed URL cannot be refetched. */
  readonly onRetry: () => void;
  /** Opens the thread, for a send no mounted composer can take. */
  readonly onOpenThread?: () => void;
  /** Controls placed first in the dock, such as a `.blend`'s Viewport and Camera Render switch. */
  readonly dockLead?: ReactNode;
  /** Drawn over the viewport, under the dock. */
  readonly overlay?: ReactNode;
  readonly hideDock?: boolean;
  /** The stats bar's text, when the file has its own facts to show. */
  readonly statsLabel?: (summary: ModelSummary | null) => string;
  /** Shown while no scene has loaded yet. */
  readonly loadingLabel?: string;
}

/**
 * Interactive glTF, OBJ, STL and 3MF preview for phones and tablets. The shared `ModelScene`
 * draws in a bundled WebView page; this view streams the file and its workspace companions into
 * it, owns the dock, and writes pins to the composer draft as numbered notes with a capture.
 */
export function ModelFilePreview(props: ModelFilePreviewProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const topInset = useContentTopInset();
  const bottomInset = useContentBottomInset();
  const { themeVariables } = useAppearancePreferences();
  const background = themeVariables["--color-model-canvas"];
  const [bridge] = useState(() => new ModelViewerBridge());
  const [page, setPage] = useState(FIRST_PAGE);
  // A failure belongs to the source that failed; a fresh URL loads again by itself.
  const [loadFailure, setLoadFailure] = useState<{
    readonly failure: Failure;
    readonly uri: string | null;
  } | null>(null);
  // Retry waits for the route's fresh URL rather than refetching the one that failed.
  const [retriedUri, setRetriedUri] = useState<string | null>(null);
  const waitingForFreshUri = retriedUri !== null && retriedUri === props.uri;
  const failure: Failure | null = page.crashed
    ? "crashed"
    : loadFailure && loadFailure.uri === props.uri
      ? loadFailure.failure
      : null;
  const [summary, setSummary] = useState<ModelSummary | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const [shading, setShading] = useState<ModelShading>("shaded");
  const [grid, setGrid] = useState(true);
  const [preset, setPreset] = useState<ModelViewPreset>("iso");
  const [annotating, setAnnotating] = useState(false);
  const [focusNoteId, setFocusNoteId] = useState<string | null>(null);
  const [captureFailed, setCaptureFailed] = useState(false);
  // Notes whose first capture is still on its way; the draft takes them with that capture.
  const [pending, setPendingState] = useState<ModelNotesEntry | null>(null);
  const pendingRef = useRef<ModelNotesEntry | null>(null);
  const viewRef = useRef<ModelCameraView | null>(null);
  const loadIdRef = useRef(0);
  const startupTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeLoad = useRef<ActiveLoad | null>(null);
  const shownCompanions = useRef<ReadonlyMap<string, string>>(new Map());
  // The page whose dock choices were re-applied, and the `Open view` camera already shown.
  const dockPage = useRef(-1);
  const shownInitialView = useRef<string | null>(null);
  // Only the newest capture lands; one taken before a reload, a removal or a send is dropped.
  const captureSequence = useRef(0);
  const [document] = useState(() => modelViewerDocument(modelViewerScript(), background));
  const workspacePath = props.workspace?.path ?? null;
  const draftKey = props.draftKey;
  const notesFile = modelNotesFile({ path: workspacePath, attachmentKey: props.attachmentKey });
  const draft = useComposerDraft(draftKey);
  const saved = draftKey ? draftModelNotes(draft, notesFile) : null;
  const entry = saved ?? pending;
  const annotation = saved
    ? (draftModelAnnotations(draft).find(
        (candidate) => candidate.record.annotationId === saved.annotationId,
      ) ?? null)
    : null;
  const notes = entry?.notes ?? NO_NOTES;
  const loaded = summary !== null && failure === null;

  const setPending = (next: ModelNotesEntry | null) => {
    pendingRef.current = next;
    setPendingState(next);
  };
  /** The notes as they are now: the draft's, or those still waiting for their first capture. */
  const latestNotes = (): ModelNotesEntry | null => {
    if (!draftKey) return null;
    const stored = draftModelNotes(getComposerDraftSnapshot(draftKey), notesFile);
    if (stored) return stored;
    return pendingRef.current?.file === notesFile ? pendingRef.current : null;
  };
  /** Applies `change` to the latest notes, wherever they are held. */
  const changeNotes = (change: (entry: ModelNotesEntry) => ModelNotesEntry) => {
    const current = latestNotes();
    if (!current || !draftKey) return null;
    if (current === pendingRef.current) {
      const next = change(current);
      setPending(next);
      return next;
    }
    updateModelNotes(draftKey, current.annotationId, change);
    return latestNotes();
  };

  const clearStartupTimer = () => {
    if (startupTimer.current !== null) clearTimeout(startupTimer.current);
    startupTimer.current = null;
  };
  /** Replaces a page that crashed or never started, once, before asking for a retry. */
  const recover = () => {
    clearStartupTimer();
    setSummary(null);
    setPage((current) =>
      current.recoveries >= AUTOMATIC_RECOVERIES
        ? { ...current, crashed: true }
        : {
            attempt: current.attempt + 1,
            ready: false,
            recoveries: current.recoveries + 1,
            crashed: false,
          },
    );
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the startup timer and drops captures still in flight when the viewer closes
  useEffect(
    () => () => {
      if (startupTimer.current !== null) clearTimeout(startupTimer.current);
      captureSequence.current += 1;
    },
    [],
  );

  const loadFailed = useEffectEvent((cause: unknown, uri: string) => {
    setLoadFailure({
      failure: isModelTransferTooLargeError(cause) ? "model-too-large" : "unavailable",
      uri,
    });
  });
  const startLoad = useEffectEvent((id: number, uri: string, controller: AbortController) => {
    activeLoad.current = {
      id,
      uri,
      workspace: props.workspace,
      environmentId: props.environmentId,
      controller,
      companionBudget: modelByteBudget(MODEL_COMPANION_MAX_BYTES),
      companions: new Map(),
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams the model's bytes into the WebView page, cancelling on unmount, source change or a new page
  useEffect(() => {
    if (!page.ready || props.uri === null || failure !== null || waitingForFreshUri) return;
    const uri = props.uri;
    const id = ++loadIdRef.current;
    const stream = modelStream(id);
    const controller = new AbortController();
    const budget = modelByteBudget(MODEL_MAX_BYTES);
    startLoad(id, uri, controller);
    bridge.post({ type: "load", id, format: props.format, path: workspacePath });
    void bridge
      .sendStream(
        stream,
        (signal) => openByteReader(uri, budget, signal),
        budget,
        controller.signal,
      )
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        bridge.post({ type: "end", stream, ok: false });
        loadFailed(cause, uri);
      });
    return () => {
      controller.abort();
      bridge.post({ type: "cancel", id });
    };
  }, [
    bridge,
    page.ready,
    props.uri,
    props.format,
    workspacePath,
    failure,
    waitingForFreshUri,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reads the same source again after a companion changed on disk
    reloads,
  ]);

  const answerCompanion = (stream: string, path: string) => {
    const load = activeLoad.current;
    const workspace = load?.workspace;
    const environmentId = load?.environmentId;
    if (!load || !workspace || !environmentId) {
      bridge.post({ type: "end", stream, ok: false });
      return;
    }
    const { signal } = load.controller;
    void bridge
      .sendStream(
        stream,
        async (abort) => {
          const grant = await refreshAssetGrant(environmentId, workspace.resource(path), abort);
          if (!grant) throw new Error("The companion file is unavailable.");
          if (grant.fileRevision !== null) load.companions.set(path, grant.fileRevision);
          return openByteReader(grant.url, load.companionBudget, abort);
        },
        // Every companion of this load draws on one allowance, charged before bytes cross.
        load.companionBudget,
        signal,
      )
      .catch(() => {
        if (!signal.aborted) bridge.post({ type: "end", stream, ok: false });
      });
  };

  /** Reloads in place once a companion the scene read has changed on the server. */
  const checkCompanions = useEffectEvent((signal: AbortSignal) => {
    const shown = shownCompanions.current;
    const workspace = props.workspace;
    const environmentId = props.environmentId;
    if (shown.size === 0 || !workspace || !environmentId || !loaded) return;
    void Promise.all(
      Array.from(shown, async ([path, shownRevision]) => {
        const grant = await refreshAssetGrant(
          environmentId,
          workspace.resource(path),
          signal,
        ).catch(() => null);
        return grant?.fileRevision != null && grant.fileRevision !== shownRevision;
      }),
    ).then((changed) => {
      if (!signal.aborted && changed.includes(true) && shownCompanions.current === shown) {
        setReloads((value) => value + 1);
      }
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server whether the companions the scene read changed on disk
  useEffect(() => {
    if (!props.changeCheck) return;
    const controller = new AbortController();
    checkCompanions(controller.signal);
    return () => controller.abort();
  }, [props.changeCheck]);

  const foreground = themeVariables["--color-foreground"];
  const pinColor = themeVariables["--color-primary"];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the WebView page draws its background, grid and pins in the current theme
  useEffect(() => {
    if (page.ready) bridge.post({ type: "theme", background, foreground, pin: pinColor });
  }, [bridge, page.ready, background, foreground, pinColor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the notes' pins into the WebView page, which moves them after every frame without React
  useEffect(() => {
    if (!loaded) return;
    bridge.post({
      type: "pins",
      pins: notes.map(({ id, number, point, normal, stale }) => ({
        id,
        number,
        point,
        normal,
        stale,
      })),
      activeId: focusNoteId,
    });
  }, [bridge, loaded, notes, focusNoteId]);

  // Compared by value: the route parses `#view=` on every render, so the object is new each time.
  const initialViewKey = props.initialView ? formatModelViewHash(props.initialView) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an `Open view` link moves the camera once; a reload keeps the camera the user moved to
  useEffect(() => {
    if (!loaded || !props.initialView || shownInitialView.current === initialViewKey) return;
    shownInitialView.current = initialViewKey;
    bridge.post({ type: "view", view: props.initialView });
  }, [bridge, loaded, props.initialView, initialViewKey]);

  /**
   * Captures the latest notes' pins and writes the image with its camera. A capture that a newer
   * one replaced, or whose notes were sent, removed or reloaded meanwhile, is dropped.
   */
  const requestCapture = () => {
    const current = latestNotes();
    if (!current || !draftKey) return;
    const sequence = ++captureSequence.current;
    const loadId = loadIdRef.current;
    setCaptureFailed(false);
    void bridge
      .capture(
        current.notes
          .filter((note) => !note.stale)
          .map(({ number, point, normal }) => ({ number, point, normal })),
      )
      .then((captured) => {
        if (sequence !== captureSequence.current) return;
        // The model changed under the capture; take it again on the replacement.
        if (loadId !== loadIdRef.current) {
          requestCapture();
          return;
        }
        if (!captured) {
          setCaptureFailed(true);
          return;
        }
        const latest = latestNotes();
        if (latest?.annotationId !== current.annotationId) return;
        const first = latest === pendingRef.current;
        writeModelCapture(draftKey, latest.annotationId, first ? latest : null, captured);
        // Written, or refused with an alert: either way the draft decides from here.
        if (first) setPending(null);
      });
  };

  const placePin = (point: ModelNote["point"], normal: ModelNote["normal"]) => {
    if (!draftKey || !viewRef.current || revision === null) return;
    const note: ModelNote = { id: uuidv4(), number: 0, text: "", point, normal, stale: false };
    if (!latestNotes()) {
      setPending(
        newModelNotesEntry({
          file: notesFile,
          name: props.name,
          path: workspacePath,
          revision,
          view: viewRef.current,
        }),
      );
    }
    const next = changeNotes((current) => addModelPin(current, note));
    if (!next?.notes.some((candidate) => candidate.id === note.id)) return;
    setFocusNoteId(note.id);
    requestCapture();
  };

  const removeNote = (noteId: string) => {
    if (focusNoteId === noteId) setFocusNoteId(null);
    const current = latestNotes();
    if (!current || !draftKey) return;
    if (current === pendingRef.current) changeNotes((e) => editModelNoteText(e, noteId, null));
    else if (!editModelNote(draftKey, current.annotationId, noteId, null)) return;
    requestCapture();
  };

  const captureView = () => {
    if (!draftKey || !viewRef.current || revision === null) return;
    if (!latestNotes()) {
      setPending(
        newModelNotesEntry({
          file: notesFile,
          name: props.name,
          path: workspacePath,
          revision,
          view: viewRef.current,
        }),
      );
    }
    requestCapture();
  };

  const onLoaded = (event: Extract<ModelViewerEvent, { type: "loaded" }>) => {
    const previousView = viewRef.current;
    setSummary(event.summary);
    setRevision(event.revision);
    viewRef.current = event.view;
    shownCompanions.current = activeLoad.current?.companions ?? new Map();
    // A changed file keeps its notes but marks the pins placed on it before as stale.
    changeNotes((current) => staleModelNotes(current, event.revision));
    if (dockPage.current === page.attempt) return;
    // A replacement page starts from its defaults; give it the dock's choices again, once.
    const firstPage = dockPage.current === -1;
    dockPage.current = page.attempt;
    if (shading !== "shaded") bridge.post({ type: "shading", shading });
    if (!grid) bridge.post({ type: "grid", visible: false });
    if (annotating) bridge.post({ type: "annotate", on: true });
    // A replacement page opens where the user left the camera, not at a preset.
    if (!firstPage && previousView) bridge.post({ type: "view", view: previousView });
  };

  const onMessage = (data: string) => {
    const event = modelViewerEvent(data);
    if (!event || bridge.receive(event)) return;
    switch (event.type) {
      case "ready":
        clearStartupTimer();
        setPage((current) => ({ ...current, ready: true }));
        return;
      case "crashed":
        recover();
        return;
      case "companion":
        answerCompanion(event.stream, event.path);
        return;
      case "loaded":
        if (event.id === loadIdRef.current) onLoaded(event);
        return;
      case "failed":
        if (event.id === loadIdRef.current) {
          setLoadFailure({ failure: event.code, uri: activeLoad.current?.uri ?? null });
        }
        return;
      case "view":
        viewRef.current = event.view;
        return;
      case "pick":
        placePin(event.point, event.normal);
        return;
      case "pin":
        setFocusNoteId(event.id);
        return;
    }
  };

  const retry = () => {
    // A local file reads again as it is; a signed URL waits for the route to mint a fresh one.
    setRetriedUri(props.uri !== null && !isLocalUri(props.uri) ? props.uri : null);
    setLoadFailure(null);
    setSummary(null);
    setPage((current) => ({ ...FIRST_PAGE, attempt: current.attempt + 1 }));
    props.onRetry();
  };

  const changeShading = (next: ModelShading) => {
    setShading(next);
    bridge.post({ type: "shading", shading: next });
  };
  const toggleGrid = () => {
    setGrid(!grid);
    bridge.post({ type: "grid", visible: !grid });
  };
  const changePreset = (next: ModelViewPreset | "fit") => {
    if (next !== "fit") setPreset(next);
    bridge.post({ type: "preset", preset: next });
  };
  const toggleAnnotate = () => {
    setAnnotating(!annotating);
    bridge.post({ type: "annotate", on: !annotating });
  };
  const canNote = draftKey !== null;

  return (
    <KeyboardAvoidingView
      behavior="padding"
      className="flex-1 bg-model-canvas"
      style={{ paddingTop: topInset }}
    >
      <View className="h-7 justify-center border-b border-border bg-screen ps-4">
        <Text numberOfLines={1} className="text-xs text-foreground-muted">
          {(props.statsLabel?.(summary) ?? (summary ? modelStatsLabel(summary, gt, locale) : "")) ||
            " "}
        </Text>
      </View>
      <View className="flex-1">
        {failure === null ? (
          <WebView<object>
            key={page.attempt}
            ref={(view) => bridge.attach(view ? (script) => view.injectJavaScript(script) : null)}
            source={{
              html: document,
              baseUrl: Platform.OS === "android" ? "https://localhost/" : "file:///",
            }}
            originWhitelist={["*"]}
            scrollEnabled={false}
            bounces={false}
            overScrollMode="never"
            contentInsetAdjustmentBehavior="never"
            setSupportMultipleWindows={false}
            style={{ flex: 1, backgroundColor: background }}
            onLoadStart={() => {
              clearStartupTimer();
              startupTimer.current = setTimeout(recover, STARTUP_TIMEOUT_MS);
            }}
            onContentProcessDidTerminate={recover}
            onRenderProcessGone={recover}
            onShouldStartLoadWithRequest={(request) =>
              request.url === "about:blank" ||
              request.url === "https://localhost/" ||
              request.url === "file:///"
            }
            onMessage={(event) => onMessage(event.nativeEvent.data)}
          />
        ) : (
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt`3D preview unavailable`}
              detail={modelFailureText(failure, messages)}
              actionLabel={gt`Try again`}
              onAction={retry}
            />
          </View>
        )}
        {failure === null && !loaded ? (
          <View pointerEvents="none" className="absolute inset-0 items-center justify-center gap-3">
            <AppActivityIndicator />
            <Text className="text-sm text-foreground-muted">
              {props.loadingLabel ?? <T>Loading 3D model…</T>}
            </Text>
          </View>
        ) : null}
        {props.overlay}
        {!props.hideDock && (loaded || props.dockLead) ? (
          <View pointerEvents="box-none" className="absolute inset-x-0 bottom-3 gap-2 px-3">
            {loaded && captureFailed ? (
              <View className="items-center">
                <View
                  accessibilityRole="alert"
                  className="max-w-[364px] flex-row items-center gap-2 rounded-xl border border-border bg-card/95 py-1 pe-1 ps-3"
                >
                  <Text className="min-w-0 shrink text-[13px] text-foreground-muted">
                    <T>The view could not be captured.</T>
                  </Text>
                  <DockButton
                    label={gt`Fit the model in view`}
                    text={messages(PRESET_LABELS.fit)}
                    onPress={() => changePreset("fit")}
                  />
                  <DockButton
                    label={gt`Capture again`}
                    text={gt`Try again`}
                    primary
                    onPress={requestCapture}
                  />
                </View>
              </View>
            ) : null}
            <View pointerEvents="box-none" className="flex-row items-center justify-between gap-2">
              <View className="h-[38px] flex-row items-center gap-0.5 rounded-xl border border-border bg-card/95 p-1">
                {props.dockLead}
                {loaded ? (
                  <>
                    {props.dockLead ? <View className="mx-0.5 h-[18px] w-px bg-border" /> : null}
                    <Menu
                      title={gt`Shading`}
                      actions={(["shaded", "clay", "wireframe"] as const).map((id) => ({
                        id,
                        title: messages(SHADING_LABELS[id]),
                        state: id === shading ? ("on" as const) : ("off" as const),
                      }))}
                      onPressAction={({ nativeEvent }) => {
                        const next = nativeEvent.event;
                        if (next === "shaded" || next === "clay" || next === "wireframe") {
                          changeShading(next);
                        }
                      }}
                    >
                      <DockButton
                        label={gt`Shading: ${{ shading: messages(SHADING_LABELS[shading]) }}`}
                        icon="circle.lefthalf.filled"
                      />
                    </Menu>
                    <DockButton
                      label={gt`Floor grid`}
                      icon="square.grid.3x3"
                      active={grid}
                      onPress={toggleGrid}
                    />
                    <Menu
                      title={gt`Camera`}
                      actions={PRESETS.map((id) => ({
                        id,
                        title: messages(PRESET_LABELS[id]),
                        state: id === preset ? ("on" as const) : ("off" as const),
                      }))}
                      onPressAction={({ nativeEvent }) => {
                        const next = PRESETS.find((id) => id === nativeEvent.event);
                        if (next) changePreset(next);
                      }}
                    >
                      <DockButton
                        label={gt`Camera preset: ${{ preset: messages(PRESET_LABELS[preset]) }}`}
                        icon="rotate.3d"
                      />
                    </Menu>
                    <DockButton
                      label={gt`Fit model to view`}
                      icon="arrow.up.left.and.arrow.down.right"
                      onPress={() => changePreset("fit")}
                    />
                  </>
                ) : null}
              </View>
              {canNote ? (
                <View className="h-[38px] flex-row items-center gap-0.5 rounded-xl border border-border bg-card/95 p-1">
                  {loaded ? (
                    <>
                      <DockButton
                        label={gt`Annotate`}
                        icon="mappin"
                        active={annotating}
                        onPress={toggleAnnotate}
                      />
                      <DockButton
                        label={gt`Capture view`}
                        icon="camera"
                        primary={saved === null && !annotating}
                        onPress={captureView}
                      />
                      <DockButton
                        label={gt`Send to chat`}
                        icon="paperplane"
                        primary={saved !== null}
                        disabled={saved === null}
                        onPress={() => {
                          if (!draftKey || saved === null) return;
                          if (!sendComposerDraft(draftKey)) props.onOpenThread?.();
                        }}
                      />
                    </>
                  ) : (
                    <DockButton label={gt`Send to chat`} icon="paperplane" disabled />
                  )}
                </View>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
      {draftKey ? (
        <View className="bg-screen" style={{ paddingBottom: bottomInset }}>
          <ModelComposer
            draftKey={draftKey}
            environmentId={props.environmentId}
            annotation={annotation}
            focusNoteId={focusNoteId}
            onRemoveNote={removeNote}
            onSent={() => setFocusNoteId(null)}
            onOpenThread={props.onOpenThread}
          />
        </View>
      ) : (
        <View style={{ height: bottomInset }} />
      )}
    </KeyboardAvoidingView>
  );
}
