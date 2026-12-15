import { getAddProjectInitialQuery } from "@t3tools/client-runtime/operations/projects";
import {
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
} from "@t3tools/client-runtime/state/projects";
import { useAtomValue } from "@effect/atom-react";
import { resolvePastedPath } from "@t3tools/shared/path";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  FolderIcon,
  FolderPlusIcon,
  PaletteIcon,
  SquarePenIcon,
} from "lucide-react";
import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  useCommandPaletteMount,
  useCommandPalettePopupMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import type { MessageResolver } from "../i18n/messages";
import { resolveShortcutCommand } from "../keybindings";
import { trackRequiredChunkLoad } from "../lib/chunkReloadGuard";
import { cn } from "../lib/utils";
import { restoreWorkspaceFocusFromPalette } from "../lib/workspaceFocus";
import { useEnvironments } from "../state/environments";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import {
  ADD_PROJECT_ENTRY_GROUP,
  ADDON_ICON_CLASS,
  createCommandPaletteSearchState,
  getCommandPaletteInputPlaceholder,
  getEnvironmentBrowsePlatform,
  isCommandPaletteHeldKey,
  isSubmenuBackKey,
  NEW_THREAD_IN_GROUP,
  reduceCommandPaletteSearchState,
  type CommandPaletteHeldKey,
  type CommandPaletteOpenIntent,
  type CommandPaletteReturnContext,
  type CommandPaletteSearchState,
  type CommandPaletteView,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import {
  CommandPaletteContent,
  readInputSelection,
  type PendingInputSelection,
} from "./CommandPaletteContent";
import { CommandDialog, CommandDialogPopup } from "./ui/command";
import { Spinner } from "./ui/spinner";

interface CommandPaletteSessionProps {
  readonly mode: SearchOverlayMode;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openChildSearch: (
    mode: "files" | "content",
    context: CommandPaletteReturnContext,
  ) => void;
  readonly initialContext: CommandPaletteReturnContext | undefined;
}

export interface CommandPaletteViewsProps extends CommandPaletteSessionProps {
  /** What the session held when the views loaded, edits made while loading included. */
  readonly initialSearch: CommandPaletteSearchState;
  /** The caret or selection the loading input held, so the next edit lands where it would have. */
  readonly initialSelection: PendingInputSelection | null;
  /** Keys pressed on this search while the views loaded, for the loaded input to act on in order. */
  readonly heldKeys: ReadonlyArray<CommandPaletteHeldKey>;
}

const NO_HELD_KEYS: ReadonlyArray<CommandPaletteHeldKey> = [];

type CommandPaletteViews = (props: CommandPaletteViewsProps) => ReactNode;

let loadedViews: CommandPaletteViews | undefined;
let viewsLoad: Promise<CommandPaletteViews> | undefined;

function loadCommandPaletteViews(): Promise<CommandPaletteViews> {
  viewsLoad ??= trackRequiredChunkLoad(() => import("./CommandPalette")).then(
    (module) => (loadedViews = module.CommandPaletteViews),
    (error: unknown) => {
      viewsLoad = undefined;
      throw error;
    },
  );
  return viewsLoad;
}

/** The submenu an open intent starts in; its groups resolve while rendering. */
function openIntentView(
  intent: CommandPaletteOpenIntent | null,
  resolve: MessageResolver,
): CommandPaletteView | null {
  switch (intent?.kind) {
    case "add-project":
      return {
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: ADD_PROJECT_ENTRY_GROUP, label: "", items: [] }],
      };
    case "new-thread-in":
      return {
        addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: NEW_THREAD_IN_GROUP, label: resolve(msg("Projects")), items: [] }],
      };
    case "change-theme":
      return {
        addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: "themes", label: resolve(msg("Change theme")), items: [] }],
      };
    case "search":
    case "change-workspace-folder":
    case undefined:
      return null;
  }
}

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
  const setOpen = (open: boolean) => dispatchCommandPalette({ _tag: "SetOpen", open });
  const openChildSearch = (mode: "files" | "content", context: CommandPaletteReturnContext) =>
    dispatchCommandPalette({ _tag: "OpenChildSearch", mode, context });
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <CommandDialog
        open={state.open}
        onOpenChange={(open, eventDetails) => {
          // Held Escape emits repeat keydowns; only a fresh press should step back or close.
          if (!open && eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
            eventDetails.cancel();
            return;
          }
          if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
            eventDetails.cancel();
            dispatchCommandPalette({ _tag: "BackToCommand" });
            return;
          }
          setOpen(open);
        }}
      >
        <div className="contents" inert={state.open}>
          {children}
        </div>
        <CommandPaletteDialog
          mode={state.mode}
          session={state.session}
          openIntent={state.openIntent}
          setOpen={setOpen}
          openChildSearch={openChildSearch}
          initialContext={state.restoredSearch}
        />
      </CommandDialog>
    </ComposerHandleContext>
  );
}

