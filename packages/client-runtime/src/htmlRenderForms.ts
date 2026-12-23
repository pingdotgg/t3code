import {
  htmlRenderFormFieldSize,
  htmlRenderNativeFormScript,
  readHtmlRenderFormFields,
  type HtmlRenderFormField,
} from "@t3tools/shared/htmlRender";

// What readers entered into renders whose WebView has since been destroyed, for as long as the app
// runs. A page can send any fields it likes, so both the renders and each render's text are capped.
const MAX_RENDERS = 20;
const MAX_RENDER_SIZE = 200_000;

interface SavedForm {
  readonly fields: Map<number, HtmlRenderFormField>;
  size: number;
}

const forms = new Map<string, SavedForm>();

export function htmlRenderFormKey(environmentId: string, attachmentId: string): string {
  return JSON.stringify([environmentId, attachmentId]);
}

/** The script to inject into the render's WebView; it puts back what was saved under `key`. */
export function htmlRenderFormScript(key: string): string {
  return htmlRenderNativeFormScript([...(forms.get(key)?.fields.values() ?? [])]);
}

/** Saves the fields in a WebView message. False when the message is not a form report. */
export function saveHtmlRenderFormMessage(key: string, message: unknown): boolean {
  const fields = readHtmlRenderFormFields(message);
  if (fields === undefined) return false;
  if (fields.length === 0) return true;
  const form = forms.get(key) ?? { fields: new Map(), size: 0 };
  forms.delete(key);
  for (const field of fields) {
    const previous = form.fields.get(field[0]);
    const size =
      form.size +
      htmlRenderFormFieldSize(field) -
      (previous ? htmlRenderFormFieldSize(previous) : 0);
    if (size > MAX_RENDER_SIZE) continue;
    form.fields.set(field[0], field);
    form.size = size;
  }
  forms.set(key, form);
  if (forms.size > MAX_RENDERS) forms.delete(forms.keys().next().value!);
  return true;
}
