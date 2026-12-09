import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechProvider } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** @public */
export function cloudSpeechDisclosure(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M = mFallback,
  { endpoint }: { endpoint?: string | undefined } = {},
) {
  if (provider === "custom") {
    let host = "";
    try {
      host = endpoint ? new URL(endpoint).host : "";
    } catch {
      host = "";
    }
    return resolve(
      host
        ? msg`After you stop, ${{ environment }} sends your recording to your endpoint at ${{ host }}.`
        : msg`After you stop, ${{ environment }} sends your recording to the custom endpoint configured on it.`,
    );
  }
  return provider === "openrouter"
    ? resolve(
        msg`After you stop, ${{ environment }} sends the recording to OpenRouter. OpenRouter chooses who runs your model. T3 requests zero data retention; your OpenRouter account may allow safety retention.`,
      )
    : resolve(
        msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
      );
}
