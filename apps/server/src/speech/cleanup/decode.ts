import { type Atoms, DASHES, isCjk } from "./atoms.ts";
import { formatClockText } from "./clock.ts";
import type { Asr, Config, Decode } from "./config.ts";
import { actionCrf, gated, gatedBio, spanCrf } from "./crf.ts";
import { formatWithContext, type Kind, norm } from "./itn.ts";
import {
  type Action,
  caseLocked,
  enforce,
  ProtectedTerms,
  startsUppercaseLetter,
  surfaceLocked,
} from "./safety.ts";
import {
  chars,
  containsAny,
  endsWithAny,
  firstChar,
  lastChar,
  trimEndChars,
  trimStartChars,
} from "./text.ts";

/** One atom's model outputs, read at its first BPE token. */
export type Logits = {
  readonly action: ArrayLike<number>;
  readonly left: ArrayLike<number>;
  readonly right: ArrayLike<number>;
  readonly case: ArrayLike<number>;
  readonly span: ArrayLike<number>;
};

const actionOf = (state: number): Action =>
  state === 0
    ? "keep"
    : state <= 2
      ? "opener"
      : state <= 6
        ? "filler"
        : state <= 10
          ? "restart"
          : "correction";

/** The winning class when its softmax posterior reaches `floor`, else KEEP (0). */
function winner(logits: ArrayLike<number>, floor: number): number {
  let peak = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < logits.length; i += 1) peak = Math.max(peak, logits[i]!);
  let best = 0;
  while (best < logits.length && logits[best] !== peak) best += 1;
  let total = 0;
  for (let i = 0; i < logits.length; i += 1) total += Math.exp(Math.fround(logits[i]! - peak));
  return 1 / total >= floor ? best : 0;
}

/** CAP_FIRST and LOWER_FIRST touch scalar zero only; ALL_CAPS is the whole core. */
function casing(raw: string, edit: number): string {
  const [head, ...tail] = chars(raw);
  if (head === undefined) return "";
  if (edit === 1) return head.toUpperCase() + tail.join("");
  if (edit === 2) return head.toLowerCase() + tail.join("");
  if (edit === 3) return raw.toUpperCase();
  return raw;
}

