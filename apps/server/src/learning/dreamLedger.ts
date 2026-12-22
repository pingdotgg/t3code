import {
  type Learning,
  type LearningEvidence,
  type LearningId,
  LearningKind,
  LearningText,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import type { LearningProposal } from "@t3tools/provider-core/server/textGeneration";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { containsSecret, knownValuePatterns } from "@t3tools/shared/secretText";
import { type DreamSource, jsonLine } from "./dreamTranscript.ts";
import type { LearningOperation } from "./LearningStore.ts";

const MAX_QUOTE_CHARS = 500;

const decodeText = Schema.decodeUnknownOption(LearningText);
const isKind = Schema.is(LearningKind);

type Evidence = LearningOperation["evidence"];

/** A source the model quoted correctly. A higher `order` ran later. */
interface QuotedSource extends DreamSource {
  readonly order: number;
}

interface KnownLearning {
  readonly text: LearningText;
  readonly kind: LearningKind;
  readonly status: Learning["status"];
  readonly projectId: ProjectId | null;
  /** Null for one this run is about to create. */
  readonly learningId: LearningId | null;
  /** Threads whose agent was given it. */
  readonly deliveredTo: Set<ThreadId>;
  /** Where this run's operation on it is, so it gets at most one however often it comes up. */
  readonly operation: number | null;
}

const normalize = (text: string) => text.replaceAll(/\s+/gu, " ").trim();

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
/** Leaves out scripts that put no spaces between words, where a quote may start anywhere. */
const LETTER =
  /[[\p{L}\p{M}\p{N}_]--[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]]/v;
const cutsWord = (text: string, at: number) =>
  LETTER.test(text[at - 1] ?? "") && LETTER.test(text[at] ?? "");

/** Whole words, and at least two unless that is all there is: any message has an "e" in it. */
const holdsQuote = (text: string, quote: string) => {
  if (text === quote) return quote !== "";
  const wordCount = Array.from(segmenter.segment(quote)).filter((part) => part.isWordLike).length;
  if (wordCount < 2) return false;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    if (!cutsWord(text, at) && !cutsWord(text, at + quote.length)) return true;
  }
  return false;
};

/** An approach failed, and later in the same thread something worked. */
const recovered = (sources: ReadonlyArray<QuotedSource>) =>
  sources.some(
    (failed) =>
      failed.outcome === "failed" &&
      sources.some(
        (later) =>
          later.outcome === "succeeded" &&
          later.threadId === failed.threadId &&
          later.order > failed.order,
      ),
  );

const supports = (kind: LearningKind, sources: ReadonlyArray<QuotedSource>) => {
  const userSaidSo = sources.some((source) => source.kind === "user_message");
  switch (kind) {
    case "correction":
    case "preference":
      return userSaidSo;
    case "pitfall":
      return userSaidSo || recovered(sources);
    case "project_fact":
      return true;
  }
};

const mergeEvidence = (before: Evidence, added: Evidence): Evidence => {
  const seen = new Set(before.map(({ sourceId, quote }) => `${sourceId}\n${quote}`));
  return [...before, ...added.filter(({ sourceId, quote }) => !seen.has(`${sourceId}\n${quote}`))];
};

/**
 * One run's sources, the learnings the model is shown, and the changes it earned. The model
 * names them by short ids made here, so an id it invents resolves to nothing.
 */
