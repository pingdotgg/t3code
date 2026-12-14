# Home

Home is an agent that works across all of your projects and every machine it
can reach. Ask it to start threads, check on them, answer
their questions, approve their requests, rename, settle, snooze or archive them.

## Start Home

Home runs in the desktop app, or on an always-on server you start with
`T3CODE_HOME_ENABLED=true`. Open **Settings → Home**, choose a model and turn it on. On
a server, any app connected to it shows Home's settings, the web app included.
Home then sits at the top of the sidebar. Open it from there, from the command
palette, or with its keyboard shortcut.

Home always runs in full access. It can approve requests in your other threads,
so choose a model you trust with that.

## What Home does on its own

- Threads Home starts are normal threads in your sidebar. You can open and steer
  them yourself.
- Home links threads on its own machine. For threads on other machines, it
  gives you the title and machine name.
- Home hears about the threads it started when they finish, fail, ask a question
  or need an approval. T3 Code does not notify you about those threads; Home
  tells you what matters in its own thread.
- Home leaves the threads you started alone. Ask it to watch a thread, or every
  thread, when you want it to step in.
- Home cannot delete threads or projects.

## Other machines

In the desktop app, Home reaches your other machines through the app's own
connections. Keep the app running: on macOS, closing the window keeps Home
connected until you quit.

To let Home reach another machine without the desktop app, [link that
machine](./remote-access.md#link-another-environment) from Home's server with
full access.

If the desktop app also connects to machines Home must never act on, such as a
personal machine beside work ones, set `T3CODE_HOME_RELAY_ALLOWED_ENVIRONMENTS`
where Home's server starts: the desktop app's environment, or the server's. List
the ids of the environments Home may reach through the app, separated by commas;
ask Home to list its environments to see their ids. Set it empty to reach none
through the app. Machines the server is linked to stay reachable either way.

## Instructions and fresh starts

**Settings → Home → Instructions** opens Home's `AGENTS.md`. Add standing
instructions below T3 Code's section. Home can also keep notes in its folder.

**Start fresh** gives Home a new thread with the same model. The old thread
stays in your history, and its notes and instructions carry over.

Turning Home off stops it from acting. Its thread stays in your history.
