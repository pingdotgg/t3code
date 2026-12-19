import { useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import type { WorkflowRunsAboutInput } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { useWorkflowEnvironmentIds } from "./useWorkflowEnvironmentIds";
import { WorkflowChip, WorkflowStateWord } from "./WorkflowRunFeed";

/** The workflow runs about `item` or that touched it on any connected server, on its own view. */
export function WorkflowRunsAbout({ item }: { readonly item: WorkflowRunsAboutInput }) {
  const gt = useGT();
  const rows = useAtomValue(
    serverEnvironment.workflowRunsAboutEverywhere({
      environmentIds: useWorkflowEnvironmentIds(),
      input: item,
    }),
  );
  if (rows.length === 0) return null;
  return (
    <section className="mt-3 space-y-1">
      <h3 className="text-xs font-medium text-muted-foreground">{gt`Workflow runs`}</h3>
      <ul className="space-y-0.5">
        {rows.map(({ environmentId, node }) => {
          const question = node.questions[0];
          const questionTitle =
            question === undefined ? null : readWorkflowQuestion(question).title;
          return (
            <li key={`${environmentId}:${node.run.runId}`}>
              <Link
                to="/workflows"
                search={{ env: environmentId, run: node.run.runId }}
                className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset focus-visible:outline-none"
              >
                <WorkflowChip name={node.run.workflow} />
                <span
                  className="min-w-0 flex-1 truncate text-foreground"
                  dir={textDirection(node.run.title)}
                >
                  {node.run.title}
                </span>
                {questionTitle === null ? null : (
                  <span
                    className="min-w-0 max-w-1/2 truncate text-muted-foreground"
                    dir={textDirection(questionTitle)}
                  >
                    {questionTitle}
                  </span>
                )}
                <WorkflowStateWord node={node} />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
