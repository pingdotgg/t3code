export const DATA_STORAGE_UNITS = ["bit", "B", "KB", "MB", "GB", "TB", "PB", "EB"] as const;

export type DataStorageUnit = (typeof DATA_STORAGE_UNITS)[number];
export type DataStorageBase = "binary" | "decimal";
export type DataStorageErrorReason = "negative" | "invalid" | "overflow" | "underflow";

export type DataStorageResult =
  | { readonly status: "empty" }
  | { readonly status: "error"; readonly reason: DataStorageErrorReason }
  | { readonly status: "ok"; readonly values: Record<DataStorageUnit, string> };

const MAX_INPUT_LENGTH = 64;
const MAX_MAGNITUDE = 30;
const MIN_MAGNITUDE = -40;
const MAX_SCALE_EXPONENT = 64;
const FIXED_DECIMALS = 12;
const SMALL_FIXED_DECIMALS = 15;
const SCIENTIFIC_SIGNIFICANT_DIGITS = 12;

function buildBitsPerUnit(step: bigint): Record<DataStorageUnit, bigint> {
  return {
    bit: 1n,
    B: 8n,
    KB: 8n * step,
    MB: 8n * step ** 2n,
    GB: 8n * step ** 3n,
    TB: 8n * step ** 4n,
    PB: 8n * step ** 5n,
    EB: 8n * step ** 6n,
  };
}

const BITS_PER_UNIT: Record<DataStorageBase, Record<DataStorageUnit, bigint>> = {
  binary: buildBitsPerUnit(1024n),
  decimal: buildBitsPerUnit(1000n),
};

type ParsedDecimal =
  | { readonly kind: "empty" }
  | { readonly kind: "error"; readonly reason: DataStorageErrorReason }
  | { readonly kind: "ok"; readonly num: bigint; readonly den: bigint };

function parseNonNegativeDecimal(raw: string): ParsedDecimal {
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "empty" };
  if (trimmed.length > MAX_INPUT_LENGTH) return { kind: "error", reason: "overflow" };
  if (trimmed.startsWith("-")) return { kind: "error", reason: "negative" };

  const match = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return { kind: "error", reason: "invalid" };

  const intPart = match[1] ?? "";
  const fracPart = match[2] ?? match[3] ?? "";
  const exp = match[4] ? Number(match[4]) : 0;
  const digitsStr = (intPart + fracPart).replace(/^0+/, "");
  if (digitsStr === "") return { kind: "ok", num: 0n, den: 1n };

  const scale10 = exp - fracPart.length;
  const magnitude = digitsStr.length - 1 + scale10;
  if (!Number.isSafeInteger(exp) || magnitude > MAX_MAGNITUDE || scale10 > MAX_SCALE_EXPONENT) {
    return { kind: "error", reason: "overflow" };
  }
  if (magnitude < MIN_MAGNITUDE || scale10 < -MAX_SCALE_EXPONENT) {
    return { kind: "error", reason: "underflow" };
  }

  const digits = BigInt(digitsStr);
  return scale10 >= 0
    ? { kind: "ok", num: digits * 10n ** BigInt(scale10), den: 1n }
    : { kind: "ok", num: digits, den: 10n ** BigInt(-scale10) };
}

function formatFixedFraction(
  whole: bigint,
  remainder: bigint,
  den: bigint,
  digits: number,
): string {
  const scale = 10n ** BigInt(digits);
  const rounded = (remainder * scale * 2n + den) / (den * 2n);
  if (rounded === scale) return (whole + 1n).toString();
  const frac = rounded.toString().padStart(digits, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

function formatScientific(num: bigint, den: bigint): string {
  let exp = -1;
  let scaled = num * 10n;
  while (scaled < den) {
    scaled *= 10n;
    exp -= 1;
  }
  const factor = 10n ** BigInt(SCIENTIFIC_SIGNIFICANT_DIGITS - 1);
  let digits = (scaled * factor * 2n + den) / (den * 2n);
  if (digits === factor * 10n) {
    digits /= 10n;
    exp += 1;
  }
  const text = digits.toString();
  const rest = text.slice(1).replace(/0+$/, "");
  return `${rest ? `${text[0]}.${rest}` : text[0]}e${exp}`;
}

function formatRational(num: bigint, den: bigint): string {
  if (num === 0n) return "0";
  const whole = num / den;
  const remainder = num % den;
  if (remainder === 0n) return whole.toString();
  if (whole > 0n) return formatFixedFraction(whole, remainder, den, FIXED_DECIMALS);
  if (num * 1_000_000n >= den) return formatFixedFraction(0n, num, den, SMALL_FIXED_DECIMALS);
  return formatScientific(num, den);
}

export function convertDataStorage(
  raw: string,
  from: DataStorageUnit,
  base: DataStorageBase,
): DataStorageResult {
  const parsed = parseNonNegativeDecimal(raw);
  if (parsed.kind === "empty") return { status: "empty" };
  if (parsed.kind === "error") return { status: "error", reason: parsed.reason };

  const table = BITS_PER_UNIT[base];
  const bitsNum = parsed.num * table[from];
  const bitsDen = parsed.den;
  const values = Object.fromEntries(
    DATA_STORAGE_UNITS.map((unit) => [unit, formatRational(bitsNum, bitsDen * table[unit])]),
  ) as Record<DataStorageUnit, string>;
  return { status: "ok", values };
}
