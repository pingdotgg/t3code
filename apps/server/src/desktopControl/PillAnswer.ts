/** The callout id the pill's prompt asks the agent to answer in; its reply streams into it. */
export const ANSWER_CALLOUT = "answer";

const FILLERS =
  /^(?:(?:um+|uh+|er+|hmm+|so|okay|ok|hey|tandem|please|can you|could you)[\s,.!?]+)+/i;
const TITLE_CHARS = 44;

/** A short title for the pill from the request it is working on, so a revision visibly replaces it. */
export const pillTitle = (request: string) => {
  const words = request
    .replace(/\s+/g, " ")
    .trim()
    .replace(FILLERS, "")
    .replace(/[\s.!?,]+$/, "");
  if (words === "") return "";
  const title = words.charAt(0).toUpperCase() + words.slice(1);
  if (title.length <= TITLE_CHARS) return title;
  const cut = title.slice(0, TITLE_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
};

const RESEARCH =
  /\b(?:explain|summari[sz]e|summary|compare|comparison|research|investigate|audit|review|analy[sz]e|why|how (?:do|does|did|is|are)|what happened|list (?:all|every|the)|break (?:it |this |that )?down)\b/i;
const QUESTION =
  /\?|\b(?:what|why|how|which|when|where|who|whether|can|could|does|do|is|are|should)\b/i;
const LONG_QUESTION_CHARS = 140;

/** Whether a pill request wants a long written answer or just a quick action or lookup. */
export const classifyPillRequest = (text: string): "quick" | "research" =>
  RESEARCH.test(text) || (text.length > LONG_QUESTION_CHARS && QUESTION.test(text))
    ? "research"
    : "quick";

export const PILL_REPLY_MAX_CHARS = 100;

/** A pill bubble reply cut on a word boundary, ellipsis included, to at most `maxChars`. */
export const capPillReply = (text: string, maxChars = PILL_REPLY_MAX_CHARS) => {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const space = cut.search(/\s+\S*$/);
  const kept = space > maxChars / 2 ? cut.slice(0, space) : cut.slice(0, maxChars - 1);
  // Never leave half of a surrogate pair behind.
  return `${kept.replace(/[\uD800-\uDBFF]$/, "").replace(/[\s,.;:]+$/, "")}…`;
};
