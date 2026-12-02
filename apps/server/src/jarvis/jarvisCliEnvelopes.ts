import { JarvisCard } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const JarvisInfoHeader = Schema.Struct({
  v: Schema.Int,
  type: Schema.Literal("jarvis.info"),
  contract: Schema.Int,
});

export const JarvisInfo = Schema.Struct({
  ...JarvisInfoHeader.fields,
  v: Schema.Literal(1),
  contract: Schema.Literal(1),
  copy: Schema.String,
  paths: Schema.Struct({
    db: Schema.String,
    dataDir: Schema.String,
    runtimeDir: Schema.String,
    socket: Schema.String,
    feedDir: Schema.String,
  }),
  mcp: Schema.Struct({
    name: Schema.Literal("jarvis"),
    command: Schema.String,
    args: Schema.Array(Schema.String),
    threadArgs: Schema.Tuple([
      Schema.Literal("--rucode-thread"),
      Schema.Literal("<threadId>"),
      Schema.Literal("--rucode-environment"),
      Schema.Literal("<environmentId>"),
    ]),
  }),
  morningPrompt: Schema.String,
  watcher: Schema.Struct({ reachable: Schema.Boolean, protocol: Schema.NullOr(Schema.Int) }),
  store: Schema.Struct({ exists: Schema.Boolean }),
});
export type JarvisInfo = typeof JarvisInfo.Type;

export const JarvisCardsEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("jarvis.cards"),
  thread: Schema.String,
  cards: Schema.Array(JarvisCard),
});

const JarvisCardEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("jarvis.card"),
  card: JarvisCard,
});

export const JarvisDecideEnvelope = Schema.Struct({
  ...JarvisCardEnvelope.fields,
  type: Schema.Literal("jarvis.decide"),
  result: Schema.Literals(["succeeded", "cancelled"]),
});

const UnchangedCard = Schema.Unknown.pipe(Schema.refine(Schema.is(JarvisCard)));

export const JarvisErrorEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("jarvis.error"),
  code: Schema.Literals([
    "usage",
    "jarvis-down",
    "jarvis-mismatch",
    "unknown-card",
    "hash-mismatch",
    "already-decided",
    "expired",
    "choice-required",
    "execution-failed",
    "outcome-unknown",
    "refused",
    "timeout",
    "internal",
  ]),
  detail: Schema.String,
  card: Schema.NullOr(UnchangedCard),
});