export const makeDreamLedger = (knownSecrets: ReadonlyArray<string>) => {
  const secretPatterns = knownValuePatterns(knownSecrets);
  const sources = new Map<string, QuotedSource>();
  const learnings = new Map<string, KnownLearning>();
  const idOfLearning = new Map<LearningId, string>();
  const projects = new Map<ProjectId, string>();
  const operations: Array<LearningOperation> = [];
  let rejectedCount = 0;

  const projectId = (id: ProjectId) => {
    const known = projects.get(id) ?? `p${projects.size + 1}`;
    projects.set(id, known);
    return known;
  };

  const quotedSources = (proposal: LearningProposal) => {
    const quoted: Array<QuotedSource> = [];
    const evidence: Array<LearningEvidence> = [];
    for (const item of proposal.evidence) {
      const source = sources.get(item.sourceId);
      const quote = normalize(item.quote);
      if (
        source === undefined ||
        quote.length > MAX_QUOTE_CHARS ||
        !holdsQuote(normalize(source.text), quote)
      ) {
        return null;
      }
      quoted.push(source);
      evidence.push({
        threadId: source.threadId,
        sourceKind: source.kind,
        sourceId: source.sourceId,
        quote,
        observedAt: source.observedAt,
      });
    }
    const [first, ...rest] = evidence;
    return first === undefined ? null : { quoted, evidence: [first, ...rest] as const };
  };

  const holdsSecret = (proposal: LearningProposal) => {
    const text = [
      proposal.situation,
      proposal.guidance,
      proposal.reason,
      ...proposal.evidence.map(({ quote }) => quote),
    ].join("\n");
    return containsSecret(text) || secretPatterns.some((pattern) => text.search(pattern) !== -1);
  };

  /** Records the change a proposal earned, or returns false to reject it. */
  const accept = (proposal: LearningProposal): boolean => {
    const cited = quotedSources(proposal);
    if (cited === null || holdsSecret(proposal)) return false;
    const { quoted, evidence } = cited;
    const known = learnings.get(proposal.learningId);
    if (proposal.action !== "create") {
      // Changing a learning takes evidence at least as good as making one of its kind.
      if (known === undefined || !supports(known.kind, quoted)) return false;
      // A replacement would be active, which would undo the user turning this one off.
      if (
        proposal.action === "supersede" &&
        (known.status === "disabled" || known.status === "superseded")
      ) {
        return false;
      }
      if (
        known.kind === "project_fact" &&
        quoted.some((source) => source.projectId !== known.projectId)
      ) {
        return false;
      }
    }
    const current = known?.operation == null ? undefined : operations[known.operation];
    const amend = (target: KnownLearning, operation: LearningOperation) => {
      const at = target.operation ?? operations.length;
      operations[at] = operation;
      learnings.set(proposal.learningId, { ...target, operation: at });
    };

    const text = decodeText(proposal);
    // The model may call it a recurrence, but only the server knows what the thread was given.
    const wasDelivered =
      known?.learningId != null &&
      known.status === "active" &&
      quoted.some(
        (source) => source.kind === "user_message" && known.deliveredTo.has(source.threadId),
      );
    switch (proposal.action) {
      case "recur":
      case "reinforce": {
        if (known === undefined) return false;
        const all = current === undefined ? evidence : mergeEvidence(current.evidence, evidence);
        if (proposal.action === "recur" && wasDelivered && known.learningId !== null) {
          if (Option.isNone(text)) return false;
          amend(
            { ...known, text: text.value },
            { type: "recur", learningId: known.learningId, text: text.value, evidence: all },
          );
        } else if (current !== undefined) {
          amend(known, { ...current, evidence: all });
        } else if (known.learningId !== null) {
          amend(known, { type: "reinforce", learningId: known.learningId, evidence: all });
        }
        return true;
      }
      case "create":
      case "supersede": {
        const { kind } = proposal;
        if (Option.isNone(text) || !isKind(kind) || !supports(kind, quoted)) return false;
        const origins = new Set(quoted.map((source) => source.projectId));
        const [origin = null] = origins.size === 1 ? origins : [];
        if (kind === "project_fact") {
          if (origin === null) return false;
          // What holds in one project does not contradict what holds everywhere.
          if (known !== undefined && known.projectId !== origin) return false;
        }
        const replaces = proposal.action === "supersede" ? known : undefined;
        const created = {
          text: text.value,
          kind,
          status: "active" as const,
          projectId: origin,
          learningId: null,
          deliveredTo: new Set<ThreadId>(),
        };
        const id = replaces === undefined ? `N${learnings.size + 1}` : proposal.learningId;
        // One this run made itself is simply made differently. A stored one stays in history.
        const own = replaces?.learningId === null ? current : undefined;
        const at = own === undefined ? operations.length : (replaces?.operation ?? 0);
        operations[at] = {
          type: "create",
          kind,
          text: text.value,
          projectId: origin,
          evidence,
          supersedes: own?.type === "create" ? own.supersedes : (replaces?.learningId ?? null),
        };
        learnings.set(id, { ...created, operation: at });
        return true;
      }
      default:
        return false;
    }
  };

  return {
    projectId,
    addSource: (source: DreamSource) => {
      const order = sources.size + 1;
      sources.set(`s${order}`, { ...source, order });
      return `s${order}`;
    },
    /** The id the model sees for a stored learning. */
    addLearning: (learning: Learning) => {
      const id = idOfLearning.get(learning.id) ?? `L${learnings.size + 1}`;
      if (!idOfLearning.has(learning.id)) {
        const { situation, guidance, reason, kind, status } = learning;
        idOfLearning.set(learning.id, id);
        learnings.set(id, {
          text: { situation, guidance, reason },
          kind,
          status,
          projectId: learning.projectId,
          learningId: learning.id,
          deliveredTo: new Set(),
          operation: null,
        });
      }
      return id;
    },
    markDelivered: (id: string, threadId: ThreadId) => learnings.get(id)?.deliveredTo.add(threadId),
    /** Learnings made or changed so far, for the next batch to build on instead of repeating. */
    changedIds: () =>
      [...learnings].flatMap(([id, { operation }]) => (operation === null ? [] : [id])),
    describeLearning: (id: string) => {
      const known = learnings.get(id);
      if (known === undefined) return "";
      return jsonLine({
        learningId: id,
        kind: known.kind,
        ...(known.status === "active" ? {} : { status: known.status }),
        ...(known.projectId === null ? {} : { project: projectId(known.projectId) }),
        ...known.text,
      });
    },
    review: (proposals: ReadonlyArray<LearningProposal>) => {
      for (const proposal of proposals) if (!accept(proposal)) rejectedCount += 1;
    },
    result: () => ({ operations, rejectedCount }),
  };
};
