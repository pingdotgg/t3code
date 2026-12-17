import type { EnvironmentId, PluginRecord, ThreadToolOverrides } from "@t3tools/contracts";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import type { Thread } from "../../types";
import { toastManager } from "../ui/toast";

type Kind = "skills" | "plugins";

/** Claude plugins that ship hooks change how the agent behaves; a thread switches them as modes. */
function modePlugins(records: ReadonlyArray<PluginRecord> | null): ReadonlyArray<PluginRecord> {
  return (records ?? []).filter(
    (record) => record.provider === "claude" && record.enabled && record.hasHooks,
  );
}

/**
 * Per-thread switches under the composer: the project's own skills, and for Claude its mode
 * plugins. A plugin switch lands when the next turn opens its session, so it never stops a turn.
 */
export function ComposerToolChips({
  environmentId,
  thread,
  projectSkills,
  claude,
  size,
}: {
  environmentId: EnvironmentId;
  thread: Thread;
  projectSkills: ReadonlyArray<string>;
  claude: boolean;
  size: "sm" | "xs";
}) {
  const gt = useGT();
  const m = useMessages();
  const plugins = useEnvironmentQuery(
    claude ? serverEnvironment.pluginsList({ environmentId, input: {} }) : null,
    m,
  );
  const setToolOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  // Plugin id to the run it was switched during: the note shows only while that run lasts.
  const [pending, setPending] = useState<ReadonlyMap<string, string | undefined>>(new Map());
  const working = isThreadWorking(thread);
  const modes = modePlugins(plugins.data);
  if (projectSkills.length === 0 && modes.length === 0) return null;

  const overrides: ThreadToolOverrides = thread.source.toolOverrides ?? {};
  const isOn = (kind: Kind, id: string) => overrides[kind]?.[id] !== false;
  const toggle = async (kind: Kind, id: string) => {
    const result = await setToolOverrides({
      environmentId,
      input: {
        threadId: thread.id,
        toolOverrides: { ...overrides, [kind]: { ...overrides[kind], [id]: !isOn(kind, id) } },
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't switch ${{ name: id }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    if (kind === "plugins" && working) {
      setPending((current) => new Map(current).set(id, thread.latestRun?.runId));
    }
  };

  const chip = (kind: Kind, id: string, label: string) => {
    const on = isOn(kind, id);
    // A skill switch replaces the session, so it waits for the turn; a plugin one never does.
    const blocked = kind === "skills" && working;
    const later =
      kind === "plugins" &&
      working &&
      pending.has(id) &&
      pending.get(id) === thread.latestRun?.runId;
    return (
      <button
        key={`${kind}:${id}`}
        type="button"
        aria-pressed={on}
        disabled={blocked}
        aria-label={
          blocked ? gt`${{ name: label }}: skills can switch once this turn finishes` : undefined
        }
        onClick={() => void toggle(kind, id)}
        className={cn(
          "shrink-0 rounded-md border px-1.5 py-0.5 disabled:opacity-50",
          on
            ? "border-border text-foreground"
            : "border-dashed border-border/60 text-muted-foreground line-through",
          size === "xs" ? "text-xs" : "text-sm",
        )}
      >
        {label}
        {later ? (
          <span className="ms-1 text-muted-foreground no-underline">{gt`applies next turn`}</span>
        ) : null}
      </button>
    );
  };

  return (
    <div
      data-composer-tool-chips
      className="flex min-w-0 shrink items-center gap-1 overflow-hidden"
    >
      {projectSkills.map((name) => chip("skills", name, name))}
      {modes.map((record) => chip("plugins", record.id, record.name))}
    </div>
  );
}
