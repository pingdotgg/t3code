import { assert, it } from "@effect/vitest";
import { userEvent } from "vite-plus/test/browser";

import { holdSelectAllWithin } from "./selectAll.ts";

it("Select All on a sidebar row leaves the window unselected, and a field keeps its own, as apps/web (#68986)", async () => {
  const transcript = document.body.appendChild(document.createElement("p"));
  transcript.textContent = "The transcript";
  const list = document.body.appendChild(document.createElement("ul"));
  const row = list
    .appendChild(document.createElement("li"))
    .appendChild(document.createElement("button"));
  row.textContent = "A thread";
  const field = list
    .appendChild(document.createElement("li"))
    .appendChild(document.createElement("input"));
  field.value = "rename me";
  const release = holdSelectAllWithin(list);
  try {
    row.focus();
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    assert.strictEqual(document.getSelection()?.toString(), "");

    field.focus();
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    assert.deepStrictEqual([field.selectionStart, field.selectionEnd], [0, field.value.length]);
  } finally {
    release();
    list.remove();
    transcript.remove();
  }
});
