const MAX_VERSION_CODE = 2_100_000_000;
const NIGHTLY_BASE = 500_000_000;
const NIGHTLY_DAY_STRIDE = 100_000;
const NIGHTLY_EPOCH_MS = Date.UTC(2026, 0, 1);
const MS_PER_DAY = 86_400_000;
const MAX_NIGHTLY_DAYS = Math.floor((MAX_VERSION_CODE - NIGHTLY_BASE) / NIGHTLY_DAY_STRIDE) - 1;

function parseStableComponents(majorRaw, minorRaw, patchRaw) {
  const [major, minor, patch] = [Number(majorRaw), Number(minorRaw), Number(patchRaw)];
  if (major > 1998 || minor > 999 || patch > 999) {
    throw new Error("Android version components exceed the versionCode allocation.");
  }
  return [major, minor, patch];
}

function androidVersionCode(version) {
  const stableMatch = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (stableMatch) {
    const [major, minor, patch] = parseStableComponents(
      stableMatch[1],
      stableMatch[2],
      stableMatch[3],
    );
    // Keep historical identities; the corrected sequence must upgrade the misnumbered 0.1.9 APK.
    const historical = version === "0.1.9" || (major === 0 && minor === 0 && patch <= 18);
    const base = historical ? 100_000_000 : 101_000_000;
    return base + major * 1_000_000 + minor * 1_000 + patch;
  }

  const nightlyMatch =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-nightly\.(\d{4})(\d{2})(\d{2})\.([1-9]\d*)$/.exec(
      version,
    );
  if (!nightlyMatch) {
    throw new Error(
      "Android releases require a stable X.Y.Z or nightly X.Y.Z-nightly.YYYYMMDD.N version.",
    );
  }

  parseStableComponents(nightlyMatch[1], nightlyMatch[2], nightlyMatch[3]);
  const year = Number(nightlyMatch[4]);
  const month = Number(nightlyMatch[5]);
  const day = Number(nightlyMatch[6]);
  const build = Number(nightlyMatch[7]);
  const utcMs = Date.UTC(year, month - 1, day);
  const date = new Date(utcMs);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error("Android nightly releases require a valid YYYYMMDD date.");
  }
  const days = (utcMs - NIGHTLY_EPOCH_MS) / MS_PER_DAY;
  if (days < 0 || days > MAX_NIGHTLY_DAYS || build < 1 || build >= NIGHTLY_DAY_STRIDE) {
    throw new Error("Android nightly version exceeds the versionCode allocation.");
  }
  return NIGHTLY_BASE + days * NIGHTLY_DAY_STRIDE + build;
}

module.exports = { androidVersionCode };

if (require.main === module) console.log(androidVersionCode(process.argv[2] ?? ""));
