import {
  htmlRenderFormFieldSize,
  htmlRenderNativeFormScript,
  readHtmlRenderFormFields,
  type HtmlRenderFormField,
} from "@t3tools/shared/htmlRender";

// What readers entered into renders whose page has since been destroyed, for as long as the app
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

/** What the reader entered into the render saved under `key`. */
export function savedHtmlRenderForm(key: string): ReadonlyArray<HtmlRenderFormField> {
  return [...(forms.get(key)?.fields.values() ?? [])];
}

/** The script to inject into the render's WebView; it puts back what was saved under `key`. */
export function htmlRenderFormScript(key: string): string {
  return htmlRenderNativeFormScript(savedHtmlRenderForm(key));
}

/** Saves the fields in a message from the page. False when the message is not a form report. */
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
