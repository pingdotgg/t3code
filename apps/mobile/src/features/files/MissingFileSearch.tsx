import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  broaderWorkspaceLinkQuery,
  findBroaderWorkspaceLink,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { EmptyState } from "../../components/ui/EmptyState";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";

export function MissingFileSearch(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly path: string;
  readonly onOpen: (path: string) => void;
}) {
  const gt = useGT();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const run = useAtomQueryRunner(projectEnvironment.searchEntries, {
    reportFailure: false,
    refresh: true,
  });
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<"idle" | "searching" | "missing" | "failed">("idle");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the external RPC when this preview unmounts.
  useEffect(() => () => request.current?.abort(), []);
  const query = broaderWorkspaceLinkQuery(props.path, props.cwd);
  const search = async () => {
    if (query === null) return;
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
    <EmptyState
      title={gt("File unavailable")}
      detail={
        status === "searching"
          ? gt("Searching…")
          : status === "missing"
            ? gt("No unique matching file found.")
            : status === "failed"
              ? gt("File search failed. Try again.")
              : gt("The file could not be loaded. Please try again.")
      }
      {...(query !== null && status !== "searching"
        ? { actionLabel: gt("Search projects for file"), onAction: () => void search() }
        : {})}
    />
  );
}
