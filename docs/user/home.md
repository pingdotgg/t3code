# Home

Home is an agent that works across all of your projects and every machine it
can reach. Ask it to start threads, check on them, answer
their questions, approve their requests, rename, settle, snooze or archive them.

When one Home holds too much, create a group: another Home for one area of
work, such as automations or a release. Each group has its own thread, notes,
instructions and watched threads.

## Start Home

Home runs in the desktop app, or on an always-on server you start with
`T3CODE_HOME_ENABLED=true`. Open **Settings → Home**, choose a model and turn it on. On
a server, any app connected to it shows Home's settings, the web app included.
Home then sits at the top of the sidebar. Open it from there, from the command
palette, or with its keyboard shortcut.

Home always runs in full access. It can approve requests in your other threads,
so choose a model you trust with that.

The mobile app has no Home entry yet. Threads that Home starts show there as
normal threads.

## Groups

To create a group, open **Settings → Home → New group**, or choose **New group**
in the command palette. Give it a name, say what it owns, and pick a model. The
group starts at once and gets its own row in the sidebar.

- To hand a thread to a group, right-click the thread and choose **Hand to Home
  group**. The group then hears when that thread finishes, fails or asks
  something. **Remove from Home group** stops that.
- A group can reach every machine and project, like Home. It works on the
  threads it started or was given, and leaves other threads alone unless you ask.
- Turning a group off stops it and drops the threads it was watching. Turn it on
  again from **Settings → Home**.
- **Remove** forgets the group. Its folder, notes and chats stay: create a group
  with the same name to get them back.

## What Home does on its own

- Threads Home starts are normal threads in your sidebar. You can open and steer
  them yourself.
- Home links every thread it mentions. Click a link to open that thread, on any
  of your machines.
- Home hears about the threads it started when they finish, fail, ask a question
  or need an approval. T3 Code does not notify you about those threads; Home
  tells you what matters in its own thread.
- Home leaves the threads you started alone. Ask it to watch a thread, or every
  thread, when you want it to step in.
- Home cannot delete threads or projects.

Groups do all of this too. Each group hears only about its own threads.

## Other machines

In the desktop app, Home reaches your other machines through the app's own
connections. Keep the app running: on macOS, closing the window keeps Home
connected until you quit.

On a server, Home reaches the machines that server is linked to. Turn on
**Settings → Labs → Linked environments** there and link each machine with full
access.

If the desktop app also connects to machines Home must never act on, such as a
personal machine beside work ones, set `T3CODE_HOME_RELAY_ALLOWED_ENVIRONMENTS`
where Home's server starts: the desktop app's environment, or the server's. List
the ids of the environments Home may reach through the app, separated by commas;
ask Home to list its environments to see their ids. Set it empty to reach none
through the app. Machines the server is linked to stay reachable either way.

## Instructions and fresh starts

**Settings → Home → Instructions** opens a Home's `AGENTS.md`. Add standing
instructions below T3 Code's section. A group's file starts with what you said it
owns, and you can edit that too. Each Home can also keep notes in its folder.

**Start fresh** gives a Home a new thread with the same model. The old thread
stays in your history, and its notes and instructions carry over.

Turning a Home off stops it from acting. Its thread stays in your history.
