/** What an agent needs to write a widget. Returned by `thread_widget_guide`, so only builders read it. */
export const THREAD_WIDGET_GUIDE = `# Building a widget

One HTML file with inline <style> and <script>. No build step, no imports, no network: remote scripts, fonts, images and fetch are blocked. T3 Code adds \`window.t3\` before your script runs.

## Data
The widget's data is one JSON object that this page and the agents share. T3 Code stores it.
- \`t3.data\` is the current object. \`await t3.ready\` once before the first read.
- \`t3.save(patch)\` merges a patch: \`t3.save({ jobs: { acme: { stage: "Offer" } } })\`. \`null\` deletes a key.
- \`t3.on("data", render)\` runs when an agent changes something. Render everything from \`t3.data\`.
- Keep lists as objects keyed by a short id, so a change touches one entry. Use plain field names an agent can read.
- Pass the starting data to thread_widget_publish as \`data\`, not in the page. Publishing again keeps the current data.

## Talking to the agent
T3 Code draws its own message box under the widget, with the thread picker. Never draw a chat box, a send field or a thread picker.
- \`t3.send("Write a follow-up to Priya at Acme")\` sends to the linked thread at once. Call it from a click. Use it for buttons that hand work to the agent. Write the full request, naming the item and its id, because the agent sees only this text.
- \`t3.setContext({ label: "Acme", text: "Job acme: Frontend Engineer at Acme" })\` puts the selected item on the message box, so what the user types next is about it. \`t3.setContext(null)\` when nothing is selected.
- \`t3.on("thread", ({ status }) => …)\`: "working", "needs-you" or "idle".

## The icon and the mini page
- \`t3.setBadge(3)\` shows a count on the icon, \`t3.setStatus({ text: "2 interviews this week" })\` a line on the mini page. Update both in render.
- \`t3.notify({ id, title, body, tone, data })\` is for something that happened while the user was away. \`t3.on("notification", ({ data }) => …)\` runs when they open it.
- Hovering the icon shows the mini page, 348px wide. Call \`t3.setPeek({ height: 220 })\` and use CSS to show a small summary there: \`<html data-t3-view>\` is "peek", "panel", "cover" or "hidden". Style "hidden" like "peek".
- \`t3.open()\` from a click in the mini page opens the widget. \`t3.draft(text)\` puts text in the chat's own message box and \`t3.copy(text)\` copies it, both only from a click. \`t3.confirm(question)\` also exists.

## Layout and look
- "panel" is about 540px wide beside the chat, "cover" about 1170px. On a phone "panel" is the whole screen, 360 to 430px wide, with no hover. Lay out all of them: one column in the panel, more in cover. Fill the height with \`html, body { height: 100% }\` and scroll inside.
- Give it a design of its own that suits the subject, in a dark theme unless asked. Not a grey list: give people, companies or items a coloured tile with initials, and make what needs attention the biggest thing on screen. Real hierarchy, one accent colour, 14px body text, system-ui. No gradients behind text, no emoji, no banner title, no explanatory copy.
- Every control works. Rows that open have a hover state. Animate changes in 150 to 200ms with CSS, and nothing loops.
- Set text with \`textContent\`, never \`innerHTML\` with data in it.
- To edit later, change the file and publish again with the same name. The open widget updates in place.`;
