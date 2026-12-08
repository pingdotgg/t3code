import { describe, expect, it } from "vite-plus/test";

import {
  freshHandoffRequestPrompt,
  freshHandoffStartPrompt,
  HANDOFF_FILE_CHAR_LIMIT,
} from "./threadHandoff.ts";

describe("freshHandoffRequestPrompt", () => {
  it("names the fresh handoff tool and ends with the full note in its own paragraph", () => {
    const prompt = freshHandoffRequestPrompt("Finish the tests.\nThen update the PR.");
    const finalParagraph = "\n\nNote from the user: Finish the tests.\nThen update the PR.";

    expect(prompt).toContain("Call `t3_thread_fresh_handoff` with the file's path");
    expect(prompt.slice(-finalParagraph.length)).toBe(finalParagraph);
  });

  it("tells the agent the size limit the server enforces", () => {
    expect(freshHandoffRequestPrompt("")).toContain(
      `at most ${HANDOFF_FILE_CHAR_LIMIT.toLocaleString("en-US")} characters`,
    );
  });

  it("tells the agent to save the file in the RuCode home's handoffs folder, not the repository or temp", () => {
    const prompt = freshHandoffRequestPrompt("");

    expect(prompt).toContain("`$T3CODE_HOME/handoffs/`");
    expect(prompt).toContain("`~/.t3/handoffs/` when T3CODE_HOME is unset");
    expect(prompt).toContain("never inside the repository");
    expect(prompt).not.toContain("temp");
  });

  it("omits the note paragraph when the note is empty", () => {
    const prompt = freshHandoffRequestPrompt("");

    expect(prompt).toContain("Call `t3_thread_fresh_handoff` with the file's path");
    expect(prompt).not.toContain("Note from the user");
  });
});

describe("freshHandoffStartPrompt", () => {
  it.each([
    {
      sameMachine: true,
      pathSentence: "It is saved at `/tmp/handoff.md`; re-read it if you lose context.",
      otherPathSentence: "that path does not exist here",
    },
    {
      sameMachine: false,
      pathSentence:
        "It was written on another machine at `/tmp/handoff.md`; that path does not exist here.",
      otherPathSentence: "re-read it if you lose context",
    },
  ])(
    "wraps the Markdown and describes path access when sameMachine is $sameMachine",
    ({ sameMachine, pathSentence, otherPathSentence }) => {
      const prompt = freshHandoffStartPrompt({
        sourceTitle: "Retry behavior",
        file: "/tmp/handoff.md",
        content: "# Next steps\n\nRun the tests.",
        sameMachine,
      });
      const handoffBlock = "\n\n<handoff-file>\n# Next steps\n\nRun the tests.\n</handoff-file>";

      expect(prompt).toContain('from the thread "Retry behavior".');
      expect(prompt).toContain(pathSentence);
      expect(prompt).not.toContain(otherPathSentence);
      expect(prompt.slice(-handoffBlock.length)).toBe(handoffBlock);
    },
  );
});
