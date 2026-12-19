import {
  SpeechSynthesisError,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisRequest,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import { splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import type { SpeechSynthesisPart } from "./CloudSpeech.ts";
import { MAX_SYNTHESIS_BYTES } from "./synthesisAudio.ts";
import { mp3Duration } from "./synthesisTimings.ts";

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const CHROMIUM_FULL_VERSION = "143.0.3650.75";
const CHROMIUM_MAJOR = CHROMIUM_FULL_VERSION.split(".")[0]!;
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const EDGE_BASE_URL = "speech.platform.bing.com/consumer/speech/synthesize/readaloud";
const EDGE_VOICE_LIST_URL = `https://${EDGE_BASE_URL}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`;
const EDGE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
const EDGE_MODEL_ID = "edge-neural";
const EDGE_TEXT_LIMIT = 1200;
const EDGE_STALL_TIMEOUT = "30 seconds";
const TICKS_PER_SECOND = 10_000_000;
const WIN_EPOCH = 11644473600;

const EDGE_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`;

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
] as const;
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
] as const;
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;
const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
] as const;
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
] as const;
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

const EdgeVoiceEntry = Schema.Struct({
  ShortName: Schema.String,
  FriendlyName: Schema.optionalKey(Schema.String),
  Gender: Schema.optionalKey(Schema.String),
  Locale: Schema.String,
});
type EdgeVoiceEntry = typeof EdgeVoiceEntry.Type;

const decodeEdgeVoices = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(EdgeVoiceEntry)),
);

const EdgeMetadataMessage = Schema.Struct({
  Metadata: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        Type: Schema.String,
        Data: Schema.optionalKey(
          Schema.Struct({
            Offset: Schema.optionalKey(Schema.Finite),
            Duration: Schema.optionalKey(Schema.Finite),
            text: Schema.optionalKey(
              Schema.Struct({
                Text: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        ),
      }),
    ),
  ),
});
const decodeEdgeMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(EdgeMetadataMessage));

const FALLBACK_VOICES: ReadonlyArray<EdgeVoiceEntry> = [
  {
    ShortName: "uz-UZ-MadinaNeural",
    FriendlyName: "Microsoft Madina Online (Natural) - Uzbek (Uzbekistan)",
    Gender: "Female",
    Locale: "uz-UZ",
  },
  {
    ShortName: "uz-UZ-SardorNeural",
    FriendlyName: "Microsoft Sardor Online (Natural) - Uzbek (Uzbekistan)",
    Gender: "Male",
    Locale: "uz-UZ",
  },
  {
    ShortName: "en-US-EmmaMultilingualNeural",
    FriendlyName: "Microsoft EmmaMultilingual Online (Natural) - English (United States)",
    Gender: "Female",
    Locale: "en-US",
  },
  {
    ShortName: "en-US-AndrewMultilingualNeural",
    FriendlyName: "Microsoft AndrewMultilingual Online (Natural) - English (United States)",
    Gender: "Male",
    Locale: "en-US",
  },
  {
    ShortName: "ru-RU-SvetlanaNeural",
    FriendlyName: "Microsoft Svetlana Online (Natural) - Russian (Russia)",
    Gender: "Female",
    Locale: "ru-RU",
  },
  {
    ShortName: "ru-RU-DmitryNeural",
    FriendlyName: "Microsoft Dmitry Online (Natural) - Russian (Russia)",
    Gender: "Male",
    Locale: "ru-RU",
  },
];

const PREFERRED_VOICE_ORDER = [
  "uz-UZ-MadinaNeural",
  "uz-UZ-SardorNeural",
  "en-US-EmmaMultilingualNeural",
  "en-US-AndrewMultilingualNeural",
  "ru-RU-SvetlanaNeural",
  "ru-RU-DmitryNeural",
] as const;

const UZBEK_LATIN_MARKERS =
  /\b(uchun|bilan|kerak|qilish|mumkin|bo['‘’ʻ]?ladi|emas|yoki|lekin|shuning|masalan|javob|o['‘’ʻ]qib|beradi|qilsa|boshqa|hozir|keyin|ham|bu|men|siz|biz|ular)\b/iu;
const UZBEK_CYRILLIC = /[ўқғҳЎҚҒҲ]/u;
const CYRILLIC_CHAR = /[\u0400-\u04FF]/gu;
const LATIN_CHAR = /[A-Za-z]/gu;

const rotr = (value: number, bits: number) => ((value >>> bits) | (value << (32 - bits))) >>> 0;
const rol16 = (value: number) => ((value << 16) | (value >>> 16)) >>> 0;
const sigma0 = (value: number) => (rotr(value, 7) ^ rotr(value, 18) ^ (value >>> 3)) >>> 0;
const sigma1 = (value: number) => (rotr(value, 17) ^ rotr(value, 19) ^ (value >>> 10)) >>> 0;
const bigSigma0 = (value: number) => (rotr(value, 2) ^ rotr(value, 13) ^ rotr(value, 22)) >>> 0;
const bigSigma1 = (value: number) => (rotr(value, 6) ^ rotr(value, 11) ^ rotr(value, 25)) >>> 0;
const imul = (left: number, right: number) => Math.imul(left, right) >>> 0;

function expandSchedule(words: number[], firstWord = 16) {
  for (let index = firstWord; index < 64; index++) {
    words[index] =
      (sigma1(words[index - 2]!) +
        words[index - 7]! +
        sigma0(words[index - 15]!) +
        words[index - 16]!) >>>
      0;
  }
}

function sha256Rounds(state: ReadonlyArray<number>, words: ReadonlyArray<number>, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let index = firstRound; index < 64; index++) {
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t1 = (h + bigSigma1(e) + ch + constants[index]! + words[index]!) >>> 0;
    const t2 = (bigSigma0(a) + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h] as const;
}

function sha256Init(head7: Uint8Array) {
  const words = new Array<number>(64).fill(0);
  words[14] = ((head7[0]! << 16) | (head7[1]! << 8) | head7[2]!) >>> 0;
  words[15] = ((head7[3]! << 24) | (head7[4]! << 16) | (head7[5]! << 8) | head7[6]!) >>> 0;
  for (let index = 16; index < 30; index++) {
    let value = SHA256_SCHEDULE[index - 16]!;
    if (index - 2 >= 14) {
      const s1 = sigma1(words[index - 2]!);
      value = (value + (index === 16 ? (s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0 : s1)) >>> 0;
    }
    if (index - 7 >= 14) value = (value + words[index - 7]!) >>> 0;
    if (index - 15 >= 14) {
      const s0 = sigma0(words[index - 15]!);
      value = (value + (index === 29 ? (s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0 : s0)) >>> 0;
    }
    words[index] = value >>> 0;
  }
  words[30] =
    (sigma1(words[28]!) +
      words[23]! +
      sigma0(words[15]!) +
      words[14]! +
      SHA256_ADJUSTMENT -
      SHA256_ROUND_CONSTANTS[14]!) >>>
    0;
  expandSchedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((value, index) => (value + working[index]!) >>> 0);
}

function sha256Digest(data: Uint8Array) {
  const length = 57 + data.length;
  const tail = data.subarray(7);
  const zeroPad = (((55 - length) % 64) + 64) % 64;
  const padded = new Uint8Array(tail.length + 1 + zeroPad + 8);
  padded.set(tail, 0);
  padded[tail.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(length) * 8n, false);
  let state: ReadonlyArray<number> = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array<number>(64).fill(0);
    for (let index = 0; index < 16; index++)
      words[index] = view.getUint32(offset + index * 4, false);
    expandSchedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((value, index) => (value + working[index]!) >>> 0);
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let index = 0; index < 8; index++) outView.setUint32(index * 4, state[index]!, false);
  return out;
}

function wordsLe4Even(data: Uint8Array) {
  const pad = ((-data.length % 4) + 4) % 4;
  const padded = new Uint8Array(data.length + pad);
  padded.set(data);
  const view = new DataView(padded.buffer);
  const words: number[] = [];
  for (let offset = 0; offset < padded.length; offset += 4)
    words.push(view.getUint32(offset, true));
  if (words.length % 2 !== 0) words.push(0);
  return words;
}

function cs64Digest(data: Uint8Array, digest: Uint8Array) {
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const keyA = (view.getUint32(0, true) | 1) >>> 0;
  const keyB = (view.getUint32(4, true) | 1) >>> 0;
  const factors = [imul(keyA, CS64_FACTOR), imul(keyB, CS64_FACTOR)] as const;
  const terms = CS64_COEFFICIENTS.map(([coefficient], index) =>
    imul(coefficient, factors[index % 2]!),
  );
  const offsets = CS64_COEFFICIENTS.map(([, offset]) => offset >>> 0);
  const prefixed = new Uint8Array(data.length + 1);
  prefixed.set(data, 1);
  const leWords = wordsLe4Even(prefixed);
  for (let index = 0; index < leWords.length; index++) {
    const word = leWords[index]!;
    let term = imul(word, index % 2 === 0 ? keyA : keyB);
    let offset = imul(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (index === 0) {
      term = (term + imul(CS64_ADJUSTMENT0, factors[0])) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }
  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index]!;
    const y = terms[index + 1]!;
    let t = rol16((offsets[index]! + x) >>> 0);
    let q = imul(t, 0x76f50f34);
    swapAcc = (swapAcc + ((imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
    t = rol16((offsets[index + 1]! + y) >>> 0);
    q = imul(t, 0x1881ce3c);
    swapLast = (imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (imul(state, keyA) + x) >>> 0;
    state = imul(rol16(state), 0xcf98b111);
    state = imul(rol16(state), 0x87085b9f);
    state = imul(rol16(state), 0x12ceb96d);
    state = imul(rol16(state), 0x257e1d83);
    acc = (acc + state) >>> 0;
    t = (imul(state, keyB) + y) >>> 0;
    t = imul(rol16(t), 0xa27416f5);
    t = imul(rol16(t), 0xd38396ff);
    state = imul(rol16(imul(rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = (acc + state) >>> 0;
  }
  const out = new Uint8Array(8);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, (swapLast ^ state) >>> 0, true);
  outView.setUint32(4, (swapAcc ^ acc) >>> 0, true);
  return out;
}

/** Edge's Read Aloud WebSocket validates a 5-minute window v2 token combining CS64 and SHA-256. */
export function generateEdgeSecMsGec(unixSeconds: number): string {
  let ticks = unixSeconds + WIN_EPOCH;
  ticks -= ticks % 300;
  ticks *= TICKS_PER_SECOND;
  const data = Buffer.from(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = sha256Digest(data);
  const cs64 = cs64Digest(data, digest);
  return `${Buffer.from(cs64).toString("hex").toUpperCase()}-${Buffer.from(digest).toString("hex").toUpperCase()}`;
}

export function formatEdgeRate(speed: number): string {
  const percent = Math.round((speed - 1) * 100);
  return `${percent >= 0 ? "+" : ""}${percent}%`;
}

export function escapeEdgeSsmlText(text: string): string {
  let clean = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    clean +=
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff)
        ? character
        : " ";
  }
  return clean
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function selectEdgeVoice(text: string, voice: string, language: string): string {
  if (voice.trim()) return voice.trim();
  const normalizedLanguage = language.toLowerCase();
  if (normalizedLanguage.startsWith("uz")) return "uz-UZ-MadinaNeural";
  if (normalizedLanguage.startsWith("ru")) return "ru-RU-SvetlanaNeural";
  if (UZBEK_CYRILLIC.test(text)) return "uz-UZ-MadinaNeural";
  const cyrillicCount = text.match(CYRILLIC_CHAR)?.length ?? 0;
  const latinCount = text.match(LATIN_CHAR)?.length ?? 0;
  if (cyrillicCount > 0 && cyrillicCount >= latinCount) return "ru-RU-SvetlanaNeural";
  if (UZBEK_LATIN_MARKERS.test(text)) return "uz-UZ-MadinaNeural";
  return "en-US-EmmaMultilingualNeural";
}

function voiceLocale(voice: string): string {
  const parts = voice.split("-");
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : "en-US";
}

function formatEdgeVoiceName(entry: EdgeVoiceEntry): string {
  const short = entry.ShortName;
  const friendly = entry.FriendlyName?.replace(/^Microsoft\s+/u, "").replace(
    /\s+Online\s+\(Natural\)/u,
    "",
  );
  const label = friendly || short;
  return entry.Gender ? `${label} (${entry.Gender})` : label;
}

export function buildEdgeCatalog(voices: ReadonlyArray<EdgeVoiceEntry>): SpeechSynthesisCatalog {
  const preferredRank = new Map<string, number>(
    PREFERRED_VOICE_ORDER.map((name, index) => [name, index]),
  );
  const sorted = [...voices].toSorted((left, right) => {
    const leftRank = preferredRank.get(left.ShortName) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = preferredRank.get(right.ShortName) ?? Number.MAX_SAFE_INTEGER;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return left.ShortName.localeCompare(right.ShortName);
  });
  const voiceNames: Record<string, string> = {};
  const languages = new Set<string>();
  for (const voice of sorted) {
    voiceNames[voice.ShortName] = formatEdgeVoiceName(voice);
    const code = voice.Locale.split("-")[0]?.toLowerCase();
    if (code) languages.add(code);
  }
  return {
    defaultModel: EDGE_MODEL_ID,
    apiKeyProvider: null,
    supportsModelSelection: false,
    supportsVoiceSelection: true,
    speedAppliedByProvider: true,
    wordTimings: "provider",
    models: [
      {
        id: EDGE_MODEL_ID,
        name: "Edge Neural",
        voices: sorted.map((voice) => voice.ShortName),
        voiceNames,
        languages: [...languages],
      },
    ],
  };
}

/** Matches Microsoft's sequential WordBoundary texts back to UTF-16 offsets in the request piece. */
export function createEdgeWordMatcher(text: string) {
  let cursor = 0;
  const lowerText = text.toLocaleLowerCase();
  return (
    spoken: string,
    offsetTicks: number,
    durationTicks: number,
  ): SpeechSynthesisWord | null => {
    const needle = spoken.trim();
    if (!needle) return null;
    const lowerNeedle = needle.toLocaleLowerCase();
    let index = text.indexOf(needle, cursor);
    if (index === -1) index = lowerText.indexOf(lowerNeedle, cursor);
    if (index === -1) return null;
    const end = index + needle.length;
    cursor = end;
    const startSeconds = Math.max(0, offsetTicks / TICKS_PER_SECOND);
    const endSeconds = Math.max(startSeconds, (offsetTicks + durationTicks) / TICKS_PER_SECOND);
    return {
      start: index,
      end,
      startSeconds: Math.round(startSeconds * 1000) / 1000,
      endSeconds: Math.round(endSeconds * 1000) / 1000,
    };
  };
}

function buildSsml(text: string, voice: string, speed: number): string {
  const lang = voiceLocale(voice);
  const rate = formatEdgeRate(speed);
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${escapeEdgeSsmlText(lang)}'>` +
    `<voice name='${escapeEdgeSsmlText(voice)}'>` +
    `<prosody pitch='+0Hz' rate='${rate}' volume='+0%'>${escapeEdgeSsmlText(text)}</prosody>` +
    `</voice></speak>`
  );
}

