import { withoutAskInstruction } from "@t3tools/shared/askPrompt";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isTriagePrompt, isTriagePromptOnly } from "@t3tools/shared/triagePrompt";
import { msg, type M } from "gt-i18n";

import type { HelpTopic } from "./help.ts";

/** The playbook link stays visible and editable. Put the cursor on a fresh line below it. */
export function triageDraftPrompt(playbook: string) {
  return playbook.trimEnd() + "\n";
}

/** An Ask draft opens empty, so each client keeps `ask` on the draft itself. */
export function helpDraftTopic(prompt: string, ask: boolean | undefined): HelpTopic | null {
  if (isTriagePrompt(prompt)) return "triage";
  return ask ? "ask" : null;
}

/** Which starters to offer. They stay until the user writes something of their own. */
export function helpSuggestionsFor(
  prompt: string,
  ask: boolean | undefined,
  hasImage: boolean,
): keyof typeof HELP_SUGGESTIONS | null {
  const topic = helpDraftTopic(prompt, ask);
  if (topic === null) return null;
  const text = replaceComposerContextReferences(prompt, () => "").trim();
  if (topic === "triage") return isTriagePromptOnly(text) ? "triage" : null;
  if (text !== "") return null;
  return hasImage ? "screenshot" : "ask";
}

/** The draft after picking a starter, with the cursor ready for more detail. */
export function withHelpSuggestion(prompt: string, suggestion: string) {
  const current = prompt.trimEnd();
  return (current ? current + "\n" : "") + suggestion + " ";
}

/** Show the user's own words in the sidebar and titles, without the text meant for the agent. */
export function helpDraftPreview(prompt: string, m: M) {
  if (!prompt.startsWith("Read [")) return withoutAskInstruction(prompt);
  const end = prompt.indexOf("\n");
  const context = end === -1 ? prompt : prompt.slice(0, end);
  if (!isTriagePromptOnly(context.trimEnd())) return prompt;
  const body = end === -1 ? "" : prompt.slice(end + 1).trimStart();
  return body || m(msg("Debug with your agent"));
}

export const ASK_PLACEHOLDER = msg("Ask a question, or add a screenshot from another app");
/** Fits the one-line composer on a phone. */
export const MOBILE_ASK_PLACEHOLDER = msg("Ask or add a screenshot");

export const HELP_DRAFTS = {
  ask: {
    title: msg("What do you want to know about T3 Code?"),
    hint: null,
  },
  triage: {
    title: msg("What went wrong?"),
    hint: msg(
      "What did you try? What happened instead? Paste an error or screenshot if you have one.",
    ),
  },
} as const;

const askSuggestions = (device: string) => [
  msg("How do I get one model to review another's work?"),
  msg("How do I run my agents on another computer?"),
  device,
  msg("What does settling a thread do?"),
  msg("How do I add an MCP server for all my agents?"),
];

export const HELP_SUGGESTIONS = {
  ask: askSuggestions(msg("How do I use T3 Code from my phone?")),
  screenshot: [msg("How do I do this in T3 Code?")],
  triage: [
    msg("I can’t sign in to my provider."),
    msg("My agent stopped responding."),
    msg("I can’t connect to a remote machine."),
    msg("I can’t pair my phone."),
  ],
};

/** The same starters in the mobile apps, where the phone is already connected. */
export const MOBILE_HELP_SUGGESTIONS = {
  ...HELP_SUGGESTIONS,
  ask: askSuggestions(msg("How do I get notifications on my phone?")),
};