function CommandPalettePopupMountMarker() {
  useCommandPalettePopupMount();
  return null;
}

function CommandPaletteDialog(props: CommandPaletteSessionProps & { readonly session: number }) {
  const gt = useGT();
  const composerHandleRef = useComposerHandleContext();
  const { session, ...sessionProps } = props;

  return (
    <CommandDialogPopup
      aria-label={
        props.mode === "files"
          ? gt`File picker`
          : props.mode === "content"
            ? gt`Search project contents`
            : gt`Command palette`
      }
      className={cn("overflow-hidden", props.mode === "content" && "h-105")}
      data-command-palette="true"
      data-palette-mode={props.mode}
      data-testid="command-palette"
      finalFocus={() => {
        if (restoreWorkspaceFocusFromPalette()) return false;
        const returnFocus = getCommandPaletteReturnFocus();
        if (returnFocus === false) return false;
        const composer = composerHandleRef?.current;
        // Behind the Settings modal the composer is inert and cannot take focus.
        if (!composer || document.querySelector("[data-app-modal]")) return returnFocus;
        composer.focusAtEnd();
        return false;
      }}
      onBackdropPointerDown={() => {
        props.setOpen(false);
      }}
    >
      <CommandPalettePopupMountMarker />
      <CommandPaletteSession
        key={props.mode === "command" ? session : props.mode}
        {...sessionProps}
      />
    </CommandDialogPopup>
  );
}

/**
 * Owns the session's search until the views load, so the input takes typing and
 * Backspace from the first keystroke and hands the result to the loaded view.
 */
