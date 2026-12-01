# Notes

A note is a quick thing to jot down now and act on later: an idea, a bug, a to-do. Each note is a
Markdown file in a folder on the environment, with its images and files kept beside it. Notes
appear in **Issues** as a **Notes** source, next to your Linear, Jira and repository issues, so you
can filter, search and open them the same way.

Notes are on web and desktop. They are not on the phone yet.

## Choose the notes folder

By default notes live in `notes` inside the RuCode home on that environment. To keep them somewhere
else, open **Settings → Source control → Issue trackers**, enter a folder in **Notes**, and choose
**Save**. Choose **Use default** to go back. The folder must be an absolute path, or start with `~`.

The folder is set per environment. To use the same notes from several environments, point each one
at the same folder and keep that folder in sync yourself, for example with a synced drive or a Git
repository. RuCode reads the folder fresh each time, so a note you edit in your editor or that your
sync tool brings in shows up without a restart. It does not sync anything itself.

## Capture a note

Press `Cmd/Ctrl+Alt+K` (not while a terminal has focus), or run **New note** from the command palette. Give it a title, which is
required, and write the note in Markdown. Optionally set a repository (`owner/name`) and labels.
Paste or drop images and files into the note, or choose **Add files**; a note can have up to 20
files, and folders can't be attached. Choose **Save note** to finish.

The note is saved on the environment of your current thread's project, or on the first connected
environment that supports notes when you aren't in a project. Notes need at least one such
environment connected.

Run **Open notes** from the command palette to jump to the list.

## Track a note

A note is **Open**, **In progress** or **Done**. Open a note in **Issues** and change its state from
the state menu. A Done note offers **Reopen**, which sends it back to Open.

## Use notes in threads

- **Attach to a message**: Drag a note from the list onto the composer, or type `@` and part of its
  title. The message carries the note's text and files as they are when you send, not as they were
  when you attached it, so you can keep editing until then. A very long note is cut short in the
  message, and the agent can read the rest on its own.
- **Start a thread from several notes**: Tick the notes in the list and choose **Start a thread with
  these**. The new thread opens with one checklist line per note and each note attached.

Some places can't take notes yet: side chats, a queued message, a send to several models at once,
and an answer to an agent's question. RuCode says so and asks you to remove the notes. A note on
another machine can only be sent from a thread on that machine. A message and its notes' files
together can't exceed the attachment file limit.
