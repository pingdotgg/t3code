import { FORM_STATE_MAX_VALUE_LENGTH, FORM_STATE_METHOD } from "./protocol.ts";

// The page is destroyed with its row and cannot store anything itself, so the host keeps what the
// reader entered and hands it back to the next load. Fields are named by their place among the
// page's fields. Nothing tells the page it is about to go, so each edit is reported at once.
const FIELDS = "input,select,textarea";
const UNSAVED_TYPES = /^(?:password|file|hidden|submit|button|reset|image)$/;

const signature = (field) => `${field.tagName}:${field.type}:${field.name}`;
const isToggle = (field) => field.type === "checkbox" || field.type === "radio";

function read(field) {
  if (isToggle(field)) return field.checked;
  if (field.type === "select-multiple") {
    return Array.from(field.selectedOptions, (option) => option.value);
  }
  return field.value;
}

const same = (left, right) =>
  Array.isArray(left) && Array.isArray(right)
    ? left.join("\n") === right.join("\n")
    : left === right;

function write(field, value) {
  if (Array.isArray(value)) {
    for (const option of field.options ?? []) option.selected = value.includes(option.value);
    return;
  }
  // The prototype's setter, so a page framework that tracks the field sees the change.
  const property = isToggle(field) ? "checked" : "value";
  if (typeof value !== (property === "checked" ? "boolean" : "string")) return;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), property)?.set;
  if (setter) setter.call(field, value);
  else field[property] = value;
}

/**
 * Sends each field the reader edits through `post`. Returns the function that puts saved fields
 * back into the page.
 */
export function trackFormState(post) {
  // Live collections: their lengths say when the places below went stale, without a scan per edit.
  const tags = FIELDS.split(",").map((tag) => document.getElementsByTagName(tag));
  let count = -1;
  let places = new Map();
  const placeOf = (field) => {
    const total = tags[0].length + tags[1].length + tags[2].length;
    if (total !== count) {
      count = total;
      places = new Map();
      document.querySelectorAll(FIELDS).forEach((item, index) => places.set(item, index));
    }
    return places.get(field);
  };

  // The edited fields and the value the host has for each.
  const reported = new Map();
  let timer = 0;

  function report(field) {
    const index = placeOf(field);
    if (index === undefined) {
      reported.delete(field);
      return;
    }
    const value = read(field);
    if (typeof value === "string" && value.length > FORM_STATE_MAX_VALUE_LENGTH) return;
    if (reported.has(field) && same(reported.get(field), value)) return;
    reported.set(field, value);
    post({
      jsonrpc: "2.0",
      method: FORM_STATE_METHOD,
      params: { fields: [[index, signature(field), value]] },
    });
  }

  const recheck = () => {
    timer = 0;
    for (const field of Array.from(reported.keys())) report(field);
  };
  // A page may clear or reset its fields by script, which fires no input event.
  const schedule = () => {
    if (!timer && reported.size > 0) timer = setTimeout(recheck, 0);
  };

  function onEdit(event) {
    const field = event.composedPath()[0];
    if (!field?.matches?.(FIELDS) || UNSAVED_TYPES.test(field.type)) return;
    report(field);
    // Checking one radio button unchecks another without an event.
    if (field.type === "radio") recheck();
  }
  document.addEventListener("input", onEdit, true);
  document.addEventListener("change", onEdit, true);
  document.addEventListener("click", schedule, true);
  document.addEventListener("submit", schedule, true);
  document.addEventListener("reset", schedule, true);

  return (saved) => {
    if (!Array.isArray(saved) || saved.length === 0) return;
    const fields = document.querySelectorAll(FIELDS);
    for (const entry of saved) {
      if (!Array.isArray(entry)) continue;
      const [index, name, value] = entry;
      const field = fields[index];
      if (!field || signature(field) !== name || UNSAVED_TYPES.test(field.type)) continue;
      // What the reader typed while the page was loading wins.
      if (reported.has(field)) continue;
      reported.set(field, value);
      if (same(read(field), value)) continue;
      write(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
  };
}
