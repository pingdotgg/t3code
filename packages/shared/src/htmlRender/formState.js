import {
  FORM_FIELD_METHOD,
  FORM_PAGE_METHOD,
  MAX_FORM_LENGTH,
  RESTORE_FORM_METHOD,
} from "./protocol.ts";

const FIELDS =
  "textarea,select,input:not([type=hidden],[type=password],[type=file],[type=button],[type=submit],[type=reset],[type=image])";

const isToggle = (field) => field.type === "checkbox" || field.type === "radio";
const fieldKey = (field) => [field.type, field.id, field.name].join(" ");

function readField(field) {
  if (isToggle(field)) return field.checked;
  if (field.tagName !== "SELECT") return field.value;
  return Array.from(field.selectedOptions, (option) => option.index).join();
}

function writeField(field, value) {
  // A click reaches the page's own handlers; a radio button is only ever switched on.
  if (isToggle(field)) {
    if (value || field.type === "checkbox") field.click();
    return;
  }
  if (field.tagName === "SELECT") {
    const selected = new Set(value.split(","));
    for (const option of field.options) option.selected = selected.has(String(option.index));
  } else {
    // React shadows `value` on the element and ignores events for changes made through it.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
  }
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

/**
 * An opaque origin has no storage, so the host keeps what the reader entered while the page is
 * away, and posts it back once the page has loaded. A page nobody touches only announces itself.
 */
export function keepFormState(post) {
  const host = window.parent;
  const typed = new Set();
  // Each field with the value the host has, or the page's own.
  const known = new Map();
  let fields;

  // Runs before the page reacts to the reader's first input, so a later step's answer never lands
  // in the first step's field.
  function findFields() {
    if (fields) return;
    const found = Array.from(document.querySelectorAll(FIELDS));
    if (found.length === 0 && document.readyState !== "complete") return;
    fields = found;
    for (const field of fields) known.set(field, readField(field));
  }

  function report(field) {
    const value = readField(field);
    if (value === known.get(field)) return;
    known.set(field, value);
    if (value.length > MAX_FORM_LENGTH) return;
    post({
      jsonrpc: "2.0",
      method: FORM_FIELD_METHOD,
      params: { index: fields.indexOf(field), field: fieldKey(field), value },
    });
  }

  // Reports wait for the page's own handlers, which can change a field without an event. Typing
  // only looks at its own field; a click or Enter can submit, clear or fill any of them.
  function onReaderEvent({ type, key, isTrusted, target }) {
    if (!isTrusted) return;
    findFields();
    if (type === "input") {
      if (!known.has(target)) return;
      if (!typed.has(target)) {
        typed.add(target);
        // Without an earlier event, as on paste, the value found is already the reader's.
        known.set(target, undefined);
      }
      setTimeout(report, 0, target);
    } else if (type === "click" || key === "Enter") {
      setTimeout(() => fields?.forEach(report));
    }
  }
  for (const type of ["pointerdown", "keydown", "click", "input"]) {
    window.addEventListener(type, onReaderEvent, true);
  }

  window.addEventListener("message", ({ source, data }) => {
    if (source !== host || data?.jsonrpc !== "2.0" || data.method !== RESTORE_FORM_METHOD) return;
    findFields();
    for (const [index, key, value] of data.params.fields) {
      const field = fields?.[index];
      if (!field || typed.has(field) || key !== fieldKey(field)) continue;
      known.set(field, value);
      if (readField(field) !== value) writeField(field, value);
    }
  });

  const announce = (loaded) =>
    post({ jsonrpc: "2.0", method: FORM_PAGE_METHOD, params: { loaded } });
  announce(false);
  // Waits for the page's own load handlers, which can build the form.
  const ready = () => setTimeout(announce, 0, true);
  if (document.readyState === "complete") ready();
  else window.addEventListener("load", ready);
}
