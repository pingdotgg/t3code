import { workspaceAreaProps } from "../lib/workspaceFocus";
import { T, useGT } from "gt-react";
import { isCloudEnvironment } from "@t3tools/client-runtime/operations/repositories";
import { BookMarkedIcon, MessageSquareDashedIcon, PlusIcon } from "lucide-react";

import { openCommandPalette } from "../commandPaletteBus";
import { isElectron } from "../env";
import { useScratchProject } from "../hooks/useScratchProject";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { Button } from "./ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function NoProjectsHero() {
  const gt = useGT();
  const contentArea = workspaceAreaProps("home", 1, gt`Home`);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTargetEnvironmentId = scratchEnvironmentId(primaryEnvironmentId);
  const connected = useEnvironments().environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const [onlyEnvironment] = connected;
  const cloudEnvironmentId =
    connected.length === 1 && isCloudEnvironment(onlyEnvironment?.serverConfig)
      ? onlyEnvironment!.environmentId
      : null;

  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty size="hero" className="flex-1">
          <div className="w-full max-w-lg px-8 py-12">
            <EmptyHeader className="max-w-none">
              <EmptyTitle>
                <T>What should we work on?</T>
              </EmptyTitle>
              <EmptyDescription>
                {cloudEnvironmentId !== null
                  ? gt`Pick a repository, and an agent works on it in the cloud, even while your computer is off.`
                  : scratchTargetEnvironmentId === null
                    ? gt`Add a project to start your first thread.`
                    : gt`Add a project, or start without one.`}
              </EmptyDescription>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {cloudEnvironmentId !== null ? (
                  <>
                    <Button
                      size="sm"
                      onClick={() =>
                        openCommandPalette({
                          open: "add-project",
                          cloud: { environmentId: cloudEnvironmentId, start: "choose" },
                        })
                      }
                    >
                      <BookMarkedIcon className="size-4" />
                      <T>Choose a GitHub repository</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        openCommandPalette({
                          open: "add-project",
                          cloud: { environmentId: cloudEnvironmentId, start: "create" },
                        })
                      }
                    >
                      <PlusIcon className="size-4" />
                      <T>Create a new repository</T>
                    </Button>
                  </>
                ) : (
                  <Button size="sm" onClick={() => openCommandPalette({ open: "add-project" })}>
                    <PlusIcon className="size-4" />
                    <T>Add project</T>
                  </Button>
                )}
                {scratchTargetEnvironmentId === null ? null : (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void startScratchThread(scratchTargetEnvironmentId)}
                  >
                    <MessageSquareDashedIcon className="size-4" />
                    <T>Start without a project</T>
                  </Button>
                )}
              </div>
            </EmptyHeader>
          </div>
        </Empty>
      </div>
    </SidebarInset>
  );
}
