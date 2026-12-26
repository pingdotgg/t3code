# Built-in browser

T3 Code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, tabs you open for a remote environment can also load locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Passkeys**: Streamed tabs can't use passkeys from the device you're viewing on. If nothing answers a passkey sign-in or registration you start, it fails after about 30 seconds. Use another sign-in method or your own browser.
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).
- **From the terminal**: On Linux hosts, pages that commands in a thread's terminal open, like sign-in links, can open as tabs here. On the desktop app this follows **Open links in** ([details](./terminal.md#links-that-open-a-browser)).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3 Code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, T3 Code also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.

## Compare designs in Canvas

Choose **Open in Canvas** in the browser toolbar. You can start from a blank tab to review work from the thread. Each request groups the agent's pages, images and videos with its response. Choose **Load earlier designs** to include older turns. Maximize the panel to keep the message composer below the designs.

- HTML designs briefly render their opening animation, then pause. Select one design or video to play it. Double-click an HTML design to interact, or use Play and Pause above the frame. Selecting another design, clicking the background or entering comment mode stops playback. Captured websites are static references.
- On an HTML capture, open **Original** above the frame and choose **Full page** to expand it from the top through the footer. Long references get their own column when needed. Click the zoom percentage to fit the board, then zoom in to read. Choose **Original** to restore the captured viewport. Only content present in the capture is available. Image-only screenshots cannot expand.
- Double-click the current preview with **V** to use the live tab. Click, type or scroll, then choose **Canvas** to review the new state. Hover over a section and click its **+** to comment beside it.
- Choose **Pin** to keep the current version and return to the live page. Make a change and reopen Canvas to compare versions. Double-click a pinned HTML snapshot to scroll or select text. Press Escape to return to the board. Up to eight pinned previews and unsent comments stay in memory for this tab. Changing tabs, closing the panel or reconnecting can clear them.
- Use **V** to move items. Choose Desktop, Tablet or Mobile above an HTML frame, or drag its bottom-right corner for a custom viewport. Choose the original dimensions to restore a captured page. Its layout responds at the new width and height while neighboring frames stay put. Use zoom to inspect details at the same viewport size. Fixed screenshots have no resize handle. Drag empty space to select a group, and hold Space to pan. Click the percentage to fit the board. **Reset layout** restores the original positions and sizes.
- Use **C** to pick a page element or drag across an area or several frames. Hold Shift to add more spots or areas on that design. Selecting across designs groups the whole frames into one comment. Choose **Change** or **Question**, then send or add the comment to your draft. Press Escape to keep an unfinished comment at its pin. Click it to continue writing. Click a sent pin to reply or resolve it.
- Double-click an HTML file from the thread to try its controls in a sandbox. Choose Full page to see the entire document. Each screen scrolls independently. Press Escape to leave the prototype. You can pause motion or duplicate the file to try another version. Removing an item from the canvas leaves its file intact.

### Notes and comments

- **Agent** shows the explanation beside the designs. When a later turn revises a single row, its new explanation replaces the previous one. Double-click to edit the local copy. **Restore agent note** undoes the edit. A local revision only applies to that answer.
- **Add note** gives you a place to write down a decision, even if the agent only returned files. **My note** stays with the row when the agent revises it. Existing local notes from earlier versions appear here. Clear the text and save to remove a note.
- **Comments** are how you ask the agent for something. Press **C**, select an element and choose **Question** or **Change**. Numbered outcomes belong on their pins.

Double-click text to edit it in place. Click away to save or press Escape to cancel. In a note, Enter starts a line and Command or Ctrl + Enter saves. Enter saves a row title or frame name. Clear a title to restore its original name. Local edits stay on this device and leave chat messages and filenames unchanged.

### Compare snapshots on mobile

Choose **Open in Canvas** in the browser menu. Pin the current page, return to Preview and make a change. Reopen Canvas to compare the new page with up to four saved references. The stream pauses while you compare. Pins and personal notes last only for the current viewer session.

- Switch an HTML capture between its original size, desktop, tablet, mobile and full page. Drag the move handle to reposition a frame or focus the handle and use the arrow keys. **Reset layout** returns the cards to the grid.
- **Thread designs** lists HTML files from the loaded conversation. From a blank tab, Canvas opens the picker if you have no pins. Compare a file or create a sibling copy if you have write access. Removing the frame leaves its file untouched.
- **Play design** runs a project file's inline scripts in an isolated frame. Only one design plays at a time. **Stop playback** returns to the static copy. External scripts and assets may be unavailable. Website captures never offer playback.
- Choose **Comment**, then tap an element or drag to mark an area. Add a question or a change to your chat draft for review. **My note** stays on the reference. Screenshots support locations and areas without element details.

### Reference limits

Canvas displays a read-only copy of the preview. Text and vector shapes stay sharp as you zoom. Some fonts, animations and external resources may look different. Pages that cannot be copied use a screenshot with limited zoom detail and no DOM inspection. Pinned copies never run the original app’s scripts.
