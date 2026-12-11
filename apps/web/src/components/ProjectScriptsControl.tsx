import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProjectId,
  type ProjectScript,
  type T3ProjectFileScript,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { projectScriptMenuLabel } from "@t3tools/shared/projectScriptsCopy";
import {
  ChevronDownIcon,
  DownloadIcon,
  LightbulbIcon,
  PlusIcon,
  SettingsIcon,
  WrenchIcon,
} from "lucide-react";
import React, { useEffect, useState } from "react";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";

import { commandForProjectScript, primaryProjectScript } from "~/projectScripts";
import { shortcutLabelForCommand } from "~/keybindings";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  editorRequestForScript,
  ProjectScriptEditorDialog,
  ScriptIcon,
  type NewProjectScriptInput,
  type ProjectScriptActionResult,
  type ProjectScriptSubmit,
  type ProjectScriptEditorRequest,
} from "./projectScriptEditor";
import { Button } from "./ui/button";
import {
  shouldAutoSuggest,
  suggestionNoticeFor,
  type ProjectActionSuggestionsController,
  type SuggestTrigger,
} from "./projectActionSuggestions.logic";
import { Group, GroupSeparator } from "./ui/group";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
} from "./ui/menu";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Skeleton } from "./ui/skeleton";
import { anchoredToastManager, stackedThreadToast, toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { cn } from "~/lib/utils";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./chat/threadDetailsPanelStyles";

export type { NewProjectScriptInput, ProjectScriptActionResult };

const NO_FILE_SCRIPTS: ReadonlyArray<T3ProjectFileScript> = [];

interface ProjectScriptsControlProps {
  displayMode?: "toolbar" | "panel";
  presentation?: "toolbar" | "menu";
  onRequestMenuClose?: () => void;
  environmentId: EnvironmentId;
  scripts: ReadonlyArray<ProjectScript>;
  fileScripts?: ReadonlyArray<T3ProjectFileScript>;
  onActionsMenuOpen?: () => void;
  preferredScriptId?: string | null;
  onRunScript?: ((script: ProjectScript) => void) | undefined;
  onAddScript: (
    input: NewProjectScriptInput,
    onActionCreated?: (scriptId: string) => void,
  ) => Promise<ProjectScriptActionResult>;
  onUpdateScript: (
    scriptId: string,
    input: NewProjectScriptInput,
    retryingCreation?: boolean,
  ) => Promise<ProjectScriptActionResult>;
  onDeleteScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  suggestions?: ProjectActionSuggestionsController | undefined;
}

const ADDED_TOAST_TIMEOUT_MS = 10_000;

export default function ProjectScriptsControl({
  displayMode = "toolbar",
  presentation = "toolbar",
  onRequestMenuClose,
  environmentId,
  scripts,
  fileScripts = NO_FILE_SCRIPTS,
  onActionsMenuOpen,
  preferredScriptId = null,
  onRunScript,
  onAddScript,
  onUpdateScript,
  onDeleteScript,
  suggestions: suggestionsProp,
}: ProjectScriptsControlProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const isPanel = displayMode === "panel";
  // The placeholder, the Suggest button and the Undo notice are panel surfaces; the toolbar and menu keep today's behavior.
  const suggestions = isPanel && presentation === "toolbar" ? suggestionsProp : undefined;
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = React.useRef<HTMLDivElement | null>(null);
  const keybindings =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.keybindings ??
    DEFAULT_RESOLVED_KEYBINDINGS;
  const [actionsMenuOpen, setActionsMenuOpen] = useState({
    presentation,
    scripts: false,
    imports: false,
  });
  if (actionsMenuOpen.presentation !== presentation) {
    setActionsMenuOpen({ presentation, scripts: false, imports: false });
  }
  const openActionsMenu = (menus: { scripts: boolean; imports: boolean }) => {
    if (menus.scripts || menus.imports) onActionsMenuOpen?.();
    setActionsMenuOpen({ presentation, ...menus });
  };
  const [editorRequest, setEditorRequest] = useState<ProjectScriptEditorRequest | null>(null);
  const editorRequestIdRef = React.useRef(0);
  const activeProjectId = suggestions?.projectId ?? null;
  const [addedNotice, setAddedNotice] = useState<{
    readonly projectId: ProjectId;
    readonly scripts: ReadonlyArray<ProjectScript>;
  } | null>(null);
  if (addedNotice !== null && addedNotice.projectId !== activeProjectId) {
    setAddedNotice(null);
  }
  const shownNoticeRef = React.useRef<typeof addedNotice>(null);
  const shownToastRef = React.useRef<{ id: string; projectId: ProjectId } | null>(null);

  const primaryScript =
    (preferredScriptId ? scripts.find((script) => script.id === preferredScriptId) : undefined) ??
    primaryProjectScript(scripts);
  const importableScripts = fileScripts.filter(
    (fileScript) =>
      !scripts.some(
        (script) =>
          script.command === fileScript.command ||
          script.name.toLowerCase() === fileScript.name.toLowerCase(),
      ),
  );

  const openAddDialog = () => {
    editorRequestIdRef.current += 1;
    setEditorRequest({ scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
  };

  const openEditDialog = (script: ProjectScript) => {
    editorRequestIdRef.current += 1;
    onRequestMenuClose?.();
    setActionsMenuOpen({ presentation, scripts: false, imports: false });
    setEditorRequest(editorRequestForScript(script, keybindings));
  };

  const submitScript: ProjectScriptSubmit = (scriptId, input, onActionCreated, retryingCreation) =>
    scriptId === null
      ? onAddScript(input, onActionCreated)
      : onUpdateScript(scriptId, input, retryingCreation);

  const importFileScript = async (fileScript: T3ProjectFileScript) => {
    const requestId = ++editorRequestIdRef.current;
    const payload: NewProjectScriptInput = {
      name: fileScript.name,
      command: fileScript.command,
      icon: fileScript.icon ?? "play",
      runOnWorktreeCreate: fileScript.runOnWorktreeCreate ?? false,
      waitForSetup: fileScript.runOnWorktreeCreate === true && fileScript.async === false,
      runOnSettle: fileScript.runOnSettle ?? false,
      stopOnSettle: fileScript.stopOnSettle ?? false,
      ...(readEnvironmentScope(environmentId, AuthSettingsWriteScope) ? { keybinding: null } : {}),
      previewUrl: fileScript.previewUrl ?? null,
      autoOpenPreview: fileScript.previewUrl ? (fileScript.autoOpenPreview ?? false) : false,
    };
    const result = await onAddScript(payload);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;

    const message = thrownErrorMessage(squashAtomCommandFailure(result), m);
    if (requestId !== editorRequestIdRef.current) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to import ${{ name: fileScript.name }}.`,
          ...(message ? { description: message } : {}),
        }),
      );
      return;
    }
    setEditorRequest({
      scriptId: null,
      initial: payload,
      error: message ?? gt`Failed to import action.`,
    });
  };

  const projectLabel = suggestions?.projectName ?? gt("this project");
  const suggesting = suggestions?.suggesting === true;
  const canSuggest = suggestions?.available === true && !suggesting;

  const runSuggest = async (trigger: SuggestTrigger) => {
    if (!suggestions) return;
    const notice = suggestionNoticeFor(trigger, await suggestions.suggest(trigger));
    if (notice === null) return;
    if (notice.kind === "added") {
      if (isActiveProject(notice.projectId)) {
        setAddedNotice({ projectId: notice.projectId, scripts: notice.scripts });
      }
    } else if (notice.kind === "none-found") {
      toastManager.add({
        type: "info",
        title: gt("No actions found"),
        description: gt("Nothing in {project} looked like a command to suggest.", {
          project: projectLabel,
        }),
      });
    } else {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not suggest actions"),
          description: notice.message,
        }),
      );
    }
  };

  const undoAdded = async (projectId: ProjectId, added: ReadonlyArray<ProjectScript>) => {
    if (!suggestions) return;
    const result = await suggestions.undo(projectId, added);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not remove the added actions"),
          description: thrownErrorMessage(error, m) ?? gt("An unexpected error occurred."),
        }),
      );
    }
  };

  const autoSuggestDue =
    suggestions !== undefined &&
    shouldAutoSuggest({
      available: suggestions.available,
      scriptCount: scripts.length,
      autoAttempted: suggestions.autoAttempted,
      suggesting: suggestions.suggesting,
    });
  const isActiveProject = useStableCallback(
    (projectId: ProjectId) => projectId === activeProjectId,
  );
  const runSuggestStable = useStableCallback(runSuggest);
  const undoAddedStable = useStableCallback(undoAdded);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server, outside React, to suggest actions once for a project that has none
  useEffect(() => {
    if (autoSuggestDue) void runSuggestStable("auto");
  }, [autoSuggestDue, runSuggestStable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes an external toast when the active project changes
  useEffect(() => {
    const shown = shownToastRef.current;
    if (shown !== null && shown.projectId !== activeProjectId) {
      anchoredToastManager.close(shown.id);
      shownToastRef.current = null;
    }
  }, [activeProjectId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Undo notice anchors to the actions row, which exists only after the new scripts arrive through settings sync
  useEffect(() => {
    const anchor = panelAnchorRef.current;
    if (addedNotice === null || suggesting || scripts.length === 0 || anchor === null) return;
    if (shownNoticeRef.current === addedNotice) return;
    shownNoticeRef.current = addedNotice;
    const { projectId, scripts: addedScripts } = addedNotice;
    const names = new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(
      addedScripts.map((script) => script.name),
    );
    const toastId = anchoredToastManager.add({
      type: "success",
      timeout: ADDED_TOAST_TIMEOUT_MS,
      // 8px clear of the card: the actions row sits 9px inside it (section padding plus border).
      positionerProps: { anchor, side: "left", sideOffset: 17 },
      data: { actionVariant: "outline" },
      title: gt("Added {count, plural, one {# action} other {# actions}}", {
        count: addedScripts.length,
      }),
      description: names,
      actionProps: {
        children: gt("Undo"),
        onClick: () => {
          anchoredToastManager.close(toastId);
          void undoAddedStable(projectId, addedScripts);
        },
      },
    });
    shownToastRef.current = { id: toastId, projectId };
  }, [addedNotice, suggesting, scripts.length, gt, locale, undoAddedStable]);

  const importMenuItems = importableScripts.length > 0 && (
    <>
      {scripts.length > 0 && <MenuSeparator />}
      <MenuGroup>
        <MenuGroupLabel>
          <T>
            From <Var>t3.json</Var>
          </T>
        </MenuGroupLabel>
        {importableScripts.map((fileScript) => (
          <MenuItem
            density={presentation === "menu" ? "touch" : "default"}
            key={`${fileScript.name} ${fileScript.command}`}
            onClick={() => void importFileScript(fileScript)}
          >
            <ScriptIcon icon={fileScript.icon ?? "play"} className="size-4" />
            <MenuItemLabel>{fileScript.name}</MenuItemLabel>
            <MenuShortcut>
              <DownloadIcon
                className="size-3.5"
                aria-label={gt({ context: "verb, import an action from t3.json" })`Import`}
              />
            </MenuShortcut>
          </MenuItem>
        ))}
      </MenuGroup>
    </>
  );

  const scriptItems = (
    <>
      {scripts.map((script) => {
        const shortcutLabel = shortcutLabelForCommand(
          keybindings,
          commandForProjectScript(script.id),
        );
        return (
          <MenuItem
            density={presentation === "menu" ? "touch" : "default"}
            key={script.id}
            className="group"
            disabled={!onRunScript}
            onClick={() => onRunScript?.(script)}
          >
            <ScriptIcon icon={script.icon} className="size-4" />
            <MenuItemLabel>{projectScriptMenuLabel(script, messages)}</MenuItemLabel>
            <span className="relative ms-auto flex h-6 min-w-6 items-center justify-end">
              {shortcutLabel &&
                (presentation === "menu" ? (
                  <MenuShortcut className="ms-0 mr-7">{shortcutLabel}</MenuShortcut>
                ) : (
                  <span className="transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0">
                    <MenuShortcut className="ms-0">{shortcutLabel}</MenuShortcut>
                  </span>
                ))}
              <span
                className={`absolute right-0 top-1/2 flex -translate-y-1/2 ${presentation === "menu" ? "" : "opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-visible:opacity-100 group-focus-visible:pointer-events-auto"}`}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-6"
                  aria-label={gt`Edit ${{ name: script.name }}`}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openEditDialog(script);
                  }}
                >
                  <SettingsIcon className="size-3.5" />
                </Button>
              </span>
            </span>
          </MenuItem>
        );
      })}
      {importMenuItems}
      {canSuggest && scripts.length > 0 && <MenuSeparator />}
      {canSuggest && (
        <MenuItem density="default" onClick={() => void runSuggest("manual")}>
          <LightbulbIcon className="size-4" />
          <MenuItemLabel>{gt("Suggest more actions")}</MenuItemLabel>
        </MenuItem>
      )}
      <MenuItem density={presentation === "menu" ? "touch" : "default"} onClick={openAddDialog}>
        <PlusIcon className="size-4" />
        <MenuItemLabel>{isPanel ? gt`Add project script` : gt`Add action`}</MenuItemLabel>
      </MenuItem>
    </>
  );

  const addRow = (
    <SharedTooltipTrigger
      render={
        <ThreadDetailsControl
          size="xs"
          variant={isPanel ? "ghost" : "outline"}
          part="row"
          panel={isPanel}
          className={isPanel ? undefined : "w-7 sm:w-6 @3xl/header-actions:w-auto!"}
          aria-label={isPanel ? gt("Add project script") : gt("Add action")}
          data-toolbar-control=""
          onClick={openAddDialog}
        />
      }
      label={isPanel ? gt("Add project script") : gt("Add action")}
    >
      <PlusIcon className="size-3.5" />
      <span
        className={cn(
          "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
          isPanel && cn("not-sr-only ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {isPanel ? gt("Add project script") : gt("Add action")}
      </span>
    </SharedTooltipTrigger>
  );

  return (
    <>
      {presentation === "menu" ? (
        <>
          {primaryScript && (
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}
              disabled={!onRunScript}
              onClick={() => onRunScript?.(primaryScript)}
            >
              <ScriptIcon icon={primaryScript.icon} className="size-4" />
              <MenuItemLabel>
                <T>
                  Run <Var>{primaryScript.name}</Var>
                </T>
              </MenuItemLabel>
              <MenuShortcut>
                {shortcutLabelForCommand(keybindings, commandForProjectScript(primaryScript.id))}
              </MenuShortcut>
            </MenuItem>
          )}
          {scripts.length > 0 || importableScripts.length > 0 ? (
            <MenuSub
              open={actionsMenuOpen.scripts}
              onOpenChange={(open) => openActionsMenu({ scripts: open, imports: false })}
            >
              <MenuSubTrigger density="touch">
                <ScriptIcon icon="play" className="size-4" />
                <MenuItemLabel>
                  <T>Project actions</T>
                </MenuItemLabel>
              </MenuSubTrigger>
              <MenuSubPopup>{scriptItems}</MenuSubPopup>
            </MenuSub>
          ) : (
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}
              onClick={openAddDialog}
            >
              <PlusIcon className="size-4" />
              <MenuItemLabel>
                <T>Add project action…</T>
              </MenuItemLabel>
            </MenuItem>
          )}
        </>
      ) : suggesting ? (
        <div
          role="status"
          className={cn(
            "flex items-center text-muted-foreground",
            THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
          )}
        >
          <Skeleton className="size-4 shrink-0" />
          <span className={cn("min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            {gt("Finding actions in {project}", { project: projectLabel })}
          </span>
        </div>
      ) : primaryScript ? (
        <ActionGroup
          role="group"
          aria-label={gt`Project scripts`}
          {...(isPanel
            ? { className: THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS, ref: panelAnchorRef }
            : {})}
        >
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="xs"
                variant={isPanel ? "ghost" : "outline"}
                part="primary"
                panel={isPanel}
                className={isPanel ? undefined : "w-7 sm:w-6 @3xl/header-actions:w-auto!"}
                aria-label={gt`Run ${{ name: primaryScript.name }}`}
                // Tooltip replaces the button data-slot, so toolbar theming needs a separate hook.
                data-toolbar-control=""
                aria-disabled={!onRunScript || undefined}
                onClick={() => onRunScript?.(primaryScript)}
              />
            }
            label={
              onRunScript
                ? gt`Run ${{ name: primaryScript.name }}`
                : gt`Pair this client again with permission to run terminal commands.`
            }
          >
            <ScriptIcon
              icon={primaryScript.icon}
              {...(isPanel ? { className: THREAD_DETAILS_PANEL_ICON_CLASS } : {})}
            />
            <span
              className={cn(
                "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
                isPanel && cn("not-sr-only ml-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
              )}
            >
              {primaryScript.name}
            </span>
          </SharedTooltipTrigger>
          {isPanel ? (
            <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
          ) : (
            <GroupSeparator className="hidden @3xl/header-actions:block" />
          )}
          <Menu
            open={actionsMenuOpen.scripts}
            onOpenChange={(open) => openActionsMenu({ scripts: open, imports: false })}
          >
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <ThreadDetailsControl
                      size={isPanel ? "sm" : "icon-xs"}
                      variant={isPanel ? "ghost" : "outline"}
                      part="secondary"
                      panel={isPanel}
                      aria-label={gt`Script actions`}
                      data-toolbar-control=""
                    />
                  }
                />
              }
              label={
                <>
                  <T>Script actions</T>
                </>
              }
            >
              <ChevronDownIcon
                className={isPanel ? THREAD_DETAILS_PANEL_CHEVRON_CLASS : "size-4"}
              />
            </SharedTooltipTrigger>
            <MenuPopup
              align="end"
              {...(isPanel ? { anchor: panelAnchorRef } : {})}
              className={isPanel ? "w-(--anchor-width)" : undefined}
            >
              {scriptItems}
            </MenuPopup>
          </Menu>
        </ActionGroup>
      ) : scripts.length > 0 || importableScripts.length > 0 ? (
        isPanel ? (
          <div
            role="group"
            aria-label={gt`Project actions`}
            className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}
            ref={panelAnchorRef}
          >
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="primary"
              aria-label={gt`Project actions`}
              onClick={() => openActionsMenu({ scripts: false, imports: true })}
            >
              <WrenchIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className={cn("min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                <T context="project actions menu">Actions</T>
              </span>
            </ThreadDetailsControl>
            <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
            <Menu
              highlightItemOnHover={false}
              open={actionsMenuOpen.imports}
              onOpenChange={(open) => openActionsMenu({ scripts: false, imports: open })}
            >
              <MenuTrigger
                render={
                  <ThreadDetailsControl
                    size="sm"
                    variant="ghost"
                    part="secondary"
                    aria-label={gt`Choose project action`}
                  />
                }
              >
                <ChevronDownIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
              </MenuTrigger>
              <MenuPopup align="end" anchor={panelAnchorRef} className="w-(--anchor-width)">
                {scriptItems}
              </MenuPopup>
            </Menu>
          </div>
        ) : (
          <Menu
            highlightItemOnHover={false}
            open={actionsMenuOpen.imports}
            onOpenChange={(open) => openActionsMenu({ scripts: false, imports: open })}
          >
            <MenuTrigger
              render={<Button size="xs" variant="outline" aria-label={gt`Project actions`} />}
            >
              <WrenchIcon className="size-3.5" />
              <span className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5">
                <T context="project actions menu">Actions</T>
              </span>
              <ChevronDownIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">{scriptItems}</MenuPopup>
          </Menu>
        )
      ) : canSuggest ? (
        <div className="group relative flex h-8 items-center rounded-lg">
          {addRow}
          <div className="absolute right-1 top-1/2 -translate-y-1/2">
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  part="meta"
                  size="xs"
                  variant="ghost"
                  onClick={() => void runSuggest("manual")}
                />
              }
              label={gt("Read {project} and suggest actions", { project: projectLabel })}
              side="left"
            >
              <LightbulbIcon className="size-3.5" />
              {gt("Suggest")}
            </SharedTooltipTrigger>
          </div>
        </div>
      ) : (
<<<<<<< HEAD
        addRow
||||||| 163c174803
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="xs"
              variant={isPanel ? "ghost" : "outline"}
              part="row"
              panel={isPanel}
              className={isPanel ? undefined : "w-7 sm:w-6 @3xl/header-actions:w-auto!"}
              aria-label={isPanel ? gt("Add project script") : gt("Add action")}
              data-toolbar-control=""
              onClick={openAddDialog}
            />
          }
          label={isPanel ? gt("Add project script") : gt("Add action")}
        >
          <PlusIcon className="size-3.5" />
          <span
            className={cn(
              "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
              isPanel && cn("not-sr-only ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS),
            )}
          >
            {isPanel ? gt("Add project script") : gt("Add action")}
          </span>
        </SharedTooltipTrigger>
=======
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="xs"
              variant={isPanel ? "ghost" : "outline"}
              part="row"
              panel={isPanel}
              className={isPanel ? undefined : "w-7 sm:w-6 @3xl/header-actions:w-auto!"}
              aria-label={isPanel ? gt`Add project script` : gt`Add action`}
              data-toolbar-control=""
              onClick={openAddDialog}
            />
          }
          label={isPanel ? gt`Add project script` : gt`Add action`}
        >
          <PlusIcon className="size-3.5" />
          <span
            className={cn(
              "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
              isPanel && cn("not-sr-only ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS),
            )}
          >
            {isPanel ? gt`Add project script` : gt`Add action`}
          </span>
        </SharedTooltipTrigger>
>>>>>>> 48308f146c
      )}

      <ProjectScriptEditorDialog
        environmentId={environmentId}
        request={editorRequest}
        scripts={scripts}
        onSubmit={submitScript}
        onDelete={(scriptId) => void onDeleteScript(scriptId)}
        onClose={() => setEditorRequest(null)}
      />
    </>
  );
}
