import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { NonNegativeInt } from "./baseSchemas.ts";

export const TokenmaxxingLogin = Schema.String.check(
  Schema.isPattern(/^(?!tmx_[A-Za-z0-9_-]{43}$)[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/),
);
const DateKey = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((value) => {
    const date = DateTime.make(value);
    return Option.isSome(date) && DateTime.formatIsoDateUtc(date.value) === value;
  }),
);

// Public model labels must never carry filesystem paths, URLs or markup.
const Model = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.+()[\] -]{1,255}$/),
  Schema.isPattern(/[A-Za-z]/),
  Schema.isTrimmed(),
);

// Match the structured sync endpoint's per-row plausibility limits before upload.
export const TokenmaxxingDay = Schema.Struct({
  date: DateKey,
  source: Schema.Literals(["claude", "codex", "opencode", "grok", "antigravity", "pi", "copilot"]),
  model: Model,
  inputTokens: NonNegativeInt.check(Schema.isLessThanOrEqualTo(25_000_000_000)),
  outputTokens: NonNegativeInt.check(Schema.isLessThanOrEqualTo(10_000_000_000)),
  cacheReadTokens: NonNegativeInt.check(Schema.isLessThanOrEqualTo(500_000_000_000)),
  cacheCreationTokens: NonNegativeInt.check(Schema.isLessThanOrEqualTo(10_000_000_000)),
  totalTokens: NonNegativeInt.check(Schema.isBetween({ minimum: 1, maximum: 500_000_000_000 })),
  costUsd: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 250_000 })),
}).check(
  Schema.makeFilter(
    (row) =>
      row.totalTokens ===
        row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreationTokens &&
      row.costUsd <= row.totalTokens * 0.002 + 250,
  ),
);
export type TokenmaxxingDay = typeof TokenmaxxingDay.Type;

const Days = Schema.Array(TokenmaxxingDay).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1_000),
  Schema.makeFilter((days) => {
    const seen = new Set<string>();
    for (const { date, source, model } of days) {
      // Tokenmaxxing merges these spellings into one row.
      const canonical = /^claude-/i.test(model) ? model.replaceAll(".", "-") : model;
      const key = `${date}:${source}:${canonical}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  }),
);

export const TokenmaxxingInput = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["status", "link"]) }),
  Schema.Struct({ action: Schema.Literal("unlink"), expectedLogin: TokenmaxxingLogin }),
  Schema.Struct({ action: Schema.Literal("sync"), expectedLogin: TokenmaxxingLogin, days: Days }),
]);
export type TokenmaxxingInput = typeof TokenmaxxingInput.Type;

export const TokenmaxxingResult = Schema.Struct({
  login: Schema.NullOr(TokenmaxxingLogin),
  status: Schema.Literals([
    "unlinked",
    "linked",
    "missing",
    "signedOut",
    "changed",
    "failed",
    "synced",
    "partial",
  ]),
  rows: Schema.optionalKey(NonNegativeInt),
});
export type TokenmaxxingResult = typeof TokenmaxxingResult.Type;
