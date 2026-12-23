import type { EnvironmentId } from "@t3tools/contracts";
import {
  HTML_RENDER_MAX_FORM_LENGTH,
  type HtmlRenderFormField,
  htmlRenderRestoreFormMessage,
  readHtmlRenderFormField,
} from "@t3tools/shared/htmlRender";

const MAX_FORMS = 100;

interface SavedForm {
  readonly fields: Map<number, HtmlRenderFormField>;
  length: number;
}

const forms = new Map<string, SavedForm>();

const fieldLength = (field: HtmlRenderFormField | undefined) =>
  field === undefined ? 0 : JSON.stringify(field).length;

export interface HtmlRenderForm {
  /** Takes any message from the page and keeps the ones that report a field. */
  readonly keep: (data: unknown) => void;
  /** The message that puts the fields back, to post once the page has loaded. */
  readonly restoreMessage: () => unknown;
}

/**
 * Keeps what the reader entered into an inline render, whose page is destroyed when its thread or
 * row goes away.
 */
export function htmlRenderForm(environmentId: EnvironmentId, attachmentId: string): HtmlRenderForm {
  const key = JSON.stringify([environmentId, attachmentId]);
  return {
    keep(data) {
      const field = readHtmlRenderFormField(data);
      if (field === undefined) return;
      const form = forms.get(key) ?? { fields: new Map(), length: 0 };
      const length = form.length - fieldLength(form.fields.get(field[0])) + fieldLength(field);
      if (length > HTML_RENDER_MAX_FORM_LENGTH) return;
      form.length = length;
      form.fields.set(field[0], field);
      forms.delete(key);
      forms.set(key, form);
      const oldest = forms.keys().next();
      if (forms.size > MAX_FORMS && !oldest.done) forms.delete(oldest.value);
    },
    restoreMessage() {
      const form = forms.get(key);
      return form === undefined
        ? undefined
        : htmlRenderRestoreFormMessage([...form.fields.values()]);
    },
  };
}
