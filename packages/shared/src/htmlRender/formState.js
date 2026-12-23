import { FORM_STATE_METHOD, RESTORE_FORM_STATE_METHOD } from "./protocol.ts";

const FIELDS =
  "textarea,select,input:not([type=hidden],[type=password],[type=file],[type=button],[type=submit],[type=reset],[type=image])";

const isToggle = (field) => field.type === "checkbox" || field.type === "radio";
const fieldKey = (field) => [field.type, field.id, field.name].join(" ");

function readField(field) {
  if (isToggle(field)) return field.checked;
  if (field.tagName !== "SELECT") return field.value;
  return Array.from(field.options).flatMap((option, index) => (option.selected ? [index] : []));
}

function writeField(field, value) {
  // A click reaches the page's own handlers; a radio button is only ever switched on.
  if (isToggle(field)) {
    if (value || field.type === "checkbox") field.click();
    return;
  }
  if (field.tagName === "SELECT") {
    Array.from(field.options).forEach((option, index) => {
      option.selected = value.includes(index);
    });
  } else {
    // React shadows `value` on the element and ignores events for changes made through it.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
  }
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

/** An opaque origin has no storage, so the host keeps the fields' values while the page is away. */
export function keepFormState(post) {
  const host = window.parent;
  const touched = new Set();
  // Only the fields a fresh load starts with, so a later step's answer never lands in the first.
  let fields = [];
  let last;
  const read = () => JSON.stringify(fields.map((field) => [fieldKey(field), readField(field)]));
  const send = (state) => post({ jsonrpc: "2.0", method: FORM_STATE_METHOD, params: { state } });

  function report() {
    if (last === undefined) return;
    const state = read();
    if (state === last) return;
    last = state;
    send(state);
  }

  function restore(state) {
    const saved = JSON.parse(state);
    // Mutes report(): click() fires trusted input events, which would save a half-restored form.
    last = undefined;
    fields.forEach((field, index) => {
      const [key, value] = saved[index] ?? [];
      if (key !== fieldKey(field) || touched.has(field)) return;
      if (JSON.stringify(readField(field)) !== JSON.stringify(value)) writeField(field, value);
    });
    last = read();
    send(last);
  }

  for (const type of ["input", "change", "click", "keyup", "reset"]) {
    window.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted) return;
        if (type === "input") touched.add(event.target);
        report();
        // The page's handlers run after this one and can clear a field without an event.
        setTimeout(report);
      },
      true,
    );
  }
  window.addEventListener("message", ({ source, data }) => {
    if (
      source === host &&
      data?.jsonrpc === "2.0" &&
      data.method === RESTORE_FORM_STATE_METHOD &&
      typeof data.params?.state === "string"
    )
      restore(data.params.state);
  });

  function start() {
    fields = Array.from(document.querySelectorAll(FIELDS));
    last = read();
    send(null);
    if (touched.size > 0) send(last);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