const QUOTE_CLOSERS = "\"'”’)]}";
const WORD_WITH_COMMA = /^[\p{L}\p{M}\p{N}'’]+\.?,$/u;
const INITIALS_WITH_COMMA = /^(?:\p{L}\.){2,},$/u;

function punctuation(core: string, sep: string, edit: number, next: string | undefined) {
  if (edit === 0 || (next === undefined && (edit === 7 || edit === 8))) return { core, sep };
  const end = trimEndChars(core, QUOTE_CLOSERS).length;
  const bare = trimEndChars(core.slice(0, end), ",.?!;:" + DASHES);
  const mark = ["", "", ",", ".", "?", "!", ":"][edit] ?? "";
  const out = `${bare}${mark}${core.slice(end)}`;
  let gap = chars(sep)
    .filter((ch) => !DASHES.includes(ch) && ch !== "-")
    .join("");
  if (edit === 7) gap = "\n";
  else if (edit === 8) gap = "\n- ";
  else if (gap === "" && sep !== "" && next !== undefined) {
    const right = firstChar(next);
    const left = lastChar(bare);
    if (!(right !== undefined && isCjk(right)) && !(left !== undefined && isCjk(left))) gap = " ";
  }
  return { core: out, sep: gap };
}

const PREPOSITIONS = [
  "about",
  "against",
  "among",
  "at",
  "between",
  "by",
  "despite",
  "during",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "onto",
  "through",
  "to",
  "toward",
  "towards",
  "under",
  "upon",
  "via",
  "with",
  "within",
  "without",
];
const AUXILIARIES = [
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "do",
  "does",
  "did",
  "don't",
  "doesn't",
  "didn't",
  "have",
  "has",
  "had",
  "haven't",
  "hasn't",
  "hadn't",
  "can",
  "can't",
  "cannot",
  "could",
  "couldn't",
  "should",
  "shouldn't",
  "would",
  "wouldn't",
  "will",
  "won't",
  "shall",
  "may",
  "might",
  "must",
];

function danglingNonseamTerminal(
  leftRaw: string,
  atSentenceStart: boolean,
  rightRaw: string,
  clauseHasWh: boolean,
): boolean {
  const left = norm(leftRaw);
  if (left === "the" || left === "an" || leftRaw === "a" || (atSentenceStart && leftRaw === "A"))
    return true;
  if (clauseHasWh) return false;
  return PREPOSITIONS.includes(left) && AUXILIARIES.includes(norm(rightRaw).replaceAll("’", "'"));
}

const CLI_ONLY_COMMANDS = [
  "bunx",
  "chmod",
  "chown",
  "journalctl",
  "kubectl",
  "mkdir",
  "npm",
  "npx",
  "pnpm",
  "podman",
  "pytest",
  "rustc",
  "rustup",
  "sudo",
  "systemctl",
];
const CLI_SUBCOMMANDS = [
  "branch",
  "build",
  "check",
  "checkout",
  "clippy",
  "clone",
  "commit",
  "diff",
  "fetch",
  "fmt",
  "install",
  "log",
  "merge",
  "nextest",
  "pull",
  "push",
  "rebase",
  "run",
  "stash",
  "status",
  "test",
];
const PROSE_SENTENCE_CLOSERS = ',?!;:"”)]';

/** CLI words that stay lowercase at a sentence start ("npm install", "git status"). */
function preservesLowercaseSentenceStart(word: string, next: string | undefined): boolean {
  const rest = trimEndChars(trimStartChars(word, "([{\"'“‘«"), PROSE_SENTENCE_CLOSERS);
  const stem = rest.endsWith(".") ? rest.slice(0, -1) : undefined;
  const core = stem !== undefined && !stem.includes(".") ? stem : rest;
  if (core === "etc" || core === "vs" || CLI_ONLY_COMMANDS.includes(core)) return true;
  if ((core === "git" || core === "cargo") && next !== undefined) {
    const arg = trimEndChars(trimEndChars(next, PROSE_SENTENCE_CLOSERS), ".");
    if (arg.startsWith("-") || CLI_SUBCOMMANDS.includes(arg)) return true;
  }
  return false;
}

const SPAN_KINDS: ReadonlyArray<Kind> = ["number", "email", "url", "code", "unit"];
const WH_WORDS = ["what", "which", "who", "whom", "where", "whatever", "whichever"];
const rawPunct = (core: string, sep: string) =>
  endsWithAny(trimEndChars(core, QUOTE_CLOSERS), ",.?!;:") ||
  containsAny(sep, DASHES) ||
  sep.includes("--");

/** Delta edits over the final survivors, after safety. */
function render(
  atoms: Atoms,
  logits: ReadonlyArray<Logits>,
  actions: ReadonlyArray<Action>,
  spans: ReadonlyArray<number>,
  pair: Config["punctPair"],
  decode: Decode,
  asr: Asr,
  terms: ProtectedTerms,
): string {
  const items = atoms.items;
  const kept = actions.flatMap((action, i) => (action === "keep" ? [i] : []));
  const punctuated = asr !== "parakeet";
  let out = atoms.leading;
  let prevEndedSentence = true;
  let prevEndedProseSentence = true;
  let clauseHasWh = false;
  let prevSurvivorEnd: number | undefined;
  let m = 0;
  while (m < kept.length) {
    const start = kept[m]!;
    let i = start;
    let core = items[i]!.core;
    let consumed = 1;
    if (decode.useItn && spans[i]! % 2 === 1) {
      let end = i + 1;
      while (end < actions.length && spans[end] === spans[i]! + 1) end += 1;
      const kind = SPAN_KINDS[(spans[i]! - 1) / 2]!;
      const words = items.slice(i, end).map((atom) => atom.core);
      const prevWord = prevSurvivorEnd === undefined ? undefined : items[prevSurvivorEnd]!.core;
      const after = kept[m + (end - i)];
      const nextAfterSpan = after === undefined ? undefined : items[after]!.core;
      const formatted =
        !words.some((word) => terms.contains(word)) &&
        actions.slice(i, end).every((action) => action === "keep") &&
        items.slice(i, end - 1).every((item) => !rawPunct(item.core, item.trailingSep))
          ? formatWithContext(kind, words, prevWord, nextAfterSpan)
          : undefined;
      if (formatted !== undefined) {
        core = formatted;
        consumed = end - i;
        i = end - 1;
      }
    }
    const run = items.slice(start, i + 1);
    if (run.some((atom) => WH_WORDS.includes(norm(atom.core)))) clauseHasWh = true;
    const atom = items[i]!;
    const next = kept[m + consumed];
    const nextCore = next === undefined ? undefined : items[next]!.core;
    const right = next ?? actions.length;
    const seam = right > i + 1;
    const hasRawPunct = rawPunct(atom.core, atom.trailingSep);
    const locked = surfaceLocked(core) || run.some((a) => surfaceLocked(a.core));
    let punct = 0;
    if (!locked && (seam || (punctuated ? hasRawPunct : !hasRawPunct))) {
      const features = new Float32Array(131);
      features.set(logits[i]!.left, 0);
      if (next !== undefined) features.set(logits[next]!.right, 64);
      features[128] = seam ? 1 : 0;
      features[129] =
        atom.core.endsWith(",") ||
        containsAny(atom.trailingSep, DASHES) ||
        atom.trailingSep.includes("--")
          ? 1
          : 0;
      features[130] = items
        .slice(i + 1, right)
        .some((a) => endsWithAny(trimEndChars(a.core, QUOTE_CLOSERS), ".?!"))
        ? 1
        : 0;
      const scores = pair.weight.map((row, edit) => {
        const allowed =
          edit === 0 ||
          (punctuated
            ? (seam || hasRawPunct) && edit >= 1 && edit <= 4
            : seam || (!hasRawPunct && edit >= 2 && edit <= 4));
        if (!allowed || (next === undefined && (edit === 7 || edit === 8)))
          return Number.NEGATIVE_INFINITY;
        let sum = -0;
        for (let k = 0; k < 131; k += 1)
          sum = Math.fround(sum + Math.fround(row[k]! * features[k]!));
        return Math.fround(pair.bias[edit]! + sum);
      });
      punct = winner(
        scores,
        punctuated && !seam ? decode.minNonseamPunctEditProb : decode.minPunctEditProb,
      );
    }
    if (
      !seam &&
      !hasRawPunct &&
      (punct === 3 || punct === 4) &&
      nextCore !== undefined &&
      danglingNonseamTerminal(atom.core, prevEndedSentence, nextCore, clauseHasWh)
    )
      punct = 0;
    let caseEdit = 0;
    if (!caseLocked(core) && !run.some((a) => caseLocked(a.core) || terms.contains(a.core))) {
      caseEdit = winner(logits[start]!.case, decode.minCaseEditProb);
      const preservesLower = preservesLowercaseSentenceStart(core, nextCore);
      if ((!prevEndedSentence || preservesLower) && caseEdit === 1) caseEdit = 0;
      const deletedFrom = prevSurvivorEnd === undefined ? 0 : prevSurvivorEnd + 1;
      if (
        prevEndedProseSentence &&
        deletedFrom < start &&
        caseEdit !== 3 &&
        !preservesLower &&
        items.slice(deletedFrom, start).some((a) => startsUppercaseLetter(a.core))
      )
        caseEdit = 1;
    }
    // Final fillers take the comma before them along and leave their end mark: "test it, uh." is
    // "test it."
    if (
      next === undefined &&
      seam &&
      (punct === 0 || punct === 2) &&
      (INITIALS_WITH_COMMA.test(core) || (!locked && WORD_WITH_COMMA.test(core))) &&
      actions.slice(i + 1).every((action) => action === "filler")
    ) {
      const fillers = items.slice(i + 1).map((filler) => filler.core);
      const mark = fillers.join("").match(/[.?!]/g)?.at(-1) ?? "";
      core = core.slice(0, -1);
      if (mark !== "." || !core.endsWith(".")) core += mark;
      punct = 0;
    }
    const trailing = next === undefined && seam ? items.at(-1)!.trailingSep : atom.trailingSep;
    const edited = punctuation(casing(core, caseEdit), trailing, punct, nextCore);
    const stem = trimEndChars(edited.core, QUOTE_CLOSERS + "»");
    prevEndedProseSentence = edited.sep.includes("\n") || endsWithAny(stem, ".?!。？！");
    prevEndedSentence = prevEndedProseSentence || endsWithAny(stem, ":：");
    if (prevEndedSentence) clauseHasWh = false;
    prevSurvivorEnd = i;
    out += edited.core + edited.sep;
    m += consumed;
  }
  return decode.useItn ? formatClockText(out, terms) : out;
}

/**
 * Schema-3 structural decode for one line: CRF actions with the span posterior gate, BIO
 * spans, permanent safety, then delta rendering. Throws when the logits do not fit the atoms.
 */
export function decodeLine(
  atoms: Atoms,
  logits: ReadonlyArray<Logits>,
  config: Config,
  asr: Asr,
  terms: ProtectedTerms,
): { readonly text: string; readonly states: number[]; readonly restored: number } {
  if (atoms.items.length !== logits.length) throw new Error("cleanup atom count mismatch");
  const settings = config.decode(asr);
  const emissions = logits.map((row) => {
    const action = Array.from(row.action);
    if (!settings.deleteOpeners) action[1] = action[2] = Number.NEGATIVE_INFINITY;
    return action;
  });
  const states = gated(
    actionCrf(config.actionCrf, settings.keepBias),
    emissions,
    settings.minSpanProb,
  );
  const spans = gatedBio(
    spanCrf(),
    logits.map((row) => Array.from(row.span)),
    settings.minSpanProb,
  );
  const actions = states.map(actionOf);
  const restored = enforce(
    atoms.items.map((atom) => atom.core),
    actions,
    states,
    terms,
  );
  actions.forEach((action, i) => {
    if (action === "keep") states[i] = 0;
  });
  const text = render(atoms, logits, actions, spans, config.punctPair, settings, asr, terms);
  return { text, states, restored };
}
