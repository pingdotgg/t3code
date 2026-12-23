import type { EnvironmentId } from "@t3tools/contracts";
import {
  htmlRenderRestoreFormStateMessage,
  readHtmlRenderFormState,
} from "@t3tools/shared/htmlRender";

const MAX_FORMS = 100;

const forms = new Map<string, string>();

/**
 * Keeps what the reader entered into an inline render, whose page is destroyed when its thread or
 * row goes away. Returns the message to post back when a page that just loaded asks for it.
 */
export function answerHtmlRenderForm(
  environmentId: EnvironmentId,
  attachmentId: string,
  data: unknown,
) {
  const state = readHtmlRenderFormState(data);
  if (state === undefined) return undefined;
  const key = JSON.stringify([environmentId, attachmentId]);
  if (state === null) {
    const saved = forms.get(key);
    return saved === undefined ? undefined : htmlRenderRestoreFormStateMessage(saved);
  }
  forms.delete(key);
  forms.set(key, state);
  const oldest = forms.keys().next();
  if (forms.size > MAX_FORMS && !oldest.done) forms.delete(oldest.value);
  return undefined;
}
