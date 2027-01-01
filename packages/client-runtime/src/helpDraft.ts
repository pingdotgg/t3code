import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isTriagePrompt, isTriagePromptOnly } from "@t3tools/shared/triagePrompt";
import { msg, type M } from "gt-i18n";

import { T3_CODE_DOCS_URL, type HelpTopic } from "./help.ts";

const ASK_CONTEXT = `Help me use T3 Code (${T3_CODE_DOCS_URL}).`;

// The context stays visible and editable. Put the cursor on a fresh line for the question.
export function helpDraftPrompt(playbook?: string) {
  return (playbook?.trimEnd() ?? ASK_CONTEXT) + "\n";
}

export function helpDraftTopic(prompt: string): HelpTopic | null {
  if (prompt.startsWith(ASK_CONTEXT)) return "ask";
  return isTriagePrompt(prompt) ? "triage" : null;
}

/** A playbook or docs link alone isn't a question. Attachments count separately. */
export function isEmptyHelpDraft(text: string) {
  return text === ASK_CONTEXT || isTriagePromptOnly(text);
}

/** Keep the starters available when the user pastes a screenshot first. */
export function helpSuggestionsTopic(prompt: string) {
  const topic = helpDraftTopic(prompt);
  if (topic === null) return null;
  const text = replaceComposerContextReferences(prompt, () => "").trim();
  return isEmptyHelpDraft(text) ? topic : null;
}

/** Show the user's question in the sidebar, not the same link on every draft. */
export function helpDraftPreview(prompt: string, m: M) {
  if (!prompt.startsWith(ASK_CONTEXT) && !prompt.startsWith("Read [")) return prompt;
  const end = prompt.indexOf("\n");
  const context = end === -1 ? prompt : prompt.slice(0, end);
  if (!isEmptyHelpDraft(context.trimEnd())) return prompt;
  const body = end === -1 ? "" : prompt.slice(end + 1).trimStart();
  return (
    body ||
    m(context.startsWith(ASK_CONTEXT) ? HELP_DRAFTS.ask.title : msg("Debug with your agent"))
  );
}

export const HELP_DRAFTS = {
  ask: {
    title: msg("Ask about T3 Code"),
    hint: msg("Paste a screenshot from another app and ask how to do the same thing here."),
    suggestions: [
      msg("How do I set up a provider?"),
      msg("How do I run agents on a remote machine?"),
      msg("How do I connect the mobile app?"),
      msg("Can I do what’s in this screenshot in T3 Code?"),
    ],
  },
  triage: {
    title: msg("What went wrong?"),
    hint: msg(
      "What did you try? What happened instead? Paste an error or screenshot if you have one.",
    ),
    suggestions: [
      msg("I can’t sign in to my provider."),
      msg("My agent stopped responding."),
      msg("I can’t connect to a remote machine."),
      msg("I can’t pair my phone."),
    ],
  },
} as const;
