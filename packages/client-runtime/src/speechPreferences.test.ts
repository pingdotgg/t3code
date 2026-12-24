import { expect, it } from "vite-plus/test";

import {
  addSpeechAlias,
  addSpeechTerms,
  DEFAULT_SPEECH_PREFERENCES,
  mergeSpeechWords,
  resolveSpeechOptions,
} from "./speechPreferences.ts";

it("keeps the correction cue an ordinary word until cleanup can act on it", () => {
  const resolve = (cleanup: boolean, cleanupAvailable: boolean) =>
    resolveSpeechOptions({
      preferences: { ...DEFAULT_SPEECH_PREFERENCES, speechCorrectionWord: "scratch that" },
      projectWords: [],
      projectName: "codething",
      cleanup,
      cleanupAvailable,
    });
  expect(resolve(false, true).cleanup).toBeNull();
  for (const options of [resolve(false, true), resolve(true, false)]) {
    expect(options.transcription.speechCorrectionWord).toBeUndefined();
    expect(options.transcription.speechHints).toEqual(["codething"]);
  }
  expect(resolve(true, true)).toMatchObject({
    transcription: {
      speechCorrectionWord: "scratch that",
      speechHints: ["scratch that", "codething"],
    },
    cleanup: { speechCorrectionWord: "scratch that" },
  });
});

it("shows words shared by several environments once and edits each environment's own list", () => {
  const laptop = [{ term: "kubectl", aliases: ["cube control"] }];
  const server = [
    { term: "Kubectl", aliases: ["cube cuttle", "Cube control"] },
    { term: "Effect", aliases: [] },
  ];
  expect(mergeSpeechWords([laptop, server])).toEqual([
    { term: "kubectl", aliases: ["cube control", "cube cuttle"], count: 2 },
    { term: "Effect", aliases: [], count: 1 },
  ]);
  expect(addSpeechTerms(laptop, "effect, Kubectl")?.map(({ term }) => term)).toEqual([
    "kubectl",
    "effect",
  ]);
  expect(addSpeechTerms(server, "effect, Kubectl")).toBeNull();
  expect(addSpeechAlias(server, "kubectl", "Effect")).toBeNull();
});
