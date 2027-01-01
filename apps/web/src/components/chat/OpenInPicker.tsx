import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { buildRemoteOpenUrl, EditorId } from "@t3tools/contracts/editor";
import { T, useGT, useMessages } from "gt-react";
import { memo, use, useRef, useState } from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import type { FileManagerAction } from "./OpenInPicker.logic";
import { OPEN_FAVORITE_EDITOR_ATTRIBUTE } from "./OpenInPickerShortcut";
import { readPreferredEditor, usePreferredEditor } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import type { MessageResolver } from "../../i18n/messages";
import {
  openRemoteEditorUrl,
  remoteFallbackEditors,
  useRediscoverRemoteEditors,
  useRemoteCapableEditors,
  useRemoteOpenHint,
  useRemoteOpenState,
} from "../../remoteOpen";
import { environmentCatalog } from "../../connection/catalog";
import { ChevronDownIcon, SquareArrowOutUpRightIcon } from "lucide-react";

import { Group, GroupSeparator } from "../ui/group";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuShortcut, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type EditorIconOption, editorIconOptions } from "../editorIcons";
import { useShiftHeld } from "~/shortcutModifierState";
import { announce } from "~/lib/announce";
import { cn } from "~/lib/utils";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useComposerMenuState } from "./useComposerMenuState";

type OpenInOption = EditorIconOption & { label: string };

const resolveOpenInOptions = (
  platform: string,
  availableEditors: ReadonlyArray<EditorId>,
  resolve: MessageResolver,
  shiftHeld: boolean,
): ReadonlyArray<OpenInOption> => {
  const availableEditorSet = new Set(availableEditors);
  return editorIconOptions(platform)
    .filter((option) => availableEditorSet.has(option.value))
    .map((option) => ({
      ...option,
      label: editorLabelForPlatform(option.value, platform, resolve, shiftHeld),
    }));
};

function getOpenInIconClass(kind: OpenInOption["kind"]) {
  return cn(kind === "brand" ? "text-foreground opacity-100" : "text-muted-foreground");
}

