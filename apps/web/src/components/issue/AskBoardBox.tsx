import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";
import { useId, useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";

import { localDateKey } from "../daily/dailyPrompt.logic";
import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { readWorkSignals } from "../workSignals/readWorkSignals";
import { boardSnapshot, buildAskBoardPrompt } from "./askBoard.logic";

/**
 * "Ask the board": a question, with the loaded items and the work signals, goes into a new agent
 * thread's composer, and that thread opens. The agent is told to answer read-only.
 */
export function AskBoardBox({
  rows,
  iteration,
}: {
  rows: ReadonlyArray<EnvironmentIssueEntry>;
  /** The sprint the board is filtered to, when the filter names one. */
  iteration: string | null;
}) {
  const gt = useGT();
  const newThread = useNewThreadHandler();
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const suggestions = [
    gt`What's blocking this sprint?`,
    gt`What did I touch yesterday?`,
    gt`What's at risk?`,
    gt`What should I pick up next?`,
  ];
  const first = rows[0];

  const ask = async (text: string) => {
    const asked = text.trim();
    if (asked.length === 0 || busy || first === undefined) return;
    setBusy(true);
    try {
      const project = { environmentId: first.environmentId, projectId: first.projectId };
      const prompt = buildAskBoardPrompt({
        question: asked,
        snapshot: boardSnapshot(rows, iteration),
        signalsJson: await readWorkSignals(project),
        today: localDateKey(new Date()),
      });
      const opened = await newThread(
        scopeProjectRef(project.environmentId, project.projectId),
      ).catch(() => null);
      if (opened === null) {
        toastManager.add({
          type: "error",
          title: gt`Could not open a thread for the question`,
          description: gt`Try again from the project.`,
        });
        return;
      }
      writeHandoffToComposer(opened.draftId, { prompt });
      setQuestion("");
      toastManager.add({
        type: "success",
        title: gt`Question ready`,
        description: gt`Send it from the composer; the answer streams in this thread. The agent only reads.`,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      role="search"
      aria-label={gt`Ask the board`}
      className="flex min-w-0 basis-full flex-wrap items-center gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void ask(question);
      }}
    >
      <label htmlFor={inputId} className="sr-only">
        {gt`Ask the board`}
      </label>
      <input
        id={inputId}
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
        placeholder={gt`Ask the board…`}
        disabled={first === undefined}
        maxLength={500}
        className="h-6 min-w-48 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      />
      <Button
        type="submit"
        size="xs"
        variant="outline"
        aria-busy={busy || undefined}
        disabled={busy || first === undefined || question.trim().length === 0}
      >
        <MessageCircleQuestionIcon aria-hidden className="size-3" />
        {gt`Ask`}
      </Button>
      {suggestions.map((suggestion) => (
        <button
          key={suggestion}
          type="button"
          disabled={busy || first === undefined}
          onClick={() => void ask(suggestion)}
          className="rounded-full border border-border px-2 py-0.5 text-2xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
        >
          {suggestion}
        </button>
      ))}
    </form>
  );
}
