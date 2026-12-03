import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechProvider } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { T3_LEARN_PRODUCT_NAME } from "./t3LearnIdentity.ts";

/** @public */
export function cloudSpeechDisclosure(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M = mFallback,
) {
  return provider === "openrouter"
    ? resolve(
        msg`After you stop, ${{ environment }} sends the recording to OpenRouter. OpenRouter chooses who runs your model. ${{ app: T3_LEARN_PRODUCT_NAME }} requests zero data retention; your OpenRouter account may allow safety retention.`,
      )
    : resolve(
        msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
      );
}
