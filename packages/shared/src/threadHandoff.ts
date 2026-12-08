/** Keeps the new thread's first message under t3_thread_launch's 120,000-character message cap. */
export const HANDOFF_FILE_CHAR_LIMIT = 100_000;

export function freshHandoffRequestPrompt(note: string): string {
  const prompt = `Hand this work off to a fresh thread that has none of this conversation.

1. Write a self-contained handoff file in Markdown, at most 100,000 characters. A new agent must be able to continue from it alone: the goal and constraints, the current state (branch, commits, pull request, uncommitted changes), what is done, what is next in order, decisions already made and why, open questions, key files and commands, and how to verify the work. If dispatch or dp tracks this work, name its files and state (for example \`.claude/work/CURRENT.md\`, the \`.claude/plans/\` spec, the dp initiative slug and wave) and the next dispatch or dp command.
2. Save it in \`$T3CODE_HOME/handoffs/\` (or \`~/.t3/handoffs/\` when T3CODE_HOME is unset), creating the folder if needed and never inside the repository, named \`<yyyy-mm-dd>-<short-slug>.md\`.
3. If you are handing off to another machine, commit and push your branch first and say so in the file.
4. Call \`t3_thread_fresh_handoff\` with the file's path (and \`targetEnvironmentId\` only if the user named another machine), tell the user the new thread's link, and end your turn. Do not continue the work here.`;

  return note === "" ? prompt : `${prompt}\n\nNote from the user: ${note}`;
}

export function freshHandoffStartPrompt({
  sourceTitle,
  file,
  content,
  sameMachine,
}: {
  sourceTitle: string;
  file: string;
  content: string;
  sameMachine: boolean;
}): string {
  const pathSentence = sameMachine
    ? `It is saved at \`${file}\`; re-read it if you lose context.`
    : `It was written on another machine at \`${file}\`; that path does not exist here.`;

  return `You are continuing work handed off from the thread "${sourceTitle}". You have none of that conversation: the handoff file below is your whole context. ${pathSentence} Before acting, check that the state it describes still holds (git status, branch, pull request). If it names dispatch or dp state, resume through that state first. Then continue the work.\n\n<handoff-file>\n${content}\n</handoff-file>`;
}
