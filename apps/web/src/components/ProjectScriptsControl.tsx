import { useUiTranslation } from "../hooks/useUiTranslation";

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { ProjectOverflowMenu } from "./chat/ProjectOverflowMenu";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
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
  CheckIcon,
  ChevronDownIcon,
  DownloadIcon,
  PlusIcon,
  SettingsIcon,
  WrenchIcon,
} from "lucide-react";
import React, { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { commandForProjectScript, primaryProjectScript } from "~/projectScripts";
import { textDirection } from "~/textDirection";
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
import { stackedThreadToast, toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { cn } from "~/lib/utils";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./chat/threadDetailsPanelStyles";

export type { NewProjectScriptInput, ProjectScriptActionResult };

const NO_FILE_SCRIPTS: ReadonlyArray<T3ProjectFileScript> = [];

interface ProjectScriptsControlProps {
  overflow?: boolean;
  showScriptIcon?: boolean;
  displayMode?: "toolbar" | "panel";
  presentation?: "toolbar" | "menu";
  onRequestMenuClose?: () => void;
  environmentId: EnvironmentId;
  repositories?: Parameters<typeof ProjectScriptEditorDialog>[0]["repositories"];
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
}

export default function ProjectScriptsControl({
  overflow = false,
  showScriptIcon = false,
  displayMode = "toolbar",
  presentation = "toolbar",
  onRequestMenuClose,
  environmentId,
  scripts,
  repositories,
  fileScripts = NO_FILE_SCRIPTS,
  onActionsMenuOpen,
  preferredScriptId = null,
  onRunScript,
  onAddScript,
  onUpdateScript,
  onDeleteScript,
}: ProjectScriptsControlProps) {
  const m = useMessages();
  const t = useUiTranslation();
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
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

  const primaryScript =
    (preferredScriptId ? scripts.find((script) => script.id === preferredScriptId) : undefined) ??
    primaryProjectScript(scripts);
  const primaryScriptLabel = primaryScript && (
    <bdi dir={textDirection(primaryScript.name)}>{primaryScript.name}</bdi>
  );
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

  const importMenuItems = importableScripts.length > 0 && (
    <>
      {scripts.length > 0 && <MenuSeparator />}
      <MenuGroup>
        <MenuGroupLabel>{t("From t3.json")}</MenuGroupLabel>
        {importableScripts.map((fileScript) => (
          <MenuItem
            density={presentation === "menu" ? "touch" : "default"}
            key={`${fileScript.name} ${fileScript.command}`}
            onClick={() => void importFileScript(fileScript)}
          >
            <ScriptIcon icon={fileScript.icon ?? "play"} className="size-4" />
            <MenuItemLabel dir={textDirection(fileScript.name)}>{fileScript.name}</MenuItemLabel>
            <MenuShortcut>
              <DownloadIcon className="size-3.5" aria-label={t("Import")} />
            </MenuShortcut>
          </MenuItem>
        ))}
      </MenuGroup>
    </>
  );

  const scriptItems = (
    <>
      {scripts.map((script) => {
        const label = projectScriptMenuLabel(script, messages);
        const nameStart = label.indexOf(script.name);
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
            <MenuItemLabel>
              {nameStart < 0 ? (
                label
              ) : (
                <>
                  {label.slice(0, nameStart)}
                  <bdi dir={textDirection(script.name)}>{script.name}</bdi>
                  {label.slice(nameStart + script.name.length)}
                </>
              )}
            </MenuItemLabel>
            {overflow && primaryScript?.id === script.id && <CheckIcon aria-hidden />}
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
                  aria-label={t("Edit {name}", { name: script.name })}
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
      {overflow && (scripts.length > 0 || importableScripts.length > 0) && <MenuSeparator />}
      <MenuItem density={presentation === "menu" ? "touch" : "default"} onClick={openAddDialog}>
        <PlusIcon className="size-4" />
        <MenuItemLabel>
          {isPanel || overflow ? t("Add project script") : t("Add action")}
        </MenuItemLabel>
      </MenuItem>
    </>
  );

  return (
    <>
      {overflow ? (
        <ProjectOverflowMenu
          triggerIcon={showScriptIcon ? <ScriptIcon icon="play" className="size-4" /> : undefined}
          label={t("Project scripts")}
          chooseLabel={t("Script actions")}
          open={actionsMenuOpen.scripts}
          onOpenChange={(open) => openActionsMenu({ scripts: open, imports: false })}
          primary={
            primaryScript && (
              <MenuItem
                aria-label={t("Run {name}", { name: primaryScript.name })}
                disabled={!onRunScript}
                onClick={() => onRunScript?.(primaryScript)}
              >
                <ScriptIcon icon={primaryScript.icon} className="size-4" />
                <MenuItemLabel>{primaryScriptLabel}</MenuItemLabel>
              </MenuItem>
            )
          }
        >
          {scriptItems}
        </ProjectOverflowMenu>
      ) : presentation === "menu" ? (
        <>
          {primaryScript && (
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}
              disabled={!onRunScript}
              onClick={() => onRunScript?.(primaryScript)}
            >
              <ScriptIcon icon={primaryScript.icon} className="size-4" />
              <MenuItemLabel>{t("Run {name}", { name: primaryScript.name })}</MenuItemLabel>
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
                <MenuItemLabel>{t("Project actions")}</MenuItemLabel>
              </MenuSubTrigger>
              <MenuSubPopup>{scriptItems}</MenuSubPopup>
            </MenuSub>
          ) : (
            <MenuItem
              density={presentation === "menu" ? "touch" : "default"}
              onClick={openAddDialog}
            >
              <PlusIcon className="size-4" />
              <MenuItemLabel>{t("Add project action…")}</MenuItemLabel>
            </MenuItem>
          )}
        </>
      ) : primaryScript ? (
        <ActionGroup
          role="group"
          aria-label={t("Project scripts")}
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
                aria-label={t("Run {name}", { name: primaryScript.name })}
                // Tooltip replaces the button data-slot, so toolbar theming needs a separate hook.
                data-toolbar-control=""
                aria-disabled={!onRunScript || undefined}
                onClick={() => onRunScript?.(primaryScript)}
              />
            }
            label={
              onRunScript
                ? t("Run {name}", { name: primaryScript.name })
                : t("Pair this client again with permission to run terminal commands.")
            }
            side="top"
          >
            <ScriptIcon
              icon={primaryScript.icon}
              {...(isPanel ? { className: THREAD_DETAILS_PANEL_ICON_CLASS } : {})}
            />
            <span
              className={cn(
                "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
                isPanel &&
                  cn("not-sr-only ml-0 min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
              )}
            >
              {primaryScriptLabel}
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
                      aria-label={t("Script actions")}
                      data-toolbar-control=""
                    />
                  }
                />
              }
              label={t("Script actions")}
              side="top"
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
            aria-label={t("Project actions")}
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
                    aria-label={t("Choose project action")}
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
              render={<Button size="xs" variant="outline" aria-label={t("Project actions")} />}
            >
              <WrenchIcon className="size-3.5" />
              <span className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5">
                {t("Actions")}
              </span>
              <ChevronDownIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">{scriptItems}</MenuPopup>
          </Menu>
        )
      ) : (
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="xs"
              variant={isPanel ? "ghost" : "outline"}
              part="row"
              panel={isPanel}
              className={isPanel ? undefined : "w-7 sm:w-6 @3xl/header-actions:w-auto!"}
              aria-label={isPanel ? t("Add project script") : t("Add action")}
              data-toolbar-control=""
              onClick={openAddDialog}
            />
          }
          label={isPanel ? t("Add project script") : t("Add action")}
          side="top"
        >
          <PlusIcon className="size-3.5" />
          <span
            className={cn(
              "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
              isPanel && cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "not-sr-only ml-0.5 truncate"),
            )}
          >
            {isPanel ? t("Add project script") : t("Add action")}
          </span>
        </SharedTooltipTrigger>
      )}

      <ProjectScriptEditorDialog
        environmentId={environmentId}
        request={editorRequest}
        scripts={scripts}
        repositories={repositories}
        onSubmit={submitScript}
        onDelete={(scriptId) => void onDeleteScript(scriptId)}
        onClose={() => setEditorRequest(null)}
      />
    </>
  );
}