function CommandPaletteSession(props: CommandPaletteSessionProps) {
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const [Views, setViews] = useState(() => loadedViews);
  const [loadFailure, setLoadFailure] = useState<{ readonly error: unknown } | null>(null);
  // Swapping inputs mid-composition would discard the uncommitted text.
  const [isComposing, setIsComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selection, setSelection] = useState<PendingInputSelection | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  // Kept with the search they were pressed on; any later edit or step back replaces it and drops them.
  const [held, setHeld] = useState<{
    readonly search: CommandPaletteSearchState;
    readonly keys: ReadonlyArray<CommandPaletteHeldKey>;
  } | null>(null);
  // Keyed by palette session: the intent and restored search only seed this
  // mount, and closing must not change what the closing palette shows.
  const [workspaceFolderOwner] = useState(() =>
    props.mode === "command" && props.openIntent?.kind === "change-workspace-folder"
      ? { environmentId: props.openIntent.target.thread.environmentId }
      : null,
  );
  const workspaceFolderEnvironment = workspaceFolderOwner
    ? environments.find(
        (environment) => environment.environmentId === workspaceFolderOwner.environmentId,
      )
    : undefined;
  const [search, dispatchSearch] = useReducer(reduceCommandPaletteSearchState, null, () => {
    if (props.mode !== "command") return createCommandPaletteSearchState();
    if (props.initialContext) return createCommandPaletteSearchState(props.initialContext.query);
    const view = openIntentView(props.openIntent, messages);
    if (view) return { query: "", views: [{ view, parentQuery: "" }] };
    if (props.openIntent?.kind === "search") {
      return createCommandPaletteSearchState(props.openIntent.query);
    }
    if (workspaceFolderOwner === null) return createCommandPaletteSearchState();
    const path = getAddProjectInitialQuery(
      workspaceFolderEnvironment?.serverConfig?.settings.addProjectBaseDirectory,
    );
    return createCommandPaletteSearchState(isExplicitRelativeProjectPath(path) ? "~/" : path);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The views arrive from a chunk request; its result is the only thing that can end the loading state.
  useEffect(() => {
    if (loadedViews) return;
    let current = true;
    void loadCommandPaletteViews().then(
      (views) => {
        if (!current) return;
        setSelection(readInputSelection(inputRef.current));
        setViews(() => views);
      },
      (error: unknown) => {
        if (current) setLoadFailure({ error });
      },
    );
    return () => {
      current = false;
    };
  }, []);

  if (loadFailure) throw loadFailure.error;
  if (Views && !isComposing) {
    return (
      <Views
        {...props}
        initialSearch={search}
        initialSelection={selection}
        heldKeys={held?.search === search ? held.keys : NO_HELD_KEYS}
      />
    );
  }

  const isSubmenu = search.views.length > 0;
  const loading = (
    <div className="m-auto flex justify-center py-10">
      <Spinner tone="muted" />
    </div>
  );
  const compositionProps = {
    onCompositionStart: () => setIsComposing(true),
    onCompositionEnd: () => {
      setSelection(readInputSelection(inputRef.current));
      setIsComposing(false);
    },
  };

  if (props.mode === "files") {
    return (
      <CommandPaletteContent
        aria-label={gt`File picker`}
        escapeLabel={gt({ context: "button, leaves the file picker" })`Back`}
        inputProps={{ placeholder: gt`Search files…`, ...compositionProps }}
        inputRef={inputRef}
        mode="none"
        onValueChange={(query) => dispatchSearch({ type: "query", query })}
        panelSize="tall-list"
        value={search.query}
      >
        {loading}
      </CommandPaletteContent>
    );
  }
  if (props.mode === "content") {
    return (
      <CommandPaletteContent
        aria-label={gt`Search project contents`}
        escapeLabel={gt`Back`}
        inputProps={{ placeholder: gt`Search project contents…`, ...compositionProps }}
        inputRef={inputRef}
        mode="none"
        onValueChange={(query) => dispatchSearch({ type: "query", query })}
        panelSize="fill"
        value={search.query}
      >
        {loading}
      </CommandPaletteContent>
    );
  }
  return (
    <CommandPaletteContent
      aria-label={gt`Command palette`}
      inputProps={{
        placeholder: workspaceFolderOwner
          ? gt`Choose a workspace folder`
          : getCommandPaletteInputPlaceholder(isSubmenu ? "submenu" : "root", messages),
        ...(isSubmenu
          ? {
              startAddon: (
                <button
                  type="button"
                  className="flex cursor-pointer items-center"
                  aria-label={gt`Back`}
                  onClick={() => dispatchSearch({ type: "back" })}
                >
                  <ArrowLeftIcon />
                </button>
              ),
            }
          : workspaceFolderOwner &&
              isFilesystemBrowseQuery(
                search.query,
                getEnvironmentBrowsePlatform(
                  workspaceFolderEnvironment?.serverConfig?.environment.platform.os,
                ),
              )
            ? { startAddon: <FolderIcon /> }
            : {}),
        onKeyDown: (event) => {
          const command = resolveShortcutCommand(event, keybindings, {
            platform: navigator.platform,
            context: { modelPickerOpen: false, editableFocus: true },
          });
          if (isCommandPaletteHeldKey(event, command)) {
            event.preventDefault();
            const { key, code, ctrlKey, shiftKey, altKey, metaKey } = event;
            const heldKey = { key, code, ctrlKey, shiftKey, altKey, metaKey };
            setHeld((current) => ({
              search,
              keys: current?.search === search ? [...current.keys, heldKey] : [heldKey],
            }));
            return;
          }
          if (!isSubmenuBackKey(event, search)) return;
          event.preventDefault();
          dispatchSearch({ type: "back" });
        },
        ...compositionProps,
      }}
      inputRef={inputRef}
      mode="none"
      onValueChange={(query) =>
        dispatchSearch({ type: "query", query: resolvePastedPath(search.query, query) })
      }
      showBackHint={isSubmenu}
      value={search.query}
    >
      {loading}
    </CommandPaletteContent>
  );
}
