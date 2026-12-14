import { expect, it } from "vite-plus/test";

import {
  createRecordingDictation,
  observeDictationIdle,
  recordingDictationAction,
} from "./recordingDictation";

it("leaves a dictation the user starts after stopping the recording's own dictation", () => {
  const dictation = createRecordingDictation();
  observeDictationIdle(dictation, false);
  dictation.settled = true;
  expect(recordingDictationAction(dictation)).toBe("end-session");

  // The user stops the recorder's dictation, then dictates again in the same draft.
  observeDictationIdle(dictation, true);
  observeDictationIdle(dictation, false);
  expect(recordingDictationAction(dictation)).toBe("none");
});

it("cancels a start that has not returned, so a pending refresh cannot open the microphone", () => {
  expect(recordingDictationAction(createRecordingDictation())).toBe("cancel-start");
});
