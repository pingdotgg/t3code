import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";

import { isConsentShapedMcpElicitation } from "./CodexMcpElicitation.ts";

type McpElicitationContentValue = string | number | boolean | string[];

export type McpElicitationQuestionResponse =
  | { readonly action: "accept"; readonly content: Record<string, McpElicitationContentValue> }
  | { readonly action: "cancel" };

export interface McpElicitationQuestionForm {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /** `null` is a card that was withdrawn or dismissed, never an empty submission. */
  readonly respond: (answers: ProviderUserInputAnswers | null) => McpElicitationQuestionResponse;
}

export type McpElicitationShape =
  | { readonly kind: "approval" }
  | { readonly kind: "questions"; readonly form: McpElicitationQuestionForm }
  | { readonly kind: "unsupported" };

/**
 * Consent-shaped forms keep the approval card. Any other form is asked as a question card
 * through the mapper ACP uses, or is `unsupported` when that mapper cannot ask it: filling it
 * from schema defaults would answer for the person.
 */
export function classifyMcpElicitation(input: {
  readonly mode: string;
  readonly requestedSchema?: unknown;
  readonly message: string;
  readonly serverLabel: string;
}): McpElicitationShape {
  if (isConsentShapedMcpElicitation(input)) return { kind: "approval" };
  const message = input.message.trim();
  const heading = message === "" ? input.serverLabel : `${input.serverLabel}: ${message}`;
  const parsed = parseElicitationForm(input.requestedSchema, heading);
  if (parsed === undefined || parsed.questions.length === 0) return { kind: "unsupported" };
  const [first, ...rest] = parsed.questions;
  // The mapper asks a field's own description when it has one, which would leave the
  // server's message and name off the card.
  const questions =
    first === undefined || first.question === heading
      ? parsed.questions
      : [{ ...first, question: `${heading}\n\n${first.question}` }, ...rest];
  return {
    kind: "questions",
    form: {
      questions,
      respond: (answers) => {
        const content = answers === null ? undefined : parsed.content(answers);
        return content === undefined
          ? { action: "cancel" }
          : {
              action: "accept",
              content: Object.fromEntries(
                Object.entries(content).map(([key, value]) => [
                  key,
                  typeof value === "object" ? [...value] : value,
                ]),
              ),
            };
      },
    },
  };
}
