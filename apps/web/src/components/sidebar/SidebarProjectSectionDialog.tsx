import {
  SIDEBAR_PROJECT_SECTION_NAME_MAX_LENGTH,
  type ProjectIconColor,
  type SidebarProjectSection,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { FolderPlusIcon, FolderTreeIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { useSidebarProjectSections } from "../../hooks/useSidebarProjectSections";
import { cn, randomUUID } from "../../lib/utils";
import { PROJECT_ICON_COLORS } from "../../projectIconColors";
import {
  addSidebarProjectSection,
  assignProjectToSidebarSection,
  deleteSidebarProjectSection,
  type SidebarProjectSectionPeer,
  updateSidebarProjectSection,
} from "../../sidebarProjectSections";
import { useUiStateStore } from "../../uiStateStore";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export type SidebarProjectSectionDialogRequest =
  | {
      readonly kind: "create";
      readonly parentId: string | null;
      readonly parentName?: string;
      /** If provided, moves this project key into the newly created section right away. */
      readonly assignProjectKey?: string;
      readonly assignProjectAliasKeys?: readonly string[];
      readonly assignProjectPeers?: readonly SidebarProjectSectionPeer[];
    }
  | {
      readonly kind: "edit";
      readonly section: SidebarProjectSection;
    }
  | {
      readonly kind: "delete";
      readonly section: SidebarProjectSection;
      readonly directChildCount: number;
      readonly directProjectCount: number;
      readonly promotedParentName: string | null;
    };

const useSectionDialogStore = create<{
  request: (SidebarProjectSectionDialogRequest & { readonly key: string }) | null;
}>(() => ({
  request: null,
}));

export function openSidebarProjectSectionDialog(request: SidebarProjectSectionDialogRequest) {
  useSectionDialogStore.setState({
    request: { ...request, key: randomUUID() },
  });
}

export function closeSidebarProjectSectionDialog() {
  useSectionDialogStore.setState({ request: null });
}

export function SidebarProjectSectionDialogHost() {
  const request = useSectionDialogStore((state) => state.request);
  if (!request) return null;
  const close = () => {
    if (useSectionDialogStore.getState().request === request) {
      useSectionDialogStore.setState({ request: null });
    }
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <SidebarProjectSectionDialog request={request} close={close} />
    </DialogWindow>
  );
}

function SidebarProjectSectionDialog({
  request,
  close,
}: {
  request: SidebarProjectSectionDialogRequest;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { config, saveConfig } = useSidebarProjectSections();
  const [name, setName] = useState(request.kind === "edit" ? request.section.name : "");
  const [color, setColor] = useState<ProjectIconColor | null>(
    request.kind === "edit" ? (request.section.color ?? null) : null,
  );

  const trimmedName = name.trim();
  const isDelete = request.kind === "delete";

  const title =
    request.kind === "edit"
      ? gt`Edit section`
      : isDelete
        ? gt`Delete section`
        : request.parentId !== null
          ? gt`New sub-section`
          : gt`New section`;

  const submit = () => {
    if (request.kind === "delete") {
      saveConfig(deleteSidebarProjectSection(config, request.section.id));
      close();
      return;
    }
    if (trimmedName.length === 0) return;
    if (request.kind === "edit") {
      saveConfig(
        updateSidebarProjectSection(config, request.section.id, {
          name: trimmedName,
          color,
        }),
      );
      close();
      return;
    }
    const newId = `sec_${randomUUID()}`;
    let next = addSidebarProjectSection(config, {
      id: newId,
      name: trimmedName,
      parentId: request.parentId,
      color: color ?? undefined,
    });
    if (request.assignProjectKey) {
      next = assignProjectToSidebarSection(
        next,
        request.assignProjectKey,
        newId,
        request.assignProjectAliasKeys ?? [],
        request.assignProjectPeers ?? [],
      );
    }
    if (request.parentId !== null) {
      useUiStateStore.getState().setSidebarSectionExpanded(request.parentId, true);
    }
    useUiStateStore.getState().setSidebarSectionExpanded(newId, true);
    saveConfig(next);
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                {isDelete ? (
                  <Trash2Icon className="size-4 text-destructive" aria-hidden />
                ) : request.kind === "create" ? (
                  <FolderPlusIcon className="size-4" aria-hidden />
                ) : (
                  <FolderTreeIcon className="size-4" aria-hidden />
                )}
                {title}
              </span>
            </DialogTitle>
            {request.kind === "create" && request.parentName ? (
              <DialogDescription>
                <T>
                  Create a nested section inside <Var>{request.parentName}</Var>.
                </T>
              </DialogDescription>
            ) : request.kind === "delete" ? (
              <DialogDescription>
                {request.promotedParentName ? (
                  <T>
                    Delete <Var>{request.section.name}</Var>? Projects will not be deleted. Its
                    projects and sub-sections will move up to{" "}
                    <Var>{request.promotedParentName}</Var>.
                  </T>
                ) : (
                  <T>
                    Delete <Var>{request.section.name}</Var>? Projects will not be deleted. Its
                    projects and sub-sections will move to the top level.
                  </T>
                )}
              </DialogDescription>
            ) : (
              <DialogDescription>
                <T>Organize projects into collapsible sections and sub-sections.</T>
              </DialogDescription>
            )}
          </DialogHeader>
          {!isDelete ? (
            <DialogPanel>
              <div className="flex flex-col gap-3">
                <Input
                  aria-label={gt`Section name`}
                  dir="auto"
                  autoFocus
                  placeholder={gt`Section name`}
                  value={name}
                  maxLength={SIDEBAR_PROJECT_SECTION_NAME_MAX_LENGTH}
                  onChange={(event) => setName(event.target.value)}
                />
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Accent color (optional)</T>
                  </span>
                  <div
                    role="radiogroup"
                    aria-label={gt`Section color`}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={color === null}
                      aria-label={gt`Default color`}
                      onClick={() => setColor(null)}
                      className={cn(
                        "flex size-5 cursor-pointer items-center justify-center rounded-full border border-border bg-muted/60 text-2xs text-muted-foreground transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        color === null && "ring-2 ring-inset ring-ring",
                      )}
                    >
                      /
                    </button>
                    {PROJECT_ICON_COLORS.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={color === option.value}
                        aria-label={m(option.label)}
                        onClick={() => setColor(option.value)}
                        className={cn(
                          "size-5 cursor-pointer rounded-full transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          option.swatchClassName,
                          color === option.value && "ring-2 ring-inset ring-foreground/80",
                        )}
                      />
                    ))}
                  </div>
                </div>
              </div>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              variant={isDelete ? "destructive" : "default"}
              disabled={!isDelete && trimmedName.length === 0}
            >
              {isDelete ? gt`Delete section` : request.kind === "edit" ? gt`Save` : gt`Create`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
