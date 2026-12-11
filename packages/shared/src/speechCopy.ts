import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechProvider } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** @public */
export function cloudSpeechDisclosure(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M = mFallback,
) {
  return provider === "openrouter"
    ? resolve(
<<<<<<< HEAD
        msg(
          "After you stop, {environment} sends the recording to OpenRouter. OpenRouter chooses who runs your model. RuCode requests zero data retention; your OpenRouter account may allow safety retention.",
          { environment },
        ),
||||||| 163c174803
        msg(
          "After you stop, {environment} sends the recording to OpenRouter. OpenRouter chooses who runs your model. T3 requests zero data retention; your OpenRouter account may allow safety retention.",
          { environment },
        ),
=======
        msg`After you stop, ${{ environment }} sends the recording to OpenRouter. OpenRouter chooses who runs your model. T3 requests zero data retention; your OpenRouter account may allow safety retention.`,
>>>>>>> 48308f146c
      )
    : resolve(
        msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
      );
}
