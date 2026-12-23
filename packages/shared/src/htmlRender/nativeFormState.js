import {
  FORM_STATE_GLOBAL,
  FORM_STATE_MESSAGE_TYPE,
  FORM_STATE_MAX_VALUE_LENGTH,
} from "./protocol.ts";

// A native WebView is destroyed with its row, so the host keeps what the reader entered and hands it
// back to the next load. Fields are named by their place among the page's fields.
const FIELDS = "input,select,textarea";
const UNSAVED_TYPES = /^(?:password|file|hidden|submit|button|reset|image)$/;
const REPORT_DELAY_MS = 250;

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

const edited = new Set();
const reported = new Map();
let timer = 0;

function report() {
  timer = 0;
  const fields = Array.from(document.querySelectorAll(FIELDS));
  const changes = [];
  for (const field of edited) {
    const index = fields.indexOf(field);
    if (index < 0) {
      edited.delete(field);
      reported.delete(field);
      continue;
    }
    const value = read(field);
    if (typeof value === "string" && value.length > FORM_STATE_MAX_VALUE_LENGTH) continue;
    if (reported.has(field) && same(reported.get(field), value)) continue;
    reported.set(field, value);
    changes.push([index, signature(field), value]);
  }
  if (changes.length > 0) {
    const message = JSON.stringify({ type: FORM_STATE_MESSAGE_TYPE, fields: changes });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    window.ReactNativeWebView.postMessage(message);
  }
}

function schedule() {
  if (!timer && edited.size > 0) timer = setTimeout(report, REPORT_DELAY_MS);
}

const saved = window[FORM_STATE_GLOBAL];
delete window[FORM_STATE_GLOBAL];
if (Array.isArray(saved) && saved.length > 0) {
  const fields = Array.from(document.querySelectorAll(FIELDS));
  for (const [index, name, value] of saved) {
    const field = fields[index];
    if (!field || signature(field) !== name) continue;
    edited.add(field);
    reported.set(field, value);
    if (same(read(field), value)) continue;
    write(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

function onEdit(event) {
  const field = event.composedPath()[0];
  if (!field?.matches?.(FIELDS) || UNSAVED_TYPES.test(field.type)) return;
  edited.add(field);
  schedule();
}
document.addEventListener("input", onEdit, true);
document.addEventListener("change", onEdit, true);
// A page may clear or reset its fields by script, which fires no input event.
document.addEventListener("click", schedule, true);
document.addEventListener("submit", schedule, true);
document.addEventListener("reset", schedule, true);
