import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { useNavigate } from "@tanstack/react-router";
import { MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { useVisibleThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { usePlanaProperties } from "./useActiveProperty";

/* oxlint-disable t3code/no-untranslated-copy -- Plana Swedish domain copy */
export function PlanaPropertyCards({
  activeProject,
}: {
  activeProject: EnvironmentProject;
}): ReactNode {
  const navigate = useNavigate();
  const { properties } = usePlanaProperties();
  const threads = useVisibleThreadShells();

  const propertyThreads = threads
    .filter(
      (thread) =>
        thread.environmentId === activeProject.environmentId &&
        thread.projectId === activeProject.id,
    )
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const activeThreadCount = propertyThreads.filter((thread) => isThreadWorking(thread)).length;

  return (
    <div className="pointer-events-auto mx-auto flex w-full max-w-4xl flex-col gap-5 px-4 pt-3 pb-8 sm:px-6">
      <div className="grid gap-4 md:grid-cols-2">
        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground">Fastigheten</h2>
          <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-4 text-sm">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">Mapp</span>
              <span className="truncate font-mono text-xs text-foreground">
                {activeProject.workspaceRoot}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">Fastigheter</span>
              <span className="font-medium text-foreground tabular-nums">{properties.length}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">Samtal för fastigheten</span>
              <span className="flex items-center gap-2 font-medium text-foreground tabular-nums">
                {propertyThreads.length}
                {activeThreadCount > 0 ? (
                  <Badge size="sm" variant="info">
                    {activeThreadCount} pågår
                  </Badge>
                ) : null}
              </span>
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
            Senaste samtal
          </h2>
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-card">
            {propertyThreads.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                Inga samtal för den här fastigheten ännu. Skriv i chatten ovan för att börja.
              </p>
            ) : (
              propertyThreads.slice(0, 5).map((thread) => (
                <button
                  className="flex items-center justify-between gap-3 px-4 py-2.5 text-left text-sm hover:bg-accent/50"
                  key={`${thread.environmentId}:${thread.id}`}
                  onClick={() =>
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(
                        scopeThreadRef(thread.environmentId, thread.id),
                      ),
                    })
                  }
                  type="button"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate font-medium text-foreground">
                      {thread.title || "Nytt samtal"}
                    </span>
                  </span>
                  {isThreadWorking(thread) ? (
                    <Badge size="sm" variant="info">
                      Pågår
                    </Badge>
                  ) : null}
                </button>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