export const OpenInPicker = memo(function OpenInPicker({
  environmentId,
  openFavoriteEditorShortcutLabel,
  availableEditors,
  openInCwd,
  openInCwdIsFile = false,
  compact = false,
  enableShortcut = true,
  displayMode = "toolbar",
  fileManagerAction = "open",
}: {
  environmentId: EnvironmentId;
  openFavoriteEditorShortcutLabel: string | null;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
  openInCwdIsFile?: boolean;
  compact?: boolean;
  enableShortcut?: boolean;
  displayMode?: "toolbar" | "panel";
  fileManagerAction?: FileManagerAction;
}) {
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const remote = useRemoteOpenState(environmentId);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const isHostEditorDenied = remote.mode === "local-exec" && !canOperateHost;
  const canOpenEditor = remote.mode !== "remote-unavailable" && !isHostEditorDenied;
  const [menuOpen, setMenuOpen] = useComposerMenuState(isHostEditorDenied);
  const remoteCapableEditors = useRemoteCapableEditors(remote.mode);
  const rediscoverRemoteEditors = useRediscoverRemoteEditors();
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.get(environmentId)?.target.label ?? null,
  );
  // Remote editors run on the viewing machine; only desktop can probe that PATH.
  const effectiveEditors = remote.mode === "local-exec" ? availableEditors : remoteCapableEditors;
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(effectiveEditors);
  const isEditorUnavailable = (editor: EditorId | null) =>
    editor === "file-manager" && fileManagerAction === "unavailable";

  const openInEditor = async (editorId: EditorId | null): Promise<boolean> => {
    if (!openInCwd) return false;
    const editor = editorId ?? preferredEditor;
    if (!editor || isEditorUnavailable(editor)) return false;
    if (remote.mode === "remote-unavailable") return false;
    if (remote.mode === "remote-links") {
      const url = buildRemoteOpenUrl({
        editor,
        ...remote.host,
        absolutePath: openInCwd,
        isFile: openInCwdIsFile,
      });
      if (url === undefined) return false;
      // Only record hint-seen/preferred when the shell actually accepted
      // the URL (an older desktop build can refuse the editor scheme).
      const opened = await openRemoteEditorUrl(url);
      if (!opened) return false;
      markRemoteHintSeen();
      setPreferredEditor(editor);
      return true;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
    const result = openInEditorMutation({
      environmentId,
      input: {
        cwd: openInCwd,
        editor,
        position: {},
        ...(fileManagerAction === "reveal" && editor === "file-manager" ? { reveal: true } : {}),
      },
    });
    setPreferredEditor(editor);
    return (await result)._tag === "Success";
  };

  const backgroundThread = use(BackgroundThreadContext);
  const [hovered, setHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const shiftHeld = useShiftHeld(
    (hovered || keyboardFocused || menuOpen) && effectiveEditors.includes("cursor"),
  );
  const options = resolveOpenInOptions(navigator.platform, effectiveEditors, messages, shiftHeld);
  const rediscoverWhenEmpty =
    remote.mode === "remote-links" && options.length === 0 ? rediscoverRemoteEditors : null;
  const primaryOption = options.find(({ value }) => value === preferredEditor) ?? null;
  const primaryLabel = isPanel
    ? primaryOption
      ? gt`Open in ${{ editor: primaryOption.label }}`
      : gt`Open in editor`
    : gt({ context: "verb, opens the project in the preferred editor" })`Open`;

  const unavailableReason =
    remote.mode === "remote-unavailable"
      ? environmentLabel !== null
        ? gt`No SSH route to ${{ environment: environmentLabel }}`
        : gt`No SSH route to this machine`
      : remote.mode === "remote-links" &&
          options.length === 0 &&
          remoteFallbackEditors(navigator).length === 0
        ? environmentLabel !== null
          ? gt`Open from a computer to edit on ${{ environment: environmentLabel }}`
          : gt`Open from a computer to edit on this machine`
        : null;

  const editorItems = (
    <>
      {unavailableReason !== null ? (
        <MenuItem disabled>{unavailableReason}</MenuItem>
      ) : (
        <>
          {options.length === 0 && (
            <MenuItem disabled>
              <T>No installed editors found</T>
            </MenuItem>
          )}
          {options.map(({ label, Icon, value, kind }) => (
            <MenuItem
              disabled={!openInCwd || !canOpenEditor}
              key={value}
              onClick={() => setPreferredEditor(value)}
            >
              <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
              <MenuItemLabel>{label}</MenuItemLabel>
              {value === preferredEditor && openFavoriteEditorShortcutLabel && (
                <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
              )}
            </MenuItem>
          ))}
          {remote.mode === "remote-links" && options.length > 0 && !remoteHintSeen && (
            <MenuItem disabled>
              {environmentLabel !== null
                ? gt`Opens over SSH. Needs your key on ${{ environment: environmentLabel }}`
                : gt`Opens over SSH. Needs your key on this machine`}
            </MenuItem>
          )}
        </>
      )}
    </>
  );

  const openAndAnnounce = async (editor: EditorId) => {
    const label = editorLabelForPlatform(editor, navigator.platform, messages, shiftHeld);
    if (await openInEditor(editor)) announce(gt`Opened in ${{ editor: label }}`);
  };

  const openRediscovered = async (rediscover: () => Promise<ReadonlyArray<EditorId>>) => {
    const editor = readPreferredEditor(await rediscover());
    if (editor === null) setMenuOpen(true);
    else await openAndAnnounce(editor);
  };

  const primaryControlLabel = compact ? gt`Open file in preferred editor` : primaryLabel;
  const primaryControl = (
    <ThreadDetailsControl
      aria-label={primaryControlLabel}
      // Tooltip replaces the button data-slot, so toolbar theming needs a separate hook.
      data-toolbar-control=""
      size={isPanel ? "sm" : "xs"}
      variant={isPanel ? "ghost" : "outline"}
      part="primary"
      panel={isPanel}
      disabled={
        (!preferredEditor && rediscoverWhenEmpty === null) ||
        !openInCwd ||
        !canOpenEditor ||
        isEditorUnavailable(preferredEditor)
      }
      {...(enableShortcut && !backgroundThread ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" } : {})}
      onClick={() => {
        if (primaryOption) void openAndAnnounce(primaryOption.value);
        else if (rediscoverWhenEmpty) void openRediscovered(rediscoverWhenEmpty);
      }}
    >
      {primaryOption?.Icon ? (
        <primaryOption.Icon
          aria-hidden="true"
          className={cn(
            isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5",
            getOpenInIconClass(primaryOption.kind),
          )}
        />
      ) : (
        <SquareArrowOutUpRightIcon
          aria-hidden="true"
          className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5"}
        />
      )}
      <span
        className={cn(
          compact
            ? "sr-only"
            : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
          isPanel && cn("not-sr-only ml-0 min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {primaryLabel}
      </span>
    </ThreadDetailsControl>
  );

  return (
    <ActionGroup
      aria-label={gt`Open in editor`}
      role="group"
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={(event) => setKeyboardFocused(event.target.matches(":focus-visible"))}
      onBlur={() => setKeyboardFocused(false)}
      {...(isPanel
        ? { className: THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS, ref: panelAnchorRef }
        : {})}
    >
      <SharedTooltipTrigger render={primaryControl} label={primaryControlLabel} />
      {isPanel ? (
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
      ) : (
        <GroupSeparator {...(!compact ? { className: "hidden @3xl/header-actions:block" } : {})} />
      )}
      <Menu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (open) void rediscoverWhenEmpty?.();
        }}
      >
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              disabled={isHostEditorDenied}
              render={
                <ThreadDetailsControl
                  aria-label={gt`Choose editor`}
                  data-toolbar-control=""
                  size={isPanel ? "sm" : "icon-xs"}
                  variant={isPanel ? "ghost" : "outline"}
                  part="secondary"
                  panel={isPanel}
                />
              }
            />
          }
          label={
            <>
              <T>Choose editor</T>
            </>
          }
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={isPanel ? THREAD_DETAILS_PANEL_CHEVRON_CLASS : "size-4"}
          />
        </SharedTooltipTrigger>
        <MenuPopup
          align="end"
          {...(isPanel ? { anchor: panelAnchorRef } : {})}
          className={isPanel ? "w-(--anchor-width)" : undefined}
        >
          {editorItems}
        </MenuPopup>
      </Menu>
    </ActionGroup>
  );
});
