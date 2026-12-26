import { assert, it } from "@effect/vitest";

import { stallTimeoutAfter, uploadProgress } from "./UploadTransport.ts";

it.each([
  { elapsedMs: 0, timeout: 300_000 },
  { elapsedMs: 1_234.2, timeout: 301_235 },
  { elapsedMs: 3_600_000, timeout: 3_900_000 },
])(
  "an upload that moved after $elapsedMs ms may stall until $timeout ms",
  ({ elapsedMs, timeout }) => {
    assert.strictEqual(stallTimeoutAfter(elapsedMs), timeout);
  },
);

it.each([
  { lengthComputable: true, loaded: 50, total: 200, progress: 0.25 },
  { lengthComputable: true, loaded: 200, total: 200, progress: 1 },
  { lengthComputable: true, loaded: 0, total: 0, progress: null },
  { lengthComputable: false, loaded: 50, total: 200, progress: null },
])(
  "progress $loaded of $total (known $lengthComputable) reads $progress",
  ({ progress, ...event }) => {
    assert.strictEqual(uploadProgress(event), progress);
  },
);
