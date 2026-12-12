import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
  type CitationSource,
} from "@t3tools/contracts";

const origin = {
  user: "author",
  card: "generated",
  draft: "generated",
  html: "generated",
  app: "external",
  tool: "external",
  file: "external",
  pdf: "external",
  terminal: "external",
  diff: "external",
} satisfies Record<CitationSource["kind"], "author" | "generated" | "external">;

const requirements = {
  cite: ["composer"],
  save: [],
  comment: ["composer", "generated"],
  rate: ["generated"],
  sideChat: ["sideChat"],
  read: ["speech"],
} as const;

export function selectionActions(
  citation: AssistantCitation,
  host: { composer: boolean; sideChat: boolean; speech: boolean },
) {
  const capabilities = {
    ...host,
    generated: !citation.source || origin[citation.source.kind] === "generated",
  };
  const supports = (action: keyof typeof requirements) =>
    requirements[action].every((key) => capabilities[key]);
  return { supports, tooLong: citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH };
}
