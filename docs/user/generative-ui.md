# Native interactive replies

Agents can return native controls inline in a reply — option pickers, step plans, progress overviews, result panels, and copy buttons — by emitting a fenced `genui` block containing JSON. Use these for small decisions and status; use [Visual replies](./html-renders.md) for charts, diagrams, and full applications.

Native blocks are a Labs feature: turn on **Native GenUI blocks** in Settings → Labs. While off, `genui` fences show as code.

## Block types

| Type        | Use when the reply needs                               |
| ----------- | ------------------------------------------------------ |
| `checklist` | The user must pick options or steps                    |
| `progress`  | A glanceable status overview with percents             |
| `actions`   | One-tap copy buttons for commands or snippets          |
| `result`    | A success, failure, or note panel with optional detail |

Keep prose around the block: one short paragraph saying what it is, then the block, then nothing restating it.

## Example

````text
Here is the release plan. Check off each step as you finish it.

```genui
{"version": 1, "blocks": [
  {"type": "checklist", "title": "Release plan", "ordered": true, "options": [
    {"id": "tests", "label": "Run checks"},
    {"id": "ship", "label": "Prepare release"}
  ]},
  {"type": "result", "status": "info", "title": "Staging is green",
   "summary": "Last deploy passed 2 hours ago."}
]}
```
````

- `checklist` with `"ordered": true` renders numbered steps with a progress count; `"multiple": false` renders single-select radios.
- `result` takes `status` (`success`, `failure`, `info`), a `title`, and optional `summary` and expandable `details`. A missing or unrecognized status renders as `info`.
- Unknown block types and invalid entries are skipped; a reply with no valid block renders as plain code.
- Limits: 8 blocks per reply, 12 items/options/buttons per block, 200 characters per label, 2000 per longer text.

## Selections

In desktop and web chat, checklist selections are saved on this device for each message and survive reloads. Editing a fence's JSON resets its stored selections. **Send selection** posts the current picks to the thread's active provider as one readable answer. **Copy checklist** copies them as a Markdown task list. Where the thread cannot receive messages, copying still works.

The mobile app shows the same block contents as selectable text. Reply with your choices in the composer.
