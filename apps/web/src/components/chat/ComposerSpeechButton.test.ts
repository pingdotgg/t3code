import { expect, it } from "vite-plus/test";

import { resolveSpeechPresentation } from "./ComposerSpeechButton";

it("keeps a model download below 100 percent while preparing", () => {
  const state = { phase: "preparing", error: null, errorAction: null } as const;
  expect(resolveSpeechPresentation(state, { downloaded: 995, total: 1_000 }).status).toBe(
    "Downloading model 99%",
  );
});

it("says a pressed Send goes out once the words are in", () => {
  const transcribing = { phase: "transcribing", error: null, errorAction: null } as const;
  const cleaning = { phase: "post-processing", error: null, errorAction: null } as const;
  expect(resolveSpeechPresentation(transcribing, null).status).toBe("Transcribing…");
  expect(resolveSpeechPresentation(transcribing, null, undefined, true).status).toBe(
    "Transcribing, then sending…",
  );
  expect(resolveSpeechPresentation(cleaning, null, undefined, true).status).toBe(
    "Cleaning up, then sending…",
  );
});
