import { T, useGT, useMessages, Var } from "gt-react";
import { RotateCcwIcon } from "lucide-react";

import { PluginCardShell } from "../core/PluginCardShell";
import type { PluginCardRendererProps } from "../core/types";
import { checkTone } from "./dispatchCards.logic";
import { CardStatusLabel } from "./shared/CardStatusLabel";
import { PluginCardActionButton } from "./shared/PluginCardActionButton";
import { shortSha } from "./shared/cardFormat.logic";

export function DispatchVerifyCard({
  card,
  threadRef,
}: PluginCardRendererProps<"dispatch.verify">) {
  const gt = useGT();
  const messages = useMessages();
  const data = card.data;
  const revision = shortSha(data.revision);
  return (
    <PluginCardShell
      label={gt("Verify", { $context: "noun, a verification run" })}
      title={
        <span className="inline-flex min-w-0 items-center gap-x-3">
          <span className="shrink-0">{gt("Verify", { $context: "noun, a verification run" })}</span>
          <span className="min-w-0 truncate font-mono font-normal">{data.task}</span>
          {revision === null ? null : (
            <span className="shrink-0 font-normal text-muted-foreground">
              <T>
                at{" "}
                <span className="font-mono">
                  <Var>{revision}</Var>
                </span>
              </T>
            </span>
          )}
        </span>
      }
      actions={
        <PluginCardActionButton
          card={card}
          actionId="rerun"
          threadRef={threadRef}
          icon={<RotateCcwIcon className="size-3" />}
        />
      }
    >
      {data.checks.length === 0 ? (
        <p className="px-3 pb-2.5 text-sm text-muted-foreground">
          <T>No checks yet</T>
        </p>
      ) : (
        <div className="chat-markdown px-3 pb-2">
          <table>
            <thead>
              <tr>
                <th>{gt("Check", { $context: "table column: the check's name" })}</th>
                <th>{gt("Result", { $context: "table column: what the check found" })}</th>
                <th>{gt("Status", { $context: "table column: pass, fail or running" })}</th>
              </tr>
            </thead>
            <tbody>
              {data.checks.map((check) => {
                return (
                  <tr key={check.name}>
                    <td>{check.name}</td>
                    <td>{check.summary}</td>
                    <td>
                      <CardStatusLabel {...checkTone(check.state, messages)} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </PluginCardShell>
  );
}
