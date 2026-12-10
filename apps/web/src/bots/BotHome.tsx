import { useAtomValue } from "@effect/atom-react";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";

import { useProject } from "../state/entities";
import { botsMessages } from "./messages";
import { botEnvironment } from "./state";

const memoryEntries = ["MEMORY.md", "memory/"];

export function BotHome({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const m = useMessages();
  const project = useProject(scopeProjectRef(environmentId, bot.homeProjectId));
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <section className="grid min-w-0 gap-2">
        <h4 className="font-medium">{m(botsMessages.home)}</h4>
        <code className="break-all text-xs text-muted-foreground">{project?.workspaceRoot}</code>
        <ul className="grid gap-1 font-mono text-xs">
          {memoryEntries.map((entry) => (
            <li key={entry}>{entry}</li>
          ))}
        </ul>
      </section>
      {bot.source.kind === "template" && (
        <BotTemplateDefinition environmentId={environmentId} templateId={bot.source.templateId} />
      )}
    </div>
  );
}

function BotTemplateDefinition({
  environmentId,
  templateId,
}: {
  environmentId: EnvironmentId;
  templateId: string;
}) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.template({ environmentId, input: { templateId } }));
  return (
    <section className="grid min-w-0 gap-2 border-t border-border pt-3">
      <h4 className="font-medium">{m(botsMessages.templateDefinition)}</h4>
      {AsyncResult.isSuccess(result) ? (
        <>
          <pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-xs">
            {JSON.stringify(result.value.manifest, null, 2)}
          </pre>
          {(
            [
              [botsMessages.soul, result.value.soul],
              [botsMessages.prompt, result.value.prompt],
            ] as const
          ).map(([label, value]) =>
            value === undefined ? null : (
              <details key={label} className="min-w-0">
                <summary>{m(label)}</summary>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs">
                  {value}
                </pre>
              </details>
            ),
          )}
        </>
      ) : (
        <p className="text-muted-foreground">
          {m(result._tag === "Failure" ? botsMessages.templateFailed : botsMessages.loading)}
        </p>
      )}
    </section>
  );
}
