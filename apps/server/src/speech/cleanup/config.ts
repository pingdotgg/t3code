import * as Schema from "effect/Schema";

import type { Crf } from "./crf.ts";

export type Asr = "qwen3" | "parakeet" | "apple";

export type Decode = {
  readonly keepBias: number;
  readonly minSpanProb: number;
  readonly minPunctEditProb: number;
  readonly minNonseamPunctEditProb: number;
  readonly minCaseEditProb: number;
  readonly deleteOpeners: boolean;
  readonly useItn: boolean;
};

export type Config = {
  readonly maxSeqLen: number;
  readonly expectedFoldedMatmuls: number;
  readonly actionCrf: Crf;
  readonly punctPair: {
    /** `[9][131]`: left[64], right[64], deleted_between, raw_comma_or_dash, deleted_had_terminal. */
    readonly weight: ReadonlyArray<ReadonlyArray<number>>;
    readonly bias: ReadonlyArray<number>;
  };
  readonly prefixTokens: boolean;
  readonly decode: (asr: Asr) => Decode;
};

export const OUTPUTS = [
  "action_logits",
  "left_punct_proj",
  "right_punct_proj",
  "case_logits",
  "span_logits",
] as const;
export const WIDTHS = [15, 64, 64, 4, 11] as const;

const exactly = (length: number) => Schema.isBetweenLength(length, length);
const Weights = (length: number) => Schema.Array(Schema.Finite).check(exactly(length));
const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Labels = (...labels: ReadonlyArray<string>) =>
  Schema.Tuple(labels.map((label) => Schema.Literal(label)));

const DecodeFile = Schema.Struct({
  keep_bias: Schema.optional(Schema.Finite),
  min_span_prob: Schema.optional(Probability),
  min_punct_edit_prob: Schema.optional(Probability),
  min_nonseam_punct_edit_prob: Schema.optional(Probability),
  min_case_edit_prob: Schema.optional(Probability),
  delete_openers: Schema.optional(Schema.Boolean),
  use_itn: Schema.optional(Schema.Boolean),
});

const RuntimeFile = Schema.fromJsonString(
  Schema.Struct({
    schema_version: Schema.Literal(3),
    max_seq_len: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 512 })),
    expected_folded_matmuls: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    action_crf: Schema.Struct({
      start: Weights(15),
      end: Weights(15),
      trans: Schema.Array(Weights(15)).check(exactly(15)),
    }),
    punct_pair: Schema.Struct({
      weight: Schema.Array(Weights(131)).check(exactly(9)),
      bias: Weights(9),
    }),
    decode: Schema.optional(DecodeFile),
    decode_by_asr: Schema.optional(Schema.Record(Schema.String, DecodeFile)),
    schema: Schema.Struct({
      heads: Schema.Struct({
        action: Labels(
          "KEEP",
          "B_OPENER",
          "I_OPENER",
          "S_FILLER",
          "B_FILLER",
          "I_FILLER",
          "E_FILLER",
          "S_RESTART",
          "B_RESTART",
          "I_RESTART",
          "E_RESTART",
          "B_REPARANDUM",
          "I_REPARANDUM",
          "B_CUE",
          "I_CUE",
        ),
        punct_edit: Labels(
          "KEEP_RAW",
          "STRIP_PUNCT",
          "SET_COMMA",
          "SET_PERIOD",
          "SET_QUESTION",
          "SET_EXCLAMATION",
          "SET_COLON",
          "SET_NEWLINE",
          "SET_BULLET",
        ),
        case_edit: Labels("KEEP_RAW", "CAP_FIRST", "LOWER_FIRST", "ALL_CAPS"),
        span: Labels(
          "O",
          "B_NUMBER",
          "I_NUMBER",
          "B_EMAIL",
          "I_EMAIL",
          "B_URL",
          "I_URL",
          "B_CODE",
          "I_CODE",
          "B_UNIT",
          "I_UNIT",
        ),
      }),
    }),
    prefix_tokens: Schema.optional(Schema.Boolean),
  }),
);
const decodeRuntimeFile = Schema.decodeUnknownSync(RuntimeFile);

const f32 = (value: number, what: string) => {
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) throw new Error(`cleanup runtime.json: invalid ${what}`);
  return rounded;
};

const toDecode = (file: typeof DecodeFile.Type = {}): Decode => ({
  keepBias: file.keep_bias ?? 0.2,
  minSpanProb: file.min_span_prob ?? 0.5,
  minPunctEditProb: file.min_punct_edit_prob ?? 0.95,
  // The reference stores this one threshold as f32.
  minNonseamPunctEditProb: Math.fround(file.min_nonseam_punct_edit_prob ?? 0.85),
  minCaseEditProb: file.min_case_edit_prob ?? 0.95,
  deleteOpeners: file.delete_openers ?? false,
  useItn: file.use_itn ?? true,
});

/** Validates a schema-3 `runtime.json`; every weight finite and every dimension exact. */
export function parseConfig(json: string): Config {
  const file = decodeRuntimeFile(json);
  const base = toDecode(file.decode);
  const byAsr = new Map(
    Object.entries(file.decode_by_asr ?? {}).map(([name, entry]) => [name, toDecode(entry)]),
  );
  return {
    maxSeqLen: file.max_seq_len,
    expectedFoldedMatmuls: file.expected_folded_matmuls,
    actionCrf: file.action_crf,
    // The pair readout runs in f32 in the reference.
    punctPair: {
      weight: file.punct_pair.weight.map((row) => row.map((entry) => f32(entry, "weight"))),
      bias: file.punct_pair.bias.map((entry) => f32(entry, "bias")),
    },
    prefixTokens: file.prefix_tokens ?? false,
    decode: (asr) => byAsr.get(asr) ?? base,
  };
}
