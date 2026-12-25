import { defineRule } from "@oxlint/plugins";

const COMBINATOR_PATTERN = /[\s>+~]/u;
// A class, id, attribute, or leading tag narrows a compound. Negated ones don't,
// so `:not(...)` is removed before this check.
const NARROWING_PATTERN = /[.#[]|^[a-z]/iu;
const ROOT_COMPOUND_PATTERN = /^(?:html|body|:root)(?![\w-])/iu;

// group-[...] and peer-[...] match the .group/.peer element, in-[...] matches an
// ancestor, and data-[...] and aria-[...] hold attribute values, not selectors.
const GROUP_PREFIX_PATTERN = /(?:^|:)(?:group|peer)-$/u;
const ANCESTOR_PREFIX_PATTERN = /(?:^|:)in-$/u;
const ATTRIBUTE_PREFIX_PATTERN = /(?:^|:)(?:data|aria)-$/u;
const QUOTED_PATTERN = /(["'])(?:\\.|(?!\1).)*\1/gu;

// These style another element than the one with the :has(), e.g. [.x:has(...)~&].
const GROUP_HAS_PREFIX_PATTERN = /(?:^|:)(?:group|peer)-has-$/u;
const SIBLING_PATTERN = /^\s*[~+]\s*&/u;
const NEGATED_POSITION_PATTERN = /:not\([^()]*:(?:empty|(?:first|last|only|nth)-)/u;

const VARIANT_END_PATTERN = /^(?:\/[\w-]+)?:/u;

function variantGroups(token: string): { prefix: string; group: string; relative: string }[] {
  const groups: { prefix: string; group: string; relative: string }[] = [];
  let depth = 0;
  let start = -1;
  for (let index = 0; index < token.length; index++) {
    const char = token[index];
    if (char === "[") {
      if (depth === 0) start = index + 1;
      depth++;
    } else if (char === "]" && depth > 0) {
      depth--;
      if (depth === 0 && VARIANT_END_PATTERN.test(token.slice(index + 1))) {
        const prefix = token.slice(0, start - 1);
        if (ATTRIBUTE_PREFIX_PATTERN.test(prefix)) continue;
        const group = token.slice(start, index);
        // Tailwind writes spaces as "_".
        const relative = group.toLowerCase().replace(QUOTED_PATTERN, '""').replaceAll("_", " ");
        groups.push({ prefix, group, relative });
      }
    }
  }
  return groups;
}

/** Index of the ")" closing the "(" at `open`, or the selector's length. */
function closingParen(selector: string, open: number): number {
  let depth = 0;
  for (let index = open; index < selector.length; index++) {
    if (selector[index] === "(") depth++;
    else if (selector[index] === ")" && --depth === 0) return index;
  }
  return selector.length;
}

/**
 * Whether nothing after `from` in the enclosing branch is joined by a combinator,
 * i.e. the element ending at `from` is the subject that its wrapper matches.
 */
function isWrapperSubject(selector: string, from: number): boolean {
  let depth = 0;
  for (let index = from; index < selector.length; index++) {
    const char = selector[index] ?? "";
    if (char === "(") depth++;
    else if (char === ")") {
      if (depth === 0) return true;
      depth--;
    } else if (depth > 0) continue;
    else if (char === ",") return true;
    else if (COMBINATOR_PATTERN.test(char)) {
      const next = selector.slice(index).trimStart()[0];
      if (/\s/u.test(char) && (next === undefined || next === ")" || next === ",")) continue;
      return false;
    }
  }
  return true;
}

/** The compound selector each `:has(` in `selector` is attached to. */
function hasCompounds(selector: string): string[] {
  const compounds: string[] = [];
  let index = selector.indexOf(":has(");
  while (index !== -1) {
    let compound = "";
    let depth = 0;
    let subjectEnd = closingParen(selector, index + ":has".length) + 1;
    // Other branches of a selector list are skipped until the wrapper that holds
    // them opens. An unbalanced "(" means the :has() sits inside :not()/:is()/
    // :where(); the compound outside that wrapper applies only when the :has()
    // is in the wrapper's subject position.
    let skippingBranch = false;
    for (let position = index - 1; position >= 0; position--) {
      const char = selector[position] ?? "";
      if (char === ")") depth++;
      else if (char === "(") {
        if (depth > 0) depth--;
        else {
          if (!isWrapperSubject(selector, subjectEnd)) break;
          skippingBranch = false;
          subjectEnd = closingParen(selector, position) + 1;
        }
      } else if (depth === 0 && char === ",") {
        skippingBranch = true;
        continue;
      } else if (depth === 0 && !skippingBranch && COMBINATOR_PATTERN.test(char)) break;
      if (!skippingBranch) compound = char + compound;
    }
    compounds.push(compound);
    index = selector.indexOf(":has(", index + 1);
  }
  return compounds;
}

/** `compound` without any `:not(...)`, including one left open around the `:has()`. */
function withoutNegations(compound: string): string {
  let result = "";
  let index = 0;
  while (index < compound.length) {
    if (!compound.startsWith(":not(", index)) {
      result += compound[index];
      index++;
      continue;
    }
    let depth = 0;
    for (index += ":not".length; index < compound.length; index++) {
      if (compound[index] === "(") depth++;
      else if (compound[index] === ")" && --depth === 0) break;
    }
    index++;
  }
  return result;
}

/** Arbitrary variants in `text` whose `:has()` is unanchored or anchored to the document root. */
function findUnscopedHasVariants(text: string): string[] {
  // Selectors are ASCII case-insensitive.
  if (!text.toLowerCase().includes(":has(")) return [];
  const offenders: string[] = [];
  for (const token of text.split(/\s+/u)) {
    for (const { prefix, group, relative } of variantGroups(token)) {
      // "&" is the element carrying the class. A selector without "&" applies to
      // that element, as `&:is(...)`.
      const owner = GROUP_PREFIX_PATTERN.test(prefix) ? ".group" : ".self";
      const selector = ANCESTOR_PREFIX_PATTERN.test(prefix)
        ? `:is(${relative.replaceAll("&", "*")}) .self`
        : relative.includes("&")
          ? relative.replaceAll("&", owner)
          : `${owner}:is(${relative})`;
      const unscoped = hasCompounds(selector).some((compound) => {
        const anchor = withoutNegations(compound);
        return !NARROWING_PATTERN.test(anchor) || ROOT_COMPOUND_PATTERN.test(anchor);
      });
      if (unscoped) offenders.push(`[${group}]`);
    }
  }
  return offenders;
}

/** The compounds that have "&" as a later sibling, e.g. ".x:has(.y)" of ".x:has(.y)~&". */
function siblingCompounds(selector: string): string[] {
  const compounds: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index++) {
    const char = selector[index] ?? "";
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (depth > 0) continue;
    else if (SIBLING_PATTERN.test(selector.slice(index)))
      compounds.push(selector.slice(start, index));
    else if (char === "," || COMBINATOR_PATTERN.test(char)) start = index + 1;
  }
  return compounds;
}

function hasArguments(compound: string): string[] {
  return [...compound.matchAll(/:has\(/gu)].map(({ index }) =>
    compound.slice(index, closingParen(compound, index + ":has".length)),
  );
}

function findNegatedPositionVariants(text: string): string[] {
  if (!text.toLowerCase().includes(":not(")) return [];
  return text
    .split(/\s+/u)
    .flatMap((token) => variantGroups(token))
    .filter(({ prefix, relative }) =>
      (GROUP_HAS_PREFIX_PATTERN.test(prefix)
        ? [relative]
        : siblingCompounds(relative).flatMap(hasArguments)
      ).some((argument) => NEGATED_POSITION_PATTERN.test(argument)),
    )
    .map(({ prefix, group }) => `${prefix}[${group}]`);
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Tailwind variants with a :has() that makes a browser restyle the whole page for unrelated changes.",
    },
  },
  create(context) {
    const messages = (text: string) => [
      ...findUnscopedHasVariants(text).map(
        (variant) =>
          `Anchor the :has() in ${variant} to a class, attribute, or tag below the document root, e.g. [&+[data-x]_…] or a has-* variant. Chrome evaluates an unanchored :has() on every ancestor, so any DOM change then restyles the whole page.`,
      ),
      ...findNegatedPositionVariants(text).map(
        (variant) =>
          `Say what ${variant} looks for without the :not(), e.g. [data-x]>* for [data-x]:not(:empty). With a negated :empty, :first-child or similar here, Safari restyles the whole page each time an icon is added or removed.`,
      ),
    ];
    return {
      Literal(node) {
        if (typeof node.value !== "string") return;
        for (const message of messages(node.value)) context.report({ node, message });
      },
      TemplateElement(node) {
        for (const message of messages(node.value.cooked ?? node.value.raw)) {
          context.report({ node, message });
        }
      },
    };
  },
});
