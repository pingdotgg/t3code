// Clients recognize a sent question by this opening, so keep it when the wording changes.
const ASK_INSTRUCTION_OPENING = "[Sent from T3 Code's Ask about T3 Code. ";

const ASK_INSTRUCTION = `${ASK_INSTRUCTION_OPENING}This is a question about using T3 Code, and the user is already in the app. Before answering, find the relevant pages in https://t3.codes/docs/llms.txt and read them. Answer briefly from those docs and link the page. If they do not cover it, say so. If the user attached a screenshot, explain how to do what it shows in T3 Code. Explain, and change settings only if the user asks you to.]`;

/** Adds the instruction the agent needs to a question from "Ask about T3 Code". */
export function withAskInstruction(question: string) {
  const text = question.trimEnd();
  return text ? `${text}\n\n${ASK_INSTRUCTION}` : ASK_INSTRUCTION;
}

/** The question as the user wrote it. Clients show this and never the instruction. */
export function withoutAskInstruction(text: string) {
  const start = text.lastIndexOf(ASK_INSTRUCTION_OPENING);
  return start === -1 ? text : text.slice(0, start).trimEnd();
}
