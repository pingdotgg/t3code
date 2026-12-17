import { requireOptionalNativeModule } from "expo";

import type { RecordingSilenceModule } from "./recordingSilence";

const native = requireOptionalNativeModule<Partial<RecordingSilenceModule>>("T3VoiceTranscription");

// Missing in native builds from before the silence watch.
export const recordingSilenceModule =
  typeof native?.watchRecordingSilence === "function" ? (native as RecordingSilenceModule) : null;
