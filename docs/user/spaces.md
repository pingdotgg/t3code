# Spaces

Enable **Spaces** in **Settings → Labs** for the environment you want to use. It is off by default. Select one environment if another selected server needs an update.

Open Spaces from the app rail, the sidebar's navigation controls when the rail is hidden, or **Open Spaces** in the command palette. You can assign a shortcut in Settings → Keybindings; none is assigned by default.

The sidebar starts with **Create**, **Search**, **All pages** and **Media**. Below them are **Favorites** and **Recents**, then your spaces. Pick a space to see its page tree directly under its row; only one space's tree is open at a time. Expand a page to see its sub-pages, and use the arrow keys to move between rows. Hover a row and choose **…** to duplicate, move or trash that page. **Next pages** and **Next spaces** appear when a list has more to show. An empty batch does not always mean there is nothing after it.

**Favorites** holds the pages you starred; it stays visible with a hint when empty. **Recents** lists recently opened pages and can be collapsed; the collapsed state is remembered on this device. Both show five pages first; **Show more** lists more, and **Next** and **First** move through them.

Choose **Create** to add an untitled page with its title selected. Its menu also has **From template…** to start from a template (see [Duplicate pages and templates](#duplicate-pages-and-templates)) and **Draft with agent…** to have an agent write the page (see [Work with agents](#work-with-agents)). With [Google Drive](#google-drive) on, it also has **Import from Google Drive…**. Use the **+** beside **Spaces** to create a space. A space's **…** menu renames it or makes it the default space.

**All pages** lists every page in the environment, and a space's library lists every page in that space, including sub-pages. Both use the same list:

- Columns are **Name**, **Location** (the space and parent page), **Edited** and **Created**. Click **Name**, **Edited** or **Created** to sort; click again to reverse the order. Edited, newest first, is the default.
- Hover a row to star it as a favorite. A row's **…** menu has **Open**, **Duplicate**, **Move to…** and **Move to trash**.
- Search as you type: results appear while you type, and the last word matches as a prefix once it has two characters.
- More pages load as you scroll to the end of the list.

**Media** lists the images, PDFs and videos used by pages, with **Next** and **First** for more. Open an item to visit its page.

To jump to a page by name from anywhere, press the command palette shortcut or choose **Search** in the sidebar. With nothing typed it lists recent pages; after two characters it searches pages. **Search** in the sidebar limits the palette to pages. Servers that predate sorting and prefix search keep an unsorted list and exact-word search.

## Write on a page

Click the title at the top of a page to rename it. Hover above the title and choose **Add icon** to give the page an emoji icon. Click the page body to start writing; changes save automatically a moment after you stop typing and when you leave the page. If a save fails, **Retry** appears below the page. After a conflict with another device, your edits stay on this device and you can discard them.

An open page updates when it is changed on another device or by an agent. If you have unsaved edits, they stay and the page shows the conflict when it saves.

- Type **/** for a command menu: headings, lists, to-do, toggle list, quote, callout, code, divider, **Image**, **PDF**, **Video**, **Table**, **Table of contents**, **2 columns**, **3 columns**, **Bookmark**, **Tabs**, **Synced block**, **Database**, **Linked view of database** and **Page**, which creates a sub-page below the block and opens it with its title selected. Markdown shortcuts also work, such as `# `, `- `, `1. `, `[] `, `> ` and three backticks. Type `>> ` for a toggle list: Enter at the end of an open toggle's first line starts its first nested block, and the arrow collapses or expands it for you only. Toggles open as expanded and are read-only on mobile. Press Enter on an empty block to leave a list or quote. An empty page shows a hint with things to try, such as **/** for blocks, **@** to mention and **Ask agent**. To-do checkboxes have a visible border in both themes.
- [Tables, columns, bookmarks and a table of contents](#tables-columns-bookmarks-and-contents) are covered below.
- **Tabs** groups content into named tabs. Double-click a tab to rename it, drag tabs to reorder them, and use **+** to add one. The tab you have open is remembered only on your screen.
- **Synced block** keeps the same content on several pages; see [Synced blocks](#synced-blocks).
- Select text for a toolbar with bold, italic, strikethrough, inline code, links and **Turn into**. Press Cmd/Ctrl+Z to undo and Cmd/Ctrl+Shift+Z to redo.
- Change a heading's level from **Turn into**. Click a callout's icon to pick another emoji. Code blocks have a language menu, **Copy code** and a line-wrap button; code is not run.
- Hover a block to show **+** (add a block below) and a handle. Drag the handle to reorder blocks, or click it for **Comment**, **Ask agent…**, **Turn into**, duplicate, **Copy as Markdown**, move, **Split block**, **Join with previous** and delete. With several blocks selected, the handle also offers **Move selected blocks…**. On a media block it offers **Replace media…**.
- Paste Markdown, for example a chat answer, to turn it into blocks: headings, lists, to-dos, quotes, code blocks and dividers keep their structure, and bold, italic, strikethrough, inline code and links keep their formatting. A paste converts when it has more than one line and clear Markdown syntax, such as a heading, a list or a fenced code block; anything else pastes as plain text. Pasting inside a code block always stays plain. A paste adds as many blocks as the loaded part of the page has room for, up to 100 in all, and a toast tells you when the rest was left out; on a long page with no room it pastes as plain text. Markdown tables arrive as table blocks. Undo reverts the whole paste in one step.
- Copy blocks to the clipboard and paste them elsewhere as Markdown text; pasting them back into a page keeps them as blocks. **Copy as Markdown** in a block's handle menu copies that block or the blocks you selected, and the page's **…** menu has **Copy as Markdown** and **Export as Markdown** for the whole page. Export downloads a `.md` file named after the page. Tables are exported as Markdown tables, and bookmarks as links. Images, PDFs, videos, databases and sub-pages appear as short labeled placeholders, since only text is exported. Copying or exporting the whole page uses its saved content.
- Type **@** to mention a page, a block or a session. The picker searches as you type and shows recent pages when empty. A page or block mention links to it. A session mention is a chip that opens that session; it needs a server that supports session mentions, and older apps show it as plain text.

## Tables, columns, bookmarks and contents

### Tables

Type **/Table** to add a table with a header row. Each cell holds formatted text. Press **Tab** to move to the next cell and **Shift+Tab** to go back; Tab in the last cell adds a row. **Enter** moves to the cell below and adds a row from the last row. **Shift+Enter** starts a new line inside a cell. Use the block's handle menu to turn the header row on or off, add or delete rows and columns, and delete the whole table. Backspace at the start of a cell never merges cells or deletes the table. A table has up to 20 columns and 100 rows, and cells cannot be merged. Undo reverts a table change as it does any other edit.

Paste a Markdown table to get a table block, and copy or export a table to get a Markdown table. A pasted table longer than 100 rows is split into several tables.

### Table of contents

**/Table of contents** lists the page's headings, indented by level. Click a heading to jump to it. The list updates as you edit headings. On a long page it lists the headings in the part of the page that is loaded.

### Columns

**/2 columns** and **/3 columns** place blocks side by side, columns of equal width; **Add column** stops at five. Columns cannot be nested. In the columns block's handle menu, **Add column** and **Remove last column** change the count (blocks from a removed column move to the one before it), and **Unwrap columns** turns them back into ordinary blocks in column order. **Remove last column** and **Unwrap columns** are unavailable while a column holds an image, PDF, video or database. Columns stack on narrow screens and on mobile.

### Bookmarks

**/Bookmark** asks for an address and adds a card for it. T2 Code reads the page's title and description once, when you add the bookmark, and **Refresh preview** in the block's handle menu reads them again. Until then, or if the page cannot be read, the card shows the address. The page is read by the machine that runs T2 Code, and addresses on private networks are not read, so a bookmark to an intranet page shows only its address. Shared pages never fetch previews; they show what the bookmark already holds. Agents can add bookmarks, with a title if they have one.

## Synced blocks

A synced block shows the same content on more than one page. Create one with **/Synced block** and choose **Copy and sync** on it, or choose **Copy and sync** from any block's handle to wrap that block. Then paste on another page: the copy shows the original's content and a **Synced from** label. Edit any copy and the original changes everywhere; open copies refresh as it changes.

- **Unsync** on a copy turns just that copy into ordinary blocks. **Unsync all**, on the original, does it for every copy.
- If the original is deleted or moved to Trash, its copies show a notice with **Remove**.
- Synced blocks cannot contain tabs, databases, sub-pages or other synced blocks.
- Shared pages show synced content read-only.

## Comments

Comment on a whole block or on selected text. Hover a block and choose the comment button, or
select text and choose **Comment**. Press **Ctrl+Alt+M** (**Cmd+Option+M** on Mac) to comment on
the block you are in. On wide windows comments appear beside their blocks; otherwise open them from
the comment count in the page header or **Show comments** in the command palette.

Reply, edit or delete your own comments, and **Resolve** a thread when it is done. Resolved threads
stay under **Resolved**, where you can reopen them. If the commented text is edited away, the comment
stays on its block.

To have an agent act on a comment, choose **Send to session** in the comment box: pick an existing
session or start a new one in a project, and choose **Ask to edit** (the agent changes the page) or
**Just message**. The comment shows the session's status and links to it. The agent can reply in the
comment thread; only you can resolve it. Each comment can be sent once; to send again, reply and
send the reply. To ask an agent without writing a comment first, use **Ask agent** (see
[Work with agents](#work-with-agents)).

Shared page links never show comments.

## Work with agents

Agents change pages through the same Spaces access you have. These features show you what they did and make it quick to ask for more. They appear only on servers that support them, so on an older server some of them are missing until it is updated: Ask agent, Edited by, Review changes, Run agent buttons, Linked from, Version history, and the tables, columns and bookmarks blocks. An older app opens pages that use new blocks, but shows those blocks as read-only placeholders and a Run agent property as unsupported.

### Ask agent

Ask an agent to work on part of a page without leaving a comment behind. Open **Ask agent** from:

- the toolbar that appears when you select text, to work on that selection,
- a block's handle menu, to work on that block,
- the hint on an empty page, the page's **…** menu, or **Ask agent about this page** in the command palette, to work on the whole page.

In the dialog, pick a quick action (**Improve**, **Shorten**, **Fix grammar**, **Summarize** or **Translate…**, which asks for a language), or type a request, or both. Choose **Edit the page** to let the agent change the page, or **Just ask** to get an answer in the chat without touching the page. Press Enter to send.

The dialog shows the session it will use. Choose **Change** to pick another session or start a new one in a project. T2 Code remembers your choice for each environment on this device. Only sessions in the page's environment are offered. A toast links to the session once the request is sent.

Asking does not create a comment. Turn on **Keep as comment** to also leave the request as a comment on the block, which you can resolve like any other thread.

### Edited by and agent changes

The page header says who saved the latest change, for example "Edited by you" or "Edited by Claude", with the time; on narrow windows it is hidden. For an agent, choose its name to open the session that edited. Edits made by an outside client show that client's name; edits with no known author just show the time. Authors are kept only for recent saved changes (about the last week and the last 20 saves of a page), so older changes show just the time.

Blocks an agent changed since you last looked at the page get a soft highlight, and the header shows how many blocks changed. What "last looked" means is kept on this device, so a page you open for the first time is never highlighted. Choose **Clear** to remove the highlights; later agent edits highlight again. Highlights are not shown on shared page links. If you do not like a change, use [Review changes](#review-changes) to undo it block by block, or **Undo saved change** in the page menu to revert the last save as your edit. For older states, use [Version history](#version-history).

### Review changes

Agent edits apply as they happen; **Review changes** lets you go through the latest agent run afterwards and keep or undo it block by block. The last agent run is the newest saves by one session in a row; your own edits after it do not end it. A run that only changed the page's title or icon has no blocks to review, so nothing is offered. Open it from **Review changes** in the page header (shown while there is something to review), **Review agent changes…** in the page's **…** menu, or **Review agent changes** in the command palette. The menu and palette entries also reopen a finished review. Row pages have them too.

Each changed block is listed as added, changed, removed or moved to another page, with its earlier and new content. **Keep** accepts a block and **Reject** brings back its earlier content; **Keep all** and **Reject all** do the same for every block still waiting. A reject is saved as your edit, so **Undo** on a rejected block puts the agent's version back, and **Undo** on a kept block asks again. A removed block you reject comes back as a new block. Blocks you changed after the agent are marked as edited since and left alone: a reject never overwrites them, and the confirmation says how many were left. Keep is remembered on this device only, so another device asks again; when the agent edits again, the review starts over.

A review works only while version history still keeps the run's saves (7 days, 20 saves per page, and your later saves count toward the 20). When earlier edits are gone it says so, and anything older is a job for [Version history](#version-history). **Reject all** on a run of more than 100 blocks works only before you have kept or rejected any block one by one. Shared page links never show it.

### Linked from

A page that other pages mention shows **Linked from N pages** at the end of the page. Open it to see those pages and go to one. Mentions inside table cells count. Pages in the trash are left out. The count updates when you open the page or it changes. Database rows show the same line in their peek. Shared pages do not show it.

### Version history

Choose **Version history…** in the page's **…** menu or **Show version history** in the command palette, or choose the time in the **Edited by** line. Each retained version lists who saved it and when. Versions are kept for 7 days, up to 20 per page. Pick one to preview how many blocks differ from the page now and what the page held in that version.

**Restore** brings that version's blocks back as a new version, so you can undo a restore by restoring the version before it. Restoring changes blocks only; the title, icon and location stay as they are. Blocks deleted since come back as new blocks, so old links to them still show as deleted and their comment threads stay on the old block. Sub-pages, databases, and blocks that were moved to another page are not brought back, and the confirmation says how many were skipped. A version that can no longer be rebuilt is shown but cannot be restored.

### Sessions on this page

The sessions button in the page header lists the sessions that used the page: sessions where you referenced it in chat, asked about it, sent one of its comments, or where an agent edited it. Each row shows the session's title, its status (queued, working, needs input, done, failed or stopped), why it is listed and when. The button shows how many are still working. Choose a row to open the session. The list holds the most recent 50 sessions and is empty until a session has used the page.

In chat, a page reference whose page the session edited says **Edited in this session**.

### Save to page from chat

Choose **Save to page…** on an assistant message to keep its answer in Spaces with its formatting. Pick **Add to a page** and search for the page, to add the answer after its last block, or **New page**, to choose a space and a title (the first heading by default). A toast links to the saved page. An older server may take only one of the two, and then only that choice is offered, or the action is hidden when it takes neither. A single save holds up to 1,000 blocks, and longer answers are cut. If a long save fails part-way, the message says how many blocks were saved. Saved blocks are ordinary blocks: delete them, or use **Undo saved change**.

### Draft with an agent

Choose **Create → Draft with agent…**, describe what the page is for, pick a project, optionally pick the provider and model (the project default otherwise) and choose **Draft**. T2 Code creates the page, opens it, and starts a session that writes its content. Follow the work in the page's sessions button and the highlights. If starting the session fails, the empty page stays and you can try again.

## Media

Add an image, PDF or video in any of three ways: type **/** and choose **Image**, **PDF** or **Video**; paste a file or screenshot from the clipboard; or drop files onto the page. Pasting something that carries both text and a picture, such as copied spreadsheet cells, pastes the text. The block is inserted after the block you are in, or where you drop, and shows its upload progress with **Retry** and **Discard**. Up to ten files can be added at once, and other file types are refused.

To swap a file, open the block's handle menu and choose **Replace media…**. The block keeps its place and caption. Edit the caption in the page. To remove media, delete its block; the file itself is not deleted. Previews open when you ask for them; if a preview link expires, refresh it.

## Databases

A database is a set of pages, called rows, that share properties such as a status, a date or an owner. Type **/** and choose **Database** to add one inline on a page. A page that holds only a database opens as a full-page database. Every row is a page: open it to see its properties above a body you can write in. A database holds up to 25,000 rows, 100 properties and 50 views.

Hover the database title and open **…** to view the database as a full page, rename it, change its icon or layout, or hide the title. Show it again from the block's menu.

Each database has saved views. Add one to look at the same rows another way, and each view keeps its own filters, sorts, grouping and visible properties.

Views appear as tabs above the database; when they do not fit, **N more…** lists the rest with a search box, and you can drag views to reorder them. Use **+** to add a view or a new data source. Each view's **View settings** (the sliders icon) holds its layout, visible properties, filter, sort, group, sub-items, load limit and how pages open, and lets you copy a link to the view, duplicate or delete it. The double-chevron button hides the tabs and toolbar for you only.

- **Table** is a grid for editing many rows at once.
- **Board** groups rows into columns, such as status, and is the one to use for workflow. New boards tint columns grouped by a select or status with its colors; turn this on or off with **Color columns** in **View settings → Layout**.
- **List** is a compact line per row.
- **Gallery** shows cards, with a cover or a property as the preview.
- **Calendar** places rows on a date property. A range shows up to 500 items.
- **Timeline** draws rows as bars from a start to an end date.
- **Chart** draws rows as a bar, horizontal bar, line or donut chart. Its X axis is a property to group by, and its Y axis counts rows or sums, averages or takes the median, minimum or maximum of a number property. Click a bar or slice to see its rows. **View as table** shows the numbers as a table. A chart shows up to 50 groups.
- **Form** collects answers into new rows. Each question is a property of the database, with its own label, description and required setting. Choose **Preview** to fill it in yourself.
- **Feed** shows rows as a stream of cards with their properties and the first blocks of each row's page. Choose how many blocks in **View settings → Layout**.

Views can filter, sort, group and sub-group, and show a calculation (count, sum, average and so on) in a column footer or group header.

### Properties

Properties are text, number, select, multi-select, status, date, checkbox, URL, email, phone, files, relation, rollup, formula, created time, last edited time, unique ID and Run agent. Deleted properties can be restored. In a select, multi-select or status cell, type to find an option or create one; open **…** beside an option to rename it, change its color or delete it, and drag options to reorder them.

- **Relation** links rows to rows of another database. Choose the database, whether a row links to one page or has no limit, and whether to show the link on the other database too. The target database cannot be changed afterwards.
- **Rollup** summarizes a property of the related rows, for example the sum of their estimates or the earliest date. A rollup cannot read another rollup.
- **Formula** calculates a value from the row's other properties. `prop("Price") * prop("Quantity")` multiplies two numbers, and `dateBetween(prop("Due"), today(), "days")` counts the days from today to the due date. Formulas can chain calls with a dot, name values with `let`, branch with `if` and `ifs`, and work on lists with `current` and `index`. A formula can read properties one relation away; to reach further, add a formula or rollup on the related database. While you type, the editor explains errors and offers completions. Regular expressions in formulas have no lookahead, backreferences or group modifiers.

- **Run agent** is a button with no value. Set its label (up to 40 characters) and a prompt (up to 2,000) in the property's settings. Clicking it on a row asks you which session or project to use (remembered on this device) and starts an agent with the prompt, the row's properties and its body. A status chip next to the button shows its progress and opens the session, for runs from the last 30 days. Nothing runs automatically, a template row cannot run it, and shared links show neither the button nor its prompt. Review what the agent changed with [Review changes](#review-changes) on the row page. Removing the property removes the button, and restoring the property brings it back.

### Linked views, sub-items and templates

Choose **Linked view of database** from the **/** menu to show an existing database somewhere else. It shows the same rows, and each linked view keeps its own filters, sorts and layout.

While the original database is in the trash, a linked view shows a message instead of rows until you restore it. A database whose block was removed keeps its rows for 30 days and comes back if you undo the removal (editor undo or **Undo saved change**) in that time. Emptying its page from the trash cannot be undone. After 30 days its rows are removed permanently. A database whose page is in the trash is kept until the trash is emptied.

Sub-items let rows have child rows of the same database. Turn them on in a table or list view's **View settings**, then show them in a hierarchy or as plain rows.

Templates pre-fill new rows. Use **New template** in the new-row menu, edit it like any row, and set one as the default. A row made from a template copies its icon, properties and body, but not its title.

### Good to know

- Formulas that use `now()` or `today()` are for display. They cannot be filtered, sorted, grouped or used in a rollup, and they do not appear on shared links.
- Empty values stay empty through arithmetic.
- Dates without a time zone, and `formatDate`, use the time zone of the machine running T2 Code.
- Numbers you type on the web follow your browser's regional format, so `1,5` is one and a half where commas mark decimals.
- Nested sub-items hide children that do not match the filter, and are off while grouping or searching.
- After a large change, calculated values fill in over a few seconds.

Agents can read and edit databases, and add Run agent buttons, through the same Spaces access as pages. Refer to properties by their names when you ask. An open database shows edits made by other people, other devices and agents as they happen, without a refresh.

## Duplicate pages and templates

Choose **Duplicate** in a page's **…** menu, a sidebar row's **…** menu or a library row's **…** menu to copy a page and its sub-pages, or **Duplicate without sub-pages** to copy just the page. The copy is titled with "(copy)" added, sits right after the original and opens when done. It is an ordinary page: trash it like any other.

- Databases on the page become linked views of the original database; rows are not copied.
- Comments, favorites, shares, form links, the template mark and the link to a Google Doc are not copied.
- A copy is made from the saved page. The page's own menu saves open edits first; a sidebar or library **Duplicate** does not, so wait for the page to finish saving.
- Blocks that cannot be copied, such as a synced reference whose original was deleted, are skipped without a notice, so check the copy.
- A copy can include up to 25 pages and 1,000 blocks. A larger page is refused before anything is created.
- A page that is a database row cannot be duplicated.

Start a new page from a template with **Create → From template…**. **Starters** are Meeting notes, Project brief, Decision log and Runbook. **Your templates** are pages you marked with **Mark as template** in the page menu; starting from one copies it with its sub-pages. Choose **Remove from templates** to unmark a page; the page itself stays. Trashing a template removes it from the list until you restore it. Agents can duplicate a page, including a template, with the Spaces duplicate tool.

## Pages: move, trash and restore

The page header shows the breadcrumb, who last edited and **Review changes** (see [Work with agents](#work-with-agents)), the sessions button, the comment count, **Share**, a star and one **…** menu. The menu holds **Duplicate**, **Duplicate without sub-pages**, **Move to…**, **Add sub-page**, **Copy link**, **Share…**, **Mark as template**, **Ask agent…**, **Copy as Markdown**, **Export as Markdown**, **Full width**, **Version history…**, **Review agent changes…**, **Undo saved change** and **Redo saved change** for the last saved edit, **Open beside chat**, **Move to trash** and **View trash**. Block actions live in each block's handle menu.

Star a page to add it to **Favorites** in the sidebar. Favorites and recents are shared by devices connected to the same environment. **Full width** removes the page's side margins, which helps with wide code or tables; it applies to that page on this device only.

- **Move to…** opens a picker where you can search, open a page to browse inside it, or choose a space's top level. A toast confirms the move and offers **Undo**.
- **Move to trash** takes you to the parent page, and a toast offers **Undo**. **View trash** lists trashed pages with **Restore** and **Delete permanently**. Permanent deletion asks you to confirm and cannot be undone.
- If a page change didn't finish, a note under the header offers **Finish it** or **Dismiss**.

After opening a saved chat, visit a page and choose **Open beside chat** to keep the page in a panel. Both views share the same draft. Threads returns to your previous chat. Page links can include a block target in the URL query. An already loaded target is selected without replacing the shared draft. For a block further down a long page, choose **Load more**; the app does not scan the page to find it. The page location shows its current space and parent pages.

Turning Spaces off keeps its data. Reading pages requires the destination environment's read permission; changing the setting requires permission to change its settings.

## Google Drive

Bring files from Google Drive into Spaces. A Google Doc can stay in sync with its page in both directions; PDFs, images and videos are copied once. This is experimental, and works through a Google app that you create, so T2 Code gets access only to the files you pick.

### Set it up

1. Turn on **Spaces**, then **Google Drive**, in **Settings → Labs**. If the switch is unavailable, update the environment.
2. In the [Google Cloud console](https://console.cloud.google.com/), create a project and enable the **Google Drive API**, **Google Docs API** and **Google Picker API**.
3. Set up the project's OAuth consent screen and publish the app. While it stays in **Testing**, Google ends your sign-in after 7 days and sync pauses until you sign in again.
4. Create an OAuth client of type **Desktop app**.
5. Enter its client ID and secret under **Google Drive** in Labs and choose **Save Google app**.

Each environment keeps its own Google app and accounts, and never shows the client secret again. Adding or removing the app, and connecting or disconnecting accounts, need permission to manage providers on your connection. Without it, you can import and reconnect only with accounts that are already connected.

### Import files

Choose **Import from Google Drive…** from the **Create** menu or the command palette. Leave **Keep Google Docs in sync** on to link each Doc to its page, or turn it off for a one-time copy. The dialog says which space and environment the files go to. Choose **Choose files**, then **Open Google**, sign in and pick up to 100 files. Each file becomes a page, and the results list says why any file was skipped or failed.

Google sends your browser back to the machine that runs T2 Code. If you are on another computer, that page does not load: copy its whole address from the browser, paste it into the import dialog and choose **Continue**.

You can pick Google Docs, PDFs (up to 25 MiB), PNG, JPEG, GIF and WebP images (up to 10 MiB), and MP4 and WebM videos (up to 50 MiB). With **Keep Google Docs in sync** on, a Doc that is already linked is not imported a second time. With it off, you get a separate copy that does not sync. If the linked page is in Trash, the Doc is imported as a new page and the trashed one stops syncing.

### What syncs

These sync both ways: paragraphs, headings 1 to 3, bulleted, numbered and to-do lists, simple tables, links to web and email addresses, bold, italic and strikethrough.

- Images and dividers go from the Doc to the page only. One you add in Spaces stays on the page, and removing a Doc image from the page leaves it in the Doc. Removing a divider on either side removes it from both.
- To-do ticks and a table's header row setting are not synced.
- Page titles and icons are not synced.
- Quotes, callouts, code, toggles, tabs, columns, synced blocks, databases, sub-pages, bookmarks and media stay on the page. On web and desktop, blocks that are only on the page are marked **Not synced with the Google Doc**, and the sync menu says how many there are. Turning a synced line into one of these, or moving it into one, removes it from the Doc.
- Text, headings, tables and dividers indented under a list item are marked the same way. One that was already synced keeps its old line in the Doc until someone changes that line there, which then arrives on the page as a new block.
- Comments, suggestions, fonts, colors, headers, footers and anything else Spaces cannot show stay in the Doc. Tables with merged cells or images, and very large tables, are not brought in. If a synced table or paragraph becomes one of these in the Doc, it stops syncing and is marked **Not synced with the Google Doc**.
- A line holding something Spaces cannot edit, such as a smart chip, a link to a heading, bookmark or tab, or a pending suggestion, is never written to the Doc. People, dates and links to Google files show as text. If you change it in Spaces, the conflict offers only **Keep Google**. The same goes for a Doc image or divider you replaced on the page.
- Rewriting or moving a paragraph can lose special styling, or where a Google comment is attached, inside that paragraph. Moving a checklist item unticks it in the Doc.
- A table is never moved in the Doc: when you drag one, or drag text past one, the text moves instead. A table dragged past another table, a divider, an image or a line that cannot be written goes back.
- A sub-item added to a list with custom numbering or bullets can start a list of its own in the Doc.

A page edit is sent about 10 seconds after you stop typing. Doc edits arrive within about half a minute while the page is open on web or desktop, and about five minutes otherwise. Opening the page there or choosing **Sync now** checks at once. Opening it on mobile does not. Sync runs only while T2 Code is running on that environment. Synced changes show as **Google Drive** in **Edited by** and version history.

If you can only view a Doc, its changes still reach the page. Once you change synced text on the page, sync pauses.

### Conflicts and pauses

The page header shows whether a linked page is **Synced**, **Syncing**, in **Conflict**, **Paused** or needs you to **Reconnect**. Its menu has **Sync now**, **Pause**, **Resume**, **Open in Drive** and **Stop syncing**.

If the same paragraph, list item or table changed on both sides, or was changed on one and deleted on the other, it stops syncing and both versions are kept. Choose **Resolve conflicts…** and then **Keep Spaces** or **Keep Google**. **Keep Spaces** is missing where T2 Code cannot change that part of the Doc. The rest of the page keeps syncing. While sync is paused or needs you to reconnect, your choice applies after you resume or reconnect.

Sync also pauses when:

- it would delete more than half of the synced content; **Resume** checks again, and asks you to confirm if it still would,
- the Doc is in the Drive trash or you lose access to it,
- the page is in Trash (restoring it resumes sync), or
- syncing keeps failing.

Pausing never deletes the page or the Doc. After fixing the cause, choose **Resume**. **Stop syncing** ends the link and leaves both as they are.

If the header shows **Reconnect**, or the account was disconnected, choose **Reconnect…** in the sync menu and sign in to the same account. A disconnected account can only be connected again with permission to manage providers.

### Disconnect and turn off

**Disconnect**, beside an account in Labs, revokes T2 Code's access and pauses that account's pages. To bring them back, choose **Reconnect…** in a linked page's sync menu, or **Import from Google Drive…**, and sign in to the same account again.

Google revokes access for your whole Google app, so disconnecting also signs that account out of every other environment that uses the same app (or another app from the same Google Cloud project). Their linked pages ask you to **Reconnect**.

**Remove Google app** stops sync until you add an app again; until then, the sync menu of a linked page offers **Open Labs settings** if your connection has permission to manage providers. Turning **Google Drive** off stops sync and hides it; your pages and links are kept, and sync resumes when you turn it on.

### Shared links and mobile

A [shared page link](#share-a-page) shows the page's current content, including changes synced from Google. Anyone with the link can read them.

The mobile app has no import or sync controls. Edits you make there to a linked page still sync, because the environment does it. Use web or desktop to import, resolve conflicts or reconnect.

## Share a page

Share a page and its sub-pages with someone who has no T2 Code account. Page links are a beta, and they need [T2 Connect](./remote-access.md) linked on the machine that runs T2 Code.

1. On that machine, turn on **Settings → Labs → Page links**.
2. Choose **Share…** in the page's **…** menu, or **Share page** in the command palette. On mobile, choose **Share** on the page.
3. Copy the link, or send it from the share sheet on mobile.

Anyone with the link can read the page and all its sub-pages, read-only, without signing in. Nothing above or beside the page is reachable. Viewers see the page as it was when they opened it and reload to see changes. A **Shared** button on the page shows the link again. Use **Create new link** to replace it, or **Stop sharing** to end it.

Tables, columns, bookmarks and tables of contents appear on shared pages read-only, and bookmarks show only what they already hold. Linked from and Version history never appear on them.

Databases on a shared page appear read-only. Viewers can switch between the views saved on the page and open a row to read it, but they cannot search, filter or edit. Each view shows 50 rows at a time and only the properties it displays, up to 500 rows per view. Board columns show 10 rows at a time and stop at 200 rows each, so a board can show more than 500 in total. Calendars and timelines show as a month list. Sub-pages and databases inside an opened row are not shown. To keep rows off a link, filter them out in every view on the page; hiding a board column is not enough. A relation column shows the titles of related rows even when the view's filter excludes them, so hide the column to keep those titles off the link. Rollup and formula columns show their result as calculated from all related rows, including ones the filter excludes, and a formula can use properties the view hides, so hide those columns too when the values are private. Formulas that use `now()` or `today()` do not appear. A linked view appears only when its original database is also inside the shared page.

To collect answers from people without an account, add a form view, open **Share form** in it and choose **Create form link**, then send the link. A form link opens only that form: respondents see its questions and can submit, but cannot see the page, its other views or any responses. Each submission adds a row, and each form link accepts a few responses a minute. **Create new form link** ends the old link and gives you a new one; **Stop form link** ends it. A form link stops under the same conditions as page links, below.

Separately, **Accept responses** in the page's **Share…** lets people with the page link fill in the forms shown on the shared page. That link can already read the page, and responses stay off it only when no other view of that database is on the shared page, for example when the form is the only view on its block. **Stop sharing** ends those responses. Servers that predate form links keep that page-link behavior only. Charts appear on shared pages, and feeds show cards without the page preview.

A link stops working when:

- you stop sharing or create a new link,
- seven days pass,
- the shared page is moved to trash or deleted,
- **Page links** is turned off, or
- the machine's T2 Connect address changes.

A database stops showing when its original is moved to the trash. The machine must stay online for viewers to open the link. Images, PDFs and videos on the shared pages are visible to viewers, so share only what you are comfortable showing.

## Use a page or block in chat

On web and desktop, type `@` and search for a page or block in the chat's environment.
Spaces results appear alongside files and threads. Search reads one window at a time;
use **More Spaces results** to continue, including after an empty window. If the index
is building, retry when it is ready.

A Page reference includes its own blocks. A Block reference includes that block's
subtree. Child pages are excluded by default. Turn **Include child pages** on in the
picker for the next selection, or change the selected reference's checkbox above the
composer before sending. The picker returns to off after a selection. These choices
are saved with your draft. To change the scope of a copied sent snapshot, remove it
and select its source again.

Content is captured when you send, using the environment's current read access.
The message keeps that text excerpt and the source revisions; later page edits do
not change the sent snapshot. Opening its chip visits the current source, which may
have moved or merged. If Spaces is disabled, disconnected, denied or the source is
no longer available, the stored snapshot remains, but its current-source link is
unavailable. A new send recaptures current content; it stops and keeps the draft if
a referenced source cannot be captured.

A message can reference at most eight Spaces selections. Each snapshot includes at
most eight source pages and 100 block IDs, with additional text and traversal limits.
Large or deep selections can be shortened, including with child pages enabled; the
chip's details say when its stored snapshot was shortened. Select a smaller page or
subtree when the omitted content matters. Media contributes its caption and type,
not file bytes. Snapshots do not keep deleted source pages or media available.

On mobile, type `@`, choose **Page…** or **Block…**, then type your search words.
Use **Next results** to continue bounded windows, including empty ones. Child pages
start off; change **Include child pages** before selecting, or tap a retained draft
chip to change its scope. Tap a draft or sent chip for snapshot details and **Open
current source**. Unloaded blocks still require manual First/Next page browsing.
Selection requires a current connection with read access, inline context and Spaces
capture support. Unsupported or ambiguous pasted references are refused before insertion.

See [prompt recovery](./composer.md#prompt-stash) for web/desktop local storage,
attachment and retry limits, and [outside agents](./outside-agents.md#spaces) for MCP access.

## On mobile

On mobile, open **Spaces** from the thread list, Settings, or the command palette, then choose an environment. Enable it from that environment’s Settings page. Use **First** and **Next** to browse windows, including an empty window that offers a continuation. Open child pages from the page or library.

Tabs show as a switcher at the top of each tab group, and synced blocks show their original content. Both are read-only on mobile. Tables, columns, bookmarks and tables of contents are shown on mobile too: columns stack, tapping a heading in the table of contents scrolls to it, and tapping a bookmark opens its link. **Linked from** shows on an open page, and **Version history** lists a page's versions with a preview. Restoring a whole version is not available on mobile, but **Review changes** can reject an agent's edits block by block. Open pages update when they change elsewhere.

Databases open on mobile in every view type, drawn as lists and cards suited to a phone. Calendars and timelines show as a month agenda, and **Open database** on a page's database shows the full list. Charts and feeds are read-only on mobile. Forms can be filled in and submitted. Views apply as saved on desktop; change filters, sorting, layout, properties, formulas, relations and templates there. Open a row to read it, press its **Run agent** button (buttons are set up on desktop), and edit its title, text, number, checkbox, select, multi-select, status, date, URL, email and phone values, add options to a select, multi-select or status there, and use **New row** to add one. A database title you hid on desktop stays hidden. Cell changes save right away and are not kept as a draft; if one cannot be sent, retry or discard it. Dates are entered as YYYY-MM-DD; dates with a time and formatted text are edited on desktop. Long views stop at 500 rows, or 200 per group, and point you to desktop for the rest.

Choose **Duplicate page** on an open page to copy it with or without its sub-pages, and **From template** when creating a page to start from a starter or one of your templates. Session mentions in text show as chips that open the session.

Work with agents from a mobile page too. **Ask agent** asks about the block you are editing, or the whole page, with the same quick actions and remembered session as on desktop; it has no **Keep as comment**, because comments cannot be started on mobile. The page shows who last edited (tap an agent's name to open its session) and how many blocks agents changed, tinted in the page with **Clear** to dismiss. **Review changes** opens the latest agent run with **Keep** and **Reject** per block and for all, as on desktop, and reads **Review again** once you have finished it so a reject can still be undone; **Reject** waits until your unsaved edits are saved. A sessions button lists the sessions that used the page. **Copy as Markdown** and **Share as Markdown** send the page's text out, and **Paste as blocks** adds the Markdown on your clipboard to the end of a page. Choose **Save to page** on an assistant message to keep an answer in a page or a new page, and **Draft with agent** next to the template entry to have an agent write a new page. Both **Ask agent** (for a new session) and **Draft with agent** let you choose the provider and model. These need a server that supports them and, for changes, permission to operate.

Read comments, reply, resolve or reopen them, and send a comment to a session. Highlights for commented text are not shown on mobile; the quoted text appears in the comment.

Search the selected mobile environment by typing; results update as you type, and the last word matches as a prefix once it has two characters. **Next results** loads another window, and an empty window with a continuation is not the end. If the index is building, retry explicitly. Search titles and snippets belong to that result window; select a result, then **Open current source** to resolve its current title and location. Child-page and mention links select a current-source action too, using the destination environment’s read permission. Deleted, trashed and unavailable references stay explicit. Finish the active input before opening a source; retained page drafts are kept. A linked block outside the loaded window requires manual First/Next browsing. **Reveal loaded block** attempts to show an already loaded row; it does not search other windows.

With operate permission, create or rename a space and create root pages from the mobile library. Rename a page after opening it. Finish any local edits before creating a child page or moving a page. Child creation requires a complete parent body. **Move page** checks its current position, then lets you choose a destination space and root position, or browse child pages and choose a position inside a complete page body or list. Partial bodies and some large hierarchies are unavailable here. **Undo last action** and **Redo last action** require a proven current inverse; they restore logical placement, not retired marker links or historical positions.

On an environment that supports block moves, choose **Move blocks / subtrees** from an open page. Select contiguous roots in one container; their descendants move with them. Prove the selection, then choose a destination page body or list and confirm its position. The source and destination must fit complete loaded windows. Resolve affected drafts first. Content and IDs stay intact; mixed or noncontiguous origins are unavailable on mobile.

Use **Move page to Trash** on an open page, or **Trash and restore** to browse recovery windows. Inspect the selected pages and their current placement before confirming a restore. Independently trashed batches stay separate. Visibility Undo is available only when its current batch and ownership can be proven. To permanently delete a trashed subtree, choose **Inspect permanent deletion…**, review its named pages, type **DELETE**, then confirm the irreversible action. Permanent deletion includes independent batches within the inspected subtree and has no Undo. If an operation’s outcome is uncertain, use **Recover exact operation** before making another library change. If that operation prevented a page from opening, choose **Retry opening page** after recovery finishes. Clearing connection caches keeps this recovery state.

With a current app and environment and permission to operate, choose **Edit text** on a supported paragraph, heading, quote, or list item. Select text and use **Bold**, **Italic**, or **Inline code**; a mixed selection applies that mark to the whole selection. At a caret, the mark applies to subsequent typing. Existing links are preserved. **Undo input** and **Redo input** affect only the focused native input. **Done editing** retains the draft locally and lets you scroll or choose another block; **Save** sends it. To-dos also have **Toggle to-do**. Code, callouts, unsupported marks, and future/rest content stay read-only with **Copy original block** available. On a complete page, **Add block at page end** offers a paragraph, heading level 1–3, bulleted or numbered item, to-do or divider. Use **Edit text** on a new text block, then **Done editing** and **Save**. **Delete core block** confirms removal of a supported leaf or fully loaded supported list subtree from the draft; Save commits it. Finish active input first. Partial windows, unsupported descendants and child-page markers cannot be deleted this way. After saving, use **First / refresh** before another add/delete operation. Link authoring, changing an existing heading’s level, split/join shortcuts and other formatting remain unavailable on mobile.

After saving, **Undo saved content** or **Redo saved content** can compensate the last supported text, mark, or to-do replacement when its current content and revision still match. Finish the active input and save or resolve other drafts first. These controls are separate from native input history and structural placement/visibility Undo. A failed local write keeps the attempted compensation; retry local storage and use **Save** or **Retry exact save** to resolve it. An unknown receipt stays uncertain and retains its draft.

A draft with an uncertain save or a newer saved revision shows its status and keeps its local content. **Retry exact save** checks the previous outcome; a pending save must be resolved before discarding. Finish composition or recover a rejected input before leaving its editor. If you confirm **Discard unpublished input**, the retained page draft stays. **Discard local draft** replaces the loaded draft with current saved content after confirmation. Clearing connection caches leaves page drafts on the device. Older environments keep page text read-only. Connections without operate permission remain read-only.

For supported image blocks, choose **Open image** to view one image at a time. **Refresh image URL** renews an expired or failed signed read; **Save / share original** prepares the original for the device’s share sheet. Close another Spaces image before opening a second. Image viewing requires the destination environment’s read permission and assets support. Finish active input first. Camera/photo imports and conversion remain unavailable in mobile Spaces.

For PDF or video blocks, choose **Open pdf** or **Open video**. One PDF or video can be open across Spaces views. **Renew source / retain position** obtains a fresh signed read and restores the last reported PDF page or video seek/play intent. PDF preview downloads a temporary complete file (up to 25 MiB and 2,000 pages); it is not range streaming. Video is limited to 50 MiB. Close the viewer if another source is waiting for cleanup. **Save / share original** remains available when viewing fails.

To add an original file, finish active input and choose **Choose image file**, **Choose PDF file** or **Choose video file**, then **Upload original**. On a complete page, insert it at page end and use **Save / retry exact page save**. Files are retained unchanged locally before uploading: PNG/JPEG/GIF/WebP up to 10 MiB, PDF up to 25 MiB, MP4/WebM up to 50 MiB. Two original slots share a 75 MiB total across Spaces pages. **Recover upload status** checks an uncertain upload; **Release local original** removes its file only when its upload and page-draft ownership can be resolved. A lost first grant without a retained upload handle can remain unresolved after restart; its original is kept. Clearing connection caches keeps retained originals.
