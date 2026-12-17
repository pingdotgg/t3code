import { TextGenerationOperation } from "@t3tools/contracts";

export interface TextGenerationSupport {
  readonly supportsInvestigation: boolean;
  readonly supportsBlindEvaluation?: boolean;
  readonly supportsConversationSummary?: boolean;
}

export function supportedTextGenerationOperations(options: TextGenerationSupport) {
  return TextGenerationOperation.literals.filter(
    (operation) =>
      (operation !== "generateReviewGuide" || options.supportsInvestigation) &&
      // The standing check must not see tools or workspace instructions either.
      ((operation !== "generateModelEvaluation" &&
        operation !== "checkFactStanding" &&
        operation !== "curateProjectMemory") ||
        options.supportsBlindEvaluation === true) &&
      (operation !== "generateConversationSummary" ||
        options.supportsConversationSummary !== false),
  );
}
