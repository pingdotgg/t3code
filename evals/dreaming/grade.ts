import { ThreadId } from "@t3tools/contracts";
import type { LearningProposal } from "@t3tools/provider-core/server/textGeneration";

import { makeDreamLedger } from "../../apps/server/src/learning/dreamLedger.ts";
import { buildDreamPrompt } from "../../apps/server/src/learning/dreamPrompt.ts";
import { renderThread } from "../../apps/server/src/learning/dreamTranscript.ts";
import { type cases, project } from "./cases.ts";

/** The prompt the server would send for a case, and a grader for the model's reply to it. */
export const prepare = ({ title, items, known, passes }: (typeof cases)[number]) => {
  const ledger = makeDreamLedger([]);
  const thread = { id: ThreadId.make("thread-1"), projectId: project, title };
  const rendered = renderThread({
    thread,
    items,
    mask: (text) => text,
    addSource: ledger.addSource,
  });
  if (rendered === null) throw new Error(`The thread "${title}" holds nothing to learn from.`);
  const delivered = known === undefined ? [] : [ledger.addLearning(known)];
  for (const id of delivered) ledger.markDelivered(id, thread.id);
  return {
    prompt: buildDreamPrompt({
      learnings: delivered.map(ledger.describeLearning),
      threads: [
        {
          title,
          project: ledger.projectId(project),
          delivered,
          continued: false,
          lines: rendered.lines,
        },
      ],
    }),
    grade: (reply: ReadonlyArray<LearningProposal>) => {
      ledger.review(reply);
      const { operations, rejectedCount } = ledger.result();
      return { kept: operations, rejectedCount, passed: passes(operations) };
    },
  };
};
