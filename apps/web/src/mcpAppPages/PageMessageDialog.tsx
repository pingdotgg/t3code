import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { useScratchProject } from "../hooks/useScratchProject";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import type { PageMessageRequest } from "./usePageHandlers";

export type PageMessageTarget =
  | { readonly _tag: "project"; readonly project: EnvironmentProject }
  | { readonly _tag: "scratch" };

const SCRATCH = "scratch";

/** Asks which project a page's message starts its thread in: the most recently active by default. */
export function PageMessageDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly appTitle: string;
  readonly request: PageMessageRequest | null;
}) {
  const gt = useGT();
  const projects = sortScopedProjectsForSidebar(
    useProjects().filter(
      (project) => project.environmentId === props.environmentId && project.archivedAt == null,
    ),
    useVisibleThreadShells(),
    "updated_at",
  );
  const { scratchWorkspaceRootFor } = useScratchProject();
  const offersScratch =
    projects.length === 0 && scratchWorkspaceRootFor(props.environmentId) !== null;
  const keyOf = (project: EnvironmentProject) =>
    scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
  const [picked, setPicked] = useState<string | null>(null);
  const selected =
    projects.find((project) => keyOf(project) === picked) ?? projects[0] ?? undefined;
  const value = selected === undefined ? (offersScratch ? SCRATCH : null) : keyOf(selected);
  const { request } = props;
  const answer = (target: PageMessageTarget | null) => {
    setPicked(null);
    request?.answer(target);
  };

  return (
    <AlertDialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) answer(null);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Start a thread from ${{ app: props.appTitle }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="line-clamp-6 whitespace-pre-line">{request?.text}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="px-6">
          {value === null ? (
            <p className="text-muted-foreground text-sm">
              <T>This environment has no project to start the thread in.</T>
            </p>
          ) : (
            <Select value={value} onValueChange={(next) => setPicked(next)}>
              <SelectTrigger aria-label={gt`Project`} className="w-full">
                <SelectValue>{selected?.title ?? gt`Scratch project`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {offersScratch ? (
                  <SelectItem value={SCRATCH}>{gt`Scratch project`}</SelectItem>
                ) : (
                  projects.map((project) => (
                    <SelectItem key={keyOf(project)} value={keyOf(project)}>
                      {project.title}
                    </SelectItem>
                  ))
                )}
              </SelectPopup>
            </Select>
          )}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={value === null}
            onClick={() =>
              answer(
                selected === undefined
                  ? { _tag: "scratch" }
                  : { _tag: "project", project: selected },
              )
            }
          >
            <T>Start thread</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
