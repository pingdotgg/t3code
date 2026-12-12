# Design canvas

An agent can draw designs, such as screens, layouts and variations, on a canvas that belongs to the thread. You view the boards in the **Design** tab of the right panel, move them around, retype their text and comment on any element. The agent reads your changes before it edits a board again.

## Start a design

- Ask the agent to design something, or start a message with `/design`. `/design` opens the Design tab and tells the agent to draw on the canvas.
- Open the Design tab yourself from **Open canvas** in the thread details card, the right panel's add menu, or **Show design canvas** in the command palette. When the right panel is closed, it also opens on the Design tab when the agent draws a new board.

A one-off chart or diagram still appears in the reply as a [visual reply](./html-renders.md); the canvas is for design work you will iterate on.

## Work on boards

- **Pan and zoom**: drag the empty canvas, scroll, or pinch. The buttons in the corner zoom and fit every board.
- **Move a board**: drag its title. Boards snap to align with nearby boards and keep a gap between them so they do not overlap.
- **Tidy up**: select **Tidy up** in the bottom-right corner to arrange every board into neat, non-overlapping rows.
- **Retype text**: double-click a heading, paragraph or button label, type, and press `Enter`. `Esc` cancels. Only an element that holds just text can be retyped; ask the agent for anything else.
- **Comment**: click an element and write what should change. **Add to message** puts the comment in the composer, tied to that element, so you can collect several before you send them.
- **Copy or save an element**: click an element, then use the two buttons next to it to copy its image or save it as a PNG. Only that element is exported.
- **Download, copy or delete**: hover a board's title. Open the image menu to save the board as a PNG or copy it to the clipboard, or use the HTML button to download the board's own HTML file. Deleting asks first and cannot be undone, but the agent can draw the board again.
- **Full screen**: hover a board's title and choose **Full screen** to view it scaled to the window. Use the header buttons or `←`/`→` to move between boards, save or copy a PNG, and keep retyping text, commenting or copying an element's image as on the canvas. Press `Esc` to close and return to the canvas as you left it.

If the agent changes a board while you retype its text, your edit is refused with **Text not saved** and the board reloads with the agent's version.

## Limits

- Boards are static HTML and CSS. Scripts do not run, and images must be `https` or `data:` URLs.
- Exported PNG images render with system fonts and inline remote images when the host allows cross-origin access; remote images that block cross-origin loading can be missing from an exported image on the web.
- Each thread has its own canvas. Forking a thread, rolling it back or moving it to another environment leaves the canvas where it was. Deleting the thread deletes its canvas.
- On mobile, `/design` also asks the agent to draw on the canvas, and the paintbrush button in a thread's header opens its boards once it has some. Tap a board to see it alone and pinch to zoom. Moving, retyping, commenting and copying an element's image are only on web and desktop.
