import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ListTodoIcon } from "lucide-react";

import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "../../state/entities";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { TaskDetail } from "./TaskDetail";
import { TruncatedText } from "./TaskPresentation";
import { useAllTaskSpecs, useTask } from "./taskSpecs";

export interface TaskSearch {
  readonly env: string;
  readonly thread: string;
}

/** One task on its own page: its spec and every session connected to it. */
export function TaskPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/task" });
  const ref = scopeThreadRef(search.env as EnvironmentId, search.thread as ThreadId);
  const task = useTask(ref);
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const specs = useAllTaskSpecs();
  const projects = useProjects();
  const projectName =
    task === null
      ? ""
      : (projects.find(
          (project) =>
            project.environmentId === task.manager.environmentId &&
            project.id === task.manager.projectId,
        )?.title ?? "");

  return (
    <SidebarInset
      {...workspaceAreaProps("task", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Task breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem>
              <Link to="/tasks" className="hover:text-foreground">
                <T context="breadcrumb link to the list of tasks">Tasks</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              {task === null ? null : (
                <TruncatedText
                  text={task.manager.title}
                  render={<h1 dir="auto" className="truncate" />}
                />
              )}
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {task !== null ? (
            <TaskDetail key={task.key} task={task} projectName={projectName} />
          ) : !bootstrapped || specs.loading ? (
            <div
              role="status"
              className="flex h-full items-center justify-center gap-2 text-muted-foreground text-sm"
            >
              <Spinner aria-hidden />
              <T>Loading the task…</T>
            </div>
          ) : (
            <Empty className="h-full">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ListTodoIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>This task is gone</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Its thread was archived or deleted, or its spec file was removed. See all{" "}
                    <Link to="/tasks" className="underline underline-offset-2">
                      tasks
                    </Link>
                    .
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </main>
      </div>
    </SidebarInset>
  );
}
