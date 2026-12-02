# Notes

Use notes to capture an idea or a to-do and come back to it when you're ready to start a thread.
On web and desktop, choose **Notes** in the sidebar footer or **Open notes** in the command
palette. Choose **New note** in the palette to capture a note from anywhere. These entries appear
when a connected environment supports issues. Notes have their own page and no longer appear in
**Issues**.

## Capture a note

Press `Alt+N` on Windows or Linux, or `⌥N` on macOS, to open **New note**. The shortcut works
from the composer too, as long as a terminal doesn't have focus. You can also choose **New note**
on the Notes page.

A title is the only required field. You can write a body in Markdown, change the **Repository**
from your project's default, or use **Labels** to choose or add labels. The note is saved in your
current project's environment. If you aren't in a project, RuCode uses the first connected
environment that supports issues and has a project.

Paste or drop images into the note, or use the **Attach files** paperclip to pick files. You can
attach up to 20 files per note. Folders can't be attached. Choose **Save** or press
`Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux. Pressing `Enter` in the title
leaves the note open. The toast reads **Note saved**. If you close a note with unsaved content,
RuCode asks **Discard this note?**

## Work through your daily list

The Notes page shows up to 200 of the newest notes per environment, one note per row. The list
groups notes by the day you created them, newest day first. You'll see **Today**, **Yesterday**,
then the weekday and date for earlier notes. Within each day, the list groups open notes by
repository, with **No repository** for notes without one.

- **Add the next note.** **Add to today…** appears under each of today's repository groups that
  already has an open note. Type a title and press `Enter` to add a note in that group with an
  empty body. Press `Esc` to clear what you typed.
- **Finish or reopen a note.** Choose **Mark done** on its row. The **Marked 1 note done** or
  **Marked N notes done** toast offers **Undo**, which puts each note back in its previous state.
  Each day with finished notes has its own collapsed **Done · N** row. Expand it and choose
  **Reopen** to move a note back to **Open**.
- **Act on several notes.** Only open notes, including **In progress**, have checkboxes.
  When you select them, **N selected** appears with **Start a thread**, **Mark done**, and
  **Clear selection**. Starting a thread adds one checklist line and one note chip per selected
  note to the new draft. Choose notes from one machine to start a thread together.
- **Find where a note was used.** Rows show an image count for attachments and
  **In thread: {title}** when there is a thread link to show. You can drag a note from the list
  onto the composer.

## Edit a note

Select a note to edit it in place. The editor beside the list is hidden in narrow windows.
Your edits save automatically. Look for **Edited {time}** and **Saving…**, **Saved**, or
**Not saved**. Use the state menu to choose **Open**, **In progress**, or **Done**. For a done
note, choose **Reopen** to make it **Open** again. You can paste or drop images into the editor.

A note with an empty title or a title that is just its generated key appears as **Untitled note**.
If you clear an existing title, you'll see **A note needs a title.** If a note has been deleted
or moved out of the notes folder, you'll see **This note is gone**.

Choose **Attach to current thread** to add the note to the composer in the most recent eligible
thread in that environment, using your sidebar sort order. Settled, snoozed, and archived
threads are skipped. The toast reads **Added to composer in {thread}** and offers **Open thread**.
If there is no eligible thread, you'll see **No thread to attach to in this environment**. Choose
**Start thread** to open a new draft with the note attached.

## Attach notes to a message

In a project whose environment supports issues, choose **Note…** from the composer paperclip
menu or press `Alt+Shift+N` on Windows or Linux or `⌥⇧N` on macOS. The shortcut works when
a terminal doesn't have focus.

The picker shows only the current project's open notes, including **In progress**. Today's notes
appear under **Today · {repository}**, or **Today** if there is no repository. Older notes appear
under **Earlier**. Type in **Search notes** to find titles containing every word you type.

- Use the arrow keys to move and `Tab` or a click to select or deselect a note.
- Press `Enter` or choose **Attach N notes** to attach your selection. If you haven't selected
  any, this attaches the highlighted note.
- Press `Esc` or click outside to close the picker. **No open notes** offers **New note**.
  **No notes match** means your search found no matching titles.

You can also type `@` in the composer. A bare `@` offers up to five of today's open notes
under **Notes**, alongside the other `@` suggestions. Type part of a title to see up to five
matches from the current project. Every typed word must occur in the title. Open notes come first,
followed by done notes, with the most recently edited first in each set. When you continue a
matching query across spaces, the menu shows only notes once you start a second word. It closes
when there are no matches. If you leave `@word` as typed, without a `/`, `\`, or `.`, it stays
plain text. An explicit path such as `@./path` becomes a file chip.

Hover over or focus a note chip in the composer to see the note's current state, repository,
excerpt, and images. Choose **Open note** to edit it. Images from attached notes also appear as
thumbnails in the composer.

The message carries the note's text and files as they are when you send. You can keep editing the
note up to that point. The message includes only the beginning of a very long note, and the agent
can read the rest. The message and its notes' files count toward the same
[attachment limit](./composer.md#attach-files).

Send notes from a thread on the same machine. You can't attach notes when starting a side chat,
editing an already queued message, or sending to multiple models. A message you queue with a
note keeps it. Stashed notes can't go in an answer. Restore the stashed prompt after you answer
the agent's question.

## Find notes after sending

A note links to its thread when you send a message carrying it. Attaching a note to a draft leaves
it unlinked. If the message sends but a note fails to link, RuCode warns you.

On web and desktop, hover over a note chip in a sent message to see the **As sent at {time}**
preview. Choose **Open note** to see the current note. In thread details, the **Notes** group
shows a count and lets you open each linked note, separately from **Issues**.

On your phone, you can see note chips on sent messages. The Notes page and hover previews are
available on web and desktop.

## Finish linked notes when you settle a thread

Settling a thread marks its linked notes **Done** whether you settle from the sidebar, the
command palette, your phone, or through an agent. Automatic settlement leaves notes alone,
including settlement after the default seven days of inactivity or when a linked pull request
merges or closes. Un-settling a thread on its own leaves its notes in their current states.

On web and desktop, the sidebar footer shows a notice for about five seconds. When notes are
counted, it reads **Settled · N notes marked done** for one thread. Choose the undo action,
shown as your shortcut followed by **to undo**, or as **Undo** when no key is assigned. You can
also press `⌘Z` on macOS or `Ctrl+Z` on Windows and Linux by default. Undo un-settles the
thread first, then restores each counted note to its previous state, such as **In progress**.
Only notes the app could read as open within about two seconds before settling count toward the
notice and can be restored.

Settling from your phone also shows Undo for about five seconds, but it only un-settles the
thread; the notes stay done. Settling through an agent marks the notes done and offers no Undo.

## Choose the notes folder

Notes are Markdown files on the environment's machine, with their attachments kept alongside
them. By default, they live in the `notes` folder in the RuCode home. To change the folder for an
environment, go to **Settings → Source control & issues → Issue trackers**. If the Notes page
is empty or can't load the folder, choose **Change in Settings** to get there. Enter the folder
in the **Notes** row and choose **Save**. Choose **Use default** to switch back.

Use an absolute folder path or start with `~` (for example, `~/notes`) to use the environment's
home folder. The folder can't be the root of a drive or filesystem. RuCode reads the folder
setting each time you use notes, so changes take effect without a restart. To share notes
between environments, point each environment at its own copy of a folder you sync yourself.
