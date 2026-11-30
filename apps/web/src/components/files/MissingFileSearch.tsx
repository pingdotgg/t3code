import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  broaderWorkspaceLinkQuery,
  findBroaderWorkspaceLink,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { Button } from "~/components/ui/button";
import { useProjects } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export function MissingFileSearch(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string;
  readonly onOpen: (path: string) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const run = useAtomQueryRunner(projectEnvironment.searchEntries, {
    reportFailure: false,
    refresh: true,
  });
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<"idle" | "searching" | "missing" | "failed">("idle");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the external RPC when this preview unmounts.
  useEffect(() => () => request.current?.abort(), []);
  const query = broaderWorkspaceLinkQuery(props.path, props.cwd);
  if (query === null) return null;
  const search = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus("searching");
    try {
      const match = await findBroaderWorkspaceLink({
        relativePath: query,
        cwd: props.cwd,
        environmentId: props.environmentId,
        roots: projects
          .filter((project) => project.environmentId === props.environmentId)
          .map((project) => project.workspaceRoot),
        isCurrent: () => !controller.signal.aborted,
        search: async (cwd, query) => {
          const result = await run(
            {
              environmentId: props.environmentId,
              input: { cwd, query, kind: "file", limit: WORKSPACE_BASENAME_LOOKUP_LIMIT },
            },
            { signal: controller.signal },
          );
          if (result._tag !== "Success") throw new Error("File search failed");
          return result.value.entries;
        },
      });
      if (controller.signal.aborted) return;
      if (match !== null) {
        setStatus("idle");
        props.onOpen(match);
      } else setStatus("missing");
    } catch {
      if (!controller.signal.aborted) {
        controller.abort();
        setStatus("failed");
      }
    }
  };
  return (
    <div className="flex flex-col items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={status === "searching"}
        onClick={() => void search()}
      >
        {status === "searching" ? gt("Searching…") : gt("Search projects for file")}
      </Button>
      {status === "missing" || status === "failed" ? (
        <p role="status" className="text-muted-foreground">
          {status === "missing"
            ? gt("No unique matching file found.")
            : gt("File search failed. Try again.")}
        </p>
      ) : null}
    </div>
  );
}
