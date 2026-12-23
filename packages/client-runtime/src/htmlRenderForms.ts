import type { EnvironmentId } from "@t3tools/contracts";
import {
  HTML_RENDER_MAX_FORM_LENGTH,
  type HtmlRenderFormField,
  htmlRenderRestoreFormMessage,
  readHtmlRenderFormField,
  readHtmlRenderFormPage,
} from "@t3tools/shared/htmlRender";

const MAX_FORMS = 100;

interface SavedForm {
  readonly fields: Map<number, HtmlRenderFormField>;
  length: number;
}

const forms = new Map<string, SavedForm>();

const fieldLength = (field: HtmlRenderFormField | undefined) =>
  field === undefined ? 0 : field[1].length + String(field[2]).length;

export interface HtmlRenderForm {
  /** Takes any message from the page and returns the one to post back, if any. */
  readonly receive: (data: unknown) => unknown;
}

/**
 * Keeps what the reader entered into an inline render, whose page is destroyed when its thread or
 * row goes away. Open one per mounted frame: a second document in the same frame is the page
 * reloading itself, which clears its form.
 */
export function openHtmlRenderForm(
  environmentId: EnvironmentId,
  attachmentId: string,
): HtmlRenderForm {
  const key = JSON.stringify([environmentId, attachmentId]);
  let started = false;

  function keep(field: HtmlRenderFormField) {
    const form = forms.get(key) ?? { fields: new Map(), length: 0 };
    const length = form.length - fieldLength(form.fields.get(field[0])) + fieldLength(field);
    if (length > HTML_RENDER_MAX_FORM_LENGTH) return;
    form.length = length;
    form.fields.set(field[0], field);
    forms.delete(key);
    forms.set(key, form);
    const oldest = forms.keys().next();
    if (forms.size > MAX_FORMS && !oldest.done) forms.delete(oldest.value);
  }

  return {
    receive(data) {
      const field = readHtmlRenderFormField(data);
      if (field !== undefined) keep(field);
      const loaded = readHtmlRenderFormPage(data);
      if (loaded === false) {
        if (started) forms.delete(key);
        started = true;
      }
      const form = loaded === true ? forms.get(key) : undefined;
      return form && htmlRenderRestoreFormMessage([...form.fields.values()]);
    },
  };
}
