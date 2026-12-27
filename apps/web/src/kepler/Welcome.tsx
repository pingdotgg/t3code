import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { FolderOpenIcon, OrbitIcon, ArrowRightIcon } from "lucide-react";
import { openCommandPalette } from "../commandPaletteBus";
import { useScratchProject } from "../hooks/useScratchProject";
import { usePrimaryEnvironmentId } from "../state/environments";
import { isElectron } from "../env";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { SidebarInset } from "../components/ui/sidebar";
import { Button } from "../components/ui/button";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { NoProjectsHero } from "../components/NoProjectsHero";

export function Welcome() {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const [waiting, setWaiting] = useState(false);
  if (!primary) return <NoProjectsHero />;
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Home`)}
      role="main"
      className="h-dvh min-h-0 overflow-auto scrollbar-gutter-both"
    >
      <WorkspacePageHeader electron={isElectron} />
      <section className="m-auto w-full max-w-xl space-y-6 p-6">
        <div className="flex items-center gap-2 font-semibold text-primary">
          <OrbitIcon />
          <T>Kepler</T>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">
          <T>Start your first study</T>
        </h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          <T>
            Keep papers, questions and reviews together. You can organize sources and draft a paper
            before connecting an AI account.
          </T>
        </p>
        <div className="space-y-3 rounded-2xl border bg-card p-5">
          {scratchEnvironmentId(primary) === primary && (
            <Button
              disabled={waiting}
              onClick={async () => {
                setWaiting(true);
                await openScratchProject(primary).finally(() => setWaiting(false));
              }}
            >
              {waiting ? gt`Opening…` : gt`Open research room`}
              <ArrowRightIcon />
            </Button>
          )}
          <Button
            variant="outline"
            className="flex"
            onClick={() => openCommandPalette({ open: "add-project" })}
          >
            <FolderOpenIcon />
            <T>Choose a study folder</T>
          </Button>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>
              A dedicated folder helps keep unrelated files private. AI assistants may be able to
              read files inside it.
            </T>
          </p>
        </div>
        <Link className="text-sm underline underline-offset-4" to="/settings/providers">
          <T>Connect an AI account</T>
        </Link>
      </section>
    </SidebarInset>
  );
}
