import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vitest";

/** Workers AI's free allowance is per account; voice and regie split it (decided by Nils, 2026-11-28). */
const FREE_NEURONS_PER_DAY = 10_000;
const NEURONS_PER_AUDIO_MINUTE = 46.63;
/** regie#69: 10 min in production plus 2 min for local runs. */
const REGIE_MINUTES = 10 + 2;

const capSeconds = (): number => {
  const config = String(
    NodeFS.readFileSync(
      NodePath.join(
        NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
        "..",
        "wrangler.jsonc",
      ),
    ),
  );
  const match = /"DAILY_CAP_SECONDS":\s*"(\d+)"/.exec(config);
  if (!match) throw new Error("DAILY_CAP_SECONDS missing in wrangler.jsonc");
  return Number(match[1]);
};

describe("account budget", () => {
  it("keeps voice and regie together inside Workers AI's free neurons", () => {
    const freeMinutes = FREE_NEURONS_PER_DAY / NEURONS_PER_AUDIO_MINUTE;
    const voiceMinutes = capSeconds() / 60;
    expect(voiceMinutes).toBe(200);
    expect(voiceMinutes + REGIE_MINUTES).toBeLessThan(freeMinutes);
  });
});