const isSynthesisError = Schema.is(SpeechSynthesisError);
const isSafeVoiceId = Schema.is(
  Schema.String.check(
    Schema.isPattern(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,16}){1,3}-[A-Za-z0-9]{1,64}Neural$/u),
  ),
);

function unavailable(cause?: unknown) {
  return isSynthesisError(cause)
    ? cause
    : new SpeechSynthesisError({ provider: "edge", reason: "unavailable", cause });
}

function randomHex16(bytes: Uint8Array) {
  return Buffer.from(bytes).toString("hex");
}

type NodeWebSocketConstructor = new (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => WebSocket;

export class EdgeSpeechSynthesis extends Context.Service<
  EdgeSpeechSynthesis,
  {
    readonly catalog: Effect.Effect<SpeechSynthesisCatalog>;
    readonly stream: (
      request: SpeechSynthesisRequest,
    ) => Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError>;
  }
>()("t3/speech/EdgeSpeechSynthesis") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const clock = yield* Clock.Clock;
  const random = yield* SecureRandom.SecureRandom;
  let clockSkewSeconds = 0;

  const localNowSeconds = () => clock.currentTimeMillisUnsafe() / 1000;
  const nowSeconds = () => localNowSeconds() + clockSkewSeconds;
  const updateClockSkew = (header: string | undefined) => {
    if (!header) return;
    const parsed = DateTime.make(header);
    if (Option.isSome(parsed))
      clockSkewSeconds = DateTime.toEpochMillis(parsed.value) / 1000 - localNowSeconds();
  };

  const refreshClockSkew = Effect.fnUntraced(function* () {
    const response = yield* http
      .execute(
        HttpClientRequest.head(EDGE_VOICE_LIST_URL).pipe(
          HttpClientRequest.setHeader("User-Agent", EDGE_USER_AGENT),
        ),
      )
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      );
    updateClockSkew(response?.headers["date"]);
  });

  const loadCatalog = Effect.fn("EdgeSpeechSynthesis.loadCatalog")(function* () {
    const gec = generateEdgeSecMsGec(nowSeconds());
    const url = `${EDGE_VOICE_LIST_URL}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const response = yield* http.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("User-Agent", EDGE_USER_AGENT),
        HttpClientRequest.setHeader("Accept", "*/*"),
        HttpClientRequest.setHeader("Accept-Language", "en-US,en;q=0.9"),
      ),
    );
    updateClockSkew(response.headers["date"]);
    if (response.status < 200 || response.status >= 300)
      return { catalog: buildEdgeCatalog(FALLBACK_VOICES), authoritative: false };
    const voices = yield* response.text.pipe(Effect.flatMap(decodeEdgeVoices));
    return {
      catalog: buildEdgeCatalog(voices.length ? voices : FALLBACK_VOICES),
      authoritative: voices.length > 0,
    };
  });

  const cachedCatalog = yield* loadCatalog().pipe(
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed(() => ({
      catalog: buildEdgeCatalog(FALLBACK_VOICES),
      authoritative: false,
    })),
    Effect.cachedWithTTL((exit) =>
      Exit.isSuccess(exit) && exit.value.authoritative ? Duration.hours(1) : Duration.minutes(5),
    ),
  );

  const synthesizePieceOnce = (
    text: string,
    voice: string,
    speed: number,
  ): Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<
          SpeechSynthesisPart,
          SpeechSynthesisError | Cause.Done
        >();
        const connectionId = randomHex16(yield* random.randomBytes(16));
        const requestId = randomHex16(yield* random.randomBytes(16));
        const muid = randomHex16(yield* random.randomBytes(16)).toUpperCase();
        const gec = generateEdgeSecMsGec(nowSeconds());
        const wsUrl =
          `wss://${EDGE_BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
          `&ConnectionId=${connectionId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
        const WS = globalThis.WebSocket as unknown as NodeWebSocketConstructor;
        const socket = new WS(wsUrl, {
          headers: {
            Pragma: "no-cache",
            "Cache-Control": "no-cache",
            Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
            "User-Agent": EDGE_USER_AGENT,
            "Accept-Encoding": "gzip, deflate, br, zstd",
            "Accept-Language": "en-US,en;q=0.9",
            Cookie: `muid=${muid};`,
          },
        });
        const matchWord = createEdgeWordMatcher(text);
        let settled = false;
        let receivedAudio = false;
        let totalBytes = 0;
        let pendingMessages = Promise.resolve();
        const pendingWords: SpeechSynthesisWord[] = [];

        const finish = (error?: SpeechSynthesisError) => {
          if (settled) return;
          settled = true;
          if (error) Queue.failCauseUnsafe(queue, Cause.fail(error));
          else Queue.endUnsafe(queue);
          if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
            socket.close();
          }
        };

        socket.addEventListener("open", () => {
          const timestamp = DateTime.formatIso(
            DateTime.makeUnsafe(Math.round(nowSeconds() * 1000)),
          );
          socket.send(
            `X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
              JSON.stringify({
                context: {
                  synthesis: {
                    audio: {
                      metadataoptions: {
                        sentenceBoundaryEnabled: "false",
                        wordBoundaryEnabled: "true",
                      },
                      outputFormat: EDGE_OUTPUT_FORMAT,
                    },
                  },
                },
              }),
          );
          socket.send(
            `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}\r\nPath:ssml\r\n\r\n` +
              buildSsml(text, voice, speed),
          );
        });

        socket.addEventListener("message", (event) => {
          pendingMessages = pendingMessages
            .then(async () => {
              if (settled) return;
              if (typeof event.data === "string") {
                if (event.data.includes("Path:turn.end")) {
                  finish(receivedAudio ? undefined : unavailable("Edge TTS returned no audio."));
                  return;
                }
                if (event.data.includes("Path:audio.metadata")) {
                  const bodyStart = event.data.indexOf("\r\n\r\n");
                  if (bodyStart === -1) return;
                  try {
                    const parsed = decodeEdgeMetadata(event.data.slice(bodyStart + 4));
                    const words: SpeechSynthesisWord[] = [];
                    for (const item of parsed.Metadata ?? []) {
                      if (item.Type !== "WordBoundary") continue;
                      const spoken = item.Data?.text?.Text;
                      const offset = item.Data?.Offset;
                      const duration = item.Data?.Duration;
                      if (spoken === undefined || offset === undefined || duration === undefined)
                        continue;
                      const matched = matchWord(spoken, offset, duration);
                      if (matched) words.push(matched);
                    }
                    if (words.length) {
                      if (receivedAudio) Queue.offerUnsafe(queue, { words });
                      else pendingWords.push(...words);
                    }
                  } catch {
                    // Ignore malformed optional metadata frames; audio continues uninterrupted.
                  }
                }
                return;
              }
              const bytes = await Promise.resolve(
                event.data instanceof ArrayBuffer
                  ? new Uint8Array(event.data)
                  : event.data instanceof Blob
                    ? event.data.arrayBuffer().then((buffer) => new Uint8Array(buffer))
                    : ArrayBuffer.isView(event.data)
                      ? new Uint8Array(
                          event.data.buffer,
                          event.data.byteOffset,
                          event.data.byteLength,
                        )
                      : new Uint8Array(0),
              );
              if (settled || bytes.byteLength < 2) return;
              const headerLength = (bytes[0]! << 8) | bytes[1]!;
              const audioStart = 2 + headerLength;
              if (audioStart >= bytes.byteLength) return;
              const header = new TextDecoder().decode(bytes.subarray(2, audioStart));
              if (!header.includes("Path:audio")) return;
              const audio = bytes.subarray(audioStart);
              if (audio.byteLength === 0) return;
              totalBytes += audio.byteLength;
              if (totalBytes > MAX_SYNTHESIS_BYTES) {
                finish(unavailable("Edge TTS audio exceeded size limit."));
                return;
              }
              receivedAudio = true;
              Queue.offerUnsafe(queue, audio);
              if (pendingWords.length) Queue.offerUnsafe(queue, { words: pendingWords.splice(0) });
            })
            .catch((cause) => finish(unavailable(cause)));
        });

        socket.addEventListener("error", (event) => {
          pendingMessages = pendingMessages.then(() => finish(unavailable(event)));
        });
        socket.addEventListener("close", () => {
          void pendingMessages.then(() => finish(unavailable("Edge TTS WebSocket closed early.")));
        });

        return Stream.fromQueue(queue).pipe(
          Stream.timeoutOrElse({
            duration: EDGE_STALL_TIMEOUT,
            orElse: () => Stream.fail(unavailable("Edge TTS timed out.")),
          }),
          Stream.ensuring(
            Effect.sync(() => {
              settled = true;
              if (
                socket.readyState === WebSocket.OPEN ||
                socket.readyState === WebSocket.CONNECTING
              ) {
                socket.close();
              }
            }),
          ),
        );
      }),
    );

  const synthesizePiece = (
    text: string,
    voice: string,
    speed: number,
  ): Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError> => {
    let emitted = false;
    return synthesizePieceOnce(text, voice, speed).pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          emitted = true;
        }),
      ),
      Stream.catch((error) =>
        emitted
          ? Stream.fail(error)
          : Stream.unwrap(
              refreshClockSkew().pipe(Effect.as(synthesizePieceOnce(text, voice, speed))),
            ),
      ),
    );
  };

  const stream = (request: SpeechSynthesisRequest) =>
    Stream.suspend(() => {
      const voice = selectEdgeVoice(request.text, request.voice, request.language);
      const validateVoice = request.voice.trim()
        ? cachedCatalog.pipe(
            Effect.flatMap(({ catalog, authoritative }) =>
              (
                authoritative
                  ? catalog.models.some((model) => model.voices.includes(voice))
                  : isSafeVoiceId(voice)
              )
                ? Effect.void
                : Effect.fail(unavailable("Unknown Edge TTS voice.")),
            ),
          )
        : Effect.void;
      let elapsed = 0;
      let totalBytes = 0;
      return Stream.unwrap(
        Effect.as(
          validateVoice,
          Stream.fromIterable(splitReadAloudSpans(request.text, EDGE_TEXT_LIMIT)),
        ),
      ).pipe(
        Stream.flatMap((span) =>
          Stream.suspend(() => {
            const offset = elapsed;
            const duration = mp3Duration();
            return synthesizePiece(span.text, voice, request.speed).pipe(
              Stream.map((part): SpeechSynthesisPart => {
                if (part instanceof Uint8Array) {
                  duration.push(part);
                  return part;
                }
                if ("pcm" in part) {
                  return {
                    ...part,
                    startSeconds: part.startSeconds + offset,
                    span: {
                      start: part.span.start + span.start,
                      end: part.span.end + span.start,
                    },
                  };
                }
                return {
                  words: part.words.map((word) => ({
                    start: word.start + span.start,
                    end: word.end + span.start,
                    startSeconds: word.startSeconds + offset,
                    endSeconds: word.endSeconds + offset,
                  })),
                };
              }),
              Stream.ensuring(
                Effect.sync(() => {
                  elapsed += duration.seconds;
                }),
              ),
            );
          }),
        ),
        Stream.mapEffect((part) =>
          part instanceof Uint8Array && (totalBytes += part.byteLength) > MAX_SYNTHESIS_BYTES
            ? Effect.fail(unavailable("Edge TTS audio exceeded size limit."))
            : Effect.succeed(part),
        ),
      );
    });

  return EdgeSpeechSynthesis.of({
    catalog: Effect.map(cachedCatalog, ({ catalog }) => catalog),
    stream,
  });
});

export const layer = Layer.effect(EdgeSpeechSynthesis, make);
