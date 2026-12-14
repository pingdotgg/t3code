# Settings and project overrides

On web and desktop, a setting whose value can differ between machines or projects has a scope
button on its own row. The button names where the value applies, such as **All environments**, one
machine or a project, and opens a menu that picks another for that row only. Rows start at **All
environments**, or at the primary machine for settings that hold one machine's value, and keep
the choice until you leave the page. Settings search marks these results **Per machine**, **One
machine** or **Per project**.

Preferences saved on this device, such as appearance, confirmations and browser profiles, have
no scope button. Everything else is stored on a server. Choose one environment to
edit its settings, or leave **All environments** to edit every connected environment at once.
Offline environments keep their current values. When a connected machine follows
[shared settings](remote-access.md#shared-settings), a shared setting saved for all environments
goes only to the machines that follow, including offline ones when they are back.

On a **Per project** row, choose a project to override the setting for it on the selected
environments. A layers icon beside
a server row's title appears when the value comes from somewhere other than the built-in default:
the environment, a project override, the repository's `t3.json`, or an administrator's policy.
Click it to see that chain on every selected environment. An override can
be reset to inherit again.

When the selected environments disagree, the control shows **Mixed** in place of a value and the
layers icon turns amber. Picking a value applies it to every selected environment.

Changing an environment value never touches a project's own override. When projects override the
setting you are editing, the layers icon counts them and the chain lists each one with its value:
click a project to jump to it, or **Reset all** to make those projects follow the environment
again.

Pages that list one machine's things, such as provider instances, keybindings, diagnostics and
secrets, pick their machine in the line at the top of the page instead, starting at the primary
one. A setting that needs a newer server shows where the selected machine lacks it, so you can
pick one that has it from the row's scope button.

With a project selected, a provider's switch in **Settings → Providers & models** turns it on or off for
that project only, in either direction: a provider off on the machine can be used in one project,
and one on everywhere can be kept out of another. That project's model pickers follow the switch,
and no new turn there can start on a provider it turned off, including queued messages and
follow-ups from delegated tasks. A turn already running when the switch flips finishes. When the
agent's own background work later wakes it there, such as a background task finishing, its session
is closed instead of left working with no turn. A delegated
task's result still lands in its parent thread, which sees it on its next turn. Reset returns the project to the
machine's setting. Every other provider setting stays per machine.

On mobile, open **Settings** and use the filter in its header to choose connected environments
and a project. The filter stays available in server-setting pages. With **All projects** selected,
the server-setting pages, such as Threads, Source control & issues and Worktrees, edit the selected
environments' defaults. Choosing a project edits its overrides on the selected
environments. Use **Use defaults** in a page to remove that page's project overrides.
Open **Settings → Projects** to rename the project across its selected
connected checkouts and see where those checkouts live.
Settings that are environment-wide stay read-only while a project is selected. When selected
targets disagree, a control shows **Mixed** until you choose one value. Appearance, keyboard,
and other phone-only settings ignore the filter.

## Models

**Settings → Providers & models → Models** lists every model role in one section, in this order. Each
row shows its role, the model and effort it runs, and an editor right there:

| Row                                 | What it sets                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Default for new threads**         | The model new threads start on, with **Use the last picked model** and a **Fallback model** under it. |
| **Scheduled tasks**                 | The model scheduled tasks use by default.                                                             |
| **Titles and background text**      | Thread titles and other generated text.                                                               |
| **Commit and pull request writing** | Commit messages, pull request text, and branch or bookmark names.                                     |
| **Review guides**                   | The model that reads a pull request to write its review guide.                                        |
| **Delegated tasks**                 | The model each role runs when an agent hands off work without naming one.                             |

A role you have not set shows the role it follows instead of a duplicate model: **Same as default**
for scheduled tasks, **Same as titles** for commit and pull request writing, and **Same as writing**
(or **Same as titles**, while writing is also unset) for review guides. Delegated tasks show **Same
as the thread**. Reset a row to return it to following. Titles and background text always has a model;
its reset restores the built-in one. Select a machine to edit Delegated tasks. The other rows follow the settings
scope picker: select a project to give it its own default model, titles, commit and pull request
writing, and review guide models. Scheduled tasks and Delegated tasks apply to
the whole machine.

Choose a provider and model for new threads in **Default for new threads** on web or desktop,
or **Settings → Threads → Default for new threads** on mobile. A machine with no saved choice uses the
default saved on another connected machine, with its effort level, when it has that provider;
otherwise T3.CodeShip automatically uses an available provider. Reset the web or desktop model
setting, or select **Automatic** on mobile, to restore that behavior. A saved choice stays selected
if its provider becomes unavailable; set up that provider again or choose another model.

Turn on **Use the last picked model** under the default model to start each new thread on the model you
last picked on that device, Auto included. Until you pick one there, new threads use the default
model. Scheduled tasks and threads that agents start are not affected.

Scheduled tasks have their own default in **Settings → Providers & models → Models → Scheduled tasks** on web or
desktop, or **Scheduled tasks** on mobile: Auto, a model, or **Same as default**, which
follows the model for new threads and its project overrides. A task with **Use default model** turned on,
which is how new tasks start, runs this model on every run, so changing it here changes all of
them. Turn the switch off in a task to pick a model for that task alone. Tasks an agent schedules
use the default too, unless you ask the agent to choose a model for that task. Agents
can also restore **Use default model** without losing the task's own choice. An agent
cannot set an own model and turn on **Use default model** in the same request. Before saving
an agent's model change, CodeShip checks the account and its advertised models and
options. An unknown account, unknown model or unavailable model catalog leaves the
saved task unchanged. When some tasks still run their own model, **Use default for all** under the
setting switches them over; **Undo** brings their own models back. A task that posts into an
existing thread always runs that thread's model.

When the default model's provider is out of usage, new threads start on the **Fallback model**
instead, at the default model's effort level when the fallback model offers it. A default model
picked on one account switches even while another account of that provider has usage left; choose
[Auto](./thread-sidebar.md#inspect-agent-work) as the default to move to that account instead.
Auto can be the fallback model too: new threads then start on whichever provider and account
has usage left.

Auto adds a compact model brief to every top-level Auto message. It lists native Claude
models by their supported family aliases. A usage refusal with no reset holds an
account for five hours, or its shortest reported usage window when that is shorter,
even for named launches. Fresh usage checks do not lift the hold early; a run on that account started after the
refusal that got an answer does. A limit Claude attributes to one model family holds only
that family, until its reset or until a run of that family gets an answer.
A used-up usage window without a reset holds for at most the same time, counted from when
it was first seen used up, and so does the switch to the fallback model.

## Projects with several repositories

A project covers every repository inside its folder, and any folder you add under **Settings →
Projects → Repositories**; see [Projects with several repositories](multi-repo-projects.md).

## Pin and archive projects

Pinned projects come first in the project pickers: the project picker on a new thread, the
new-thread list, the command palette, the sidebar project filter, and mobile. When threads are
grouped by project, pinned projects get the top folders, even with no active threads. Pin or unpin
a project from its row in any of those lists, or press the thread pin shortcut (`mod+shift+p` by
default) on the highlighted row. **Pin project** in the command palette and **Settings →
Projects** work too. A list keeps its order while it is open, so a new pin moves up the next time
you open it.

Archive a project you are done with in its **Project settings** sheet on the Projects page, or with **Archive project** in its
menu on the **Projects** page. It leaves the project pickers. Its threads, settings, and files stay
as they are, and archived projects still show in the Settings project list, marked **Archived**,
and in the folded **Archived** group at the bottom of the Projects page. Select **Unarchive** in
either place to bring one back. On mobile, both are in **Settings → Projects → Organize**.

A project on several machines must have every machine connected to pin or archive it.

## Worktree branch names

In **Settings → Source control & worktrees → Worktree branch naming**, choose a static prefix,
a model-selected semantic prefix such as `feat/` or `fix/`, or custom instructions
for the complete name. The static prefix defaults to `t3/`; a trailing slash is
optional, and an empty prefix adds nothing. Invalid characters in a static prefix
are replaced with hyphens. Custom instructions are appended to
the naming prompt and can specify issue IDs, namespaces, and casing.

These settings apply to automatically named new worktree branches. Select a project
to override its environment defaults. Worktree directories keep their original names.
If generation fails, or a custom name is invalid or already taken, the temporary
branch name remains.

## Scheduled tasks on mobile

Open the **Tasks** tab to create scheduled tasks or manage existing
ones across your connected environments. Use the settings filter to narrow the
list by environment or project. Each task runs on the environment you choose,
using its project, model, and workspace settings. To show what a task does in
the list, open its editor and fill in **Description**. If you leave it empty,
the list previews the execution prompt. Editing the description changes only
what people see.

Fixed-time schedules use that
environment's time zone, which may differ from your phone's. Choose **Once**
to run a task a single time at a date and time in your own time zone. If the
environment is offline then, the task runs when it is back.

Under **Destination**, choose where runs go. **New thread each run** keeps every
run separate. The two one-thread choices start a thread on the first run and post
later runs there: one continues the same conversation, the other starts each run
in a fresh session that doesn't see earlier runs, so the thread stays readable
without the agent's context growing. To move a one-thread task, pick another
thread in its project under **Destination**. Moving such a task to another
project starts a new thread there on its next run.

Deleting a thread also deletes tasks that post into that thread. Tasks that start
a new thread on each run survive deletion of their previous threads.
An archived thread refuses messages, so a task that posts into one stays on and fails
each run until you unarchive the thread or pick another destination. To set a task's thread
aside without breaking it, settle the thread; see [Settle or archive](thread-sidebar.md#settle-or-archive).

A fixed-time task whose time passed while its machine was off or asleep runs
once when the machine is back, if that is nearer the missed time than the next
run. **Catch up a missed run** in the task's editor turns this off or on; it
starts on for every fixed-time task, daily, weekly, or on chosen weekdays. A
fixed-time occurrence held during an automatic update runs once when the drain ends or the
machine restarts if its scheduled time is closer than the next regular occurrence. The
catch-up switch does not affect update holds. Accepted webhooks stay queued through the drain.
Use **Automatic update time** under
**Settings → Maintenance & about → Updates** to set when each machine checks
which releases are due. **Run history** in a task's menu lists each time it
fired: runs that started a thread, runs that failed before one existed, and
missed or skipped times, with the reason. Select a task's **Last run** to open
that run's thread. In the mobile Tasks tab, tapping a task opens its last run;
edit it from its menu. On web and desktop, a task whose latest run failed
shows as failed in **Run history** until the next run starts.

You can edit, duplicate, pause, resume, run immediately, change where it shows,
or delete a task from the list. See [Choose where scheduled tasks show](thread-sidebar.md#choose-where-scheduled-tasks-show).
On web or desktop, **Move to another machine** saves a task on the machine you
pick, then deletes it from the one it was on; its run history isn't moved. A
task that posts into a thread, has a webhook URL, or is shared can't be moved.
Webhook tasks only run when their URL is called, so they can't be run
immediately.
Leaving an edited form asks before discarding unsaved changes.
If the task was changed elsewhere while you edited it, such as in another window or by
an agent, saving saves nothing and shows **Changed elsewhere**. Your edits stay in the
form, and **Load latest version** replaces them with the stored task.

## Edit tasks in a side sheet

On desktop and web, **New task**, **Edit**, **Duplicate**, **Move to another machine**
and **Deliveries** open a sheet that slides in over the right edge of the
**Scheduled tasks** page. The list stays where you left it, with its scroll
position and filters, and returns to focus on the task's menu when you close the sheet
with **Escape**, **Cancel** or the close button. The address bar
names the open task, so you can copy the link to a task's editor; opening it loads the page
with the sheet open, and **Back** closes the sheet. Closing it with **Cancel** or
**Escape** steps back the same way, so **Back** afterwards does not land on the page you
just left. With unsaved edits, **Back** asks before discarding them, as **Cancel** does.
After you create a webhook task, the address changes to that saved task, so reloading the
page opens it. A link to a deleted task shows **Task unavailable** instead.

## Check before running

A task that polls for work, such as "review open pull requests", starts a full
chat on every run even when there is nothing to do. **Check before running** in
the task's editor takes a command that T3.CodeShip runs first, on the machine
that would run the task, in the project's folder:

| The command exits with                         | What happens                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 0                                              | The chat starts, and its first message ends with what the check found.                          |
| 10                                             | Nothing starts. **Run history** lists the time as skipped, and the task's row shows the reason. |
| Anything else, no answer in time, cannot start | The chat starts anyway, and **Run history** says the check failed.                              |

The reason is the last line the command prints. When the output ends with a
JSON object, on one line or indented over several, its `reason` field (or
`error`, when it has no `reason`) is used instead, such as
`{"needsRun": false, "reason": "No open pull requests"}`.

When the command exits with 0, the chat's first message is the task's prompt
followed by what the check found, so the agent starts on that work instead of
looking for it again:

```text
Run condition found work.
Reason: Pull request 41 waits for review
Unit: PR #41
```

`Unit` is the JSON object's `unit` field, a string or a safe integer written without a decimal point or exponent, naming the one
piece of work to take, such as a work item, a pull request or a settlement id.
Quote numeric IDs larger than 9007199254740991 to preserve their digits. A successful JSON answer without a reason or error omits the reason line.
Each line is folded onto one line, without control characters, and shortened:
the reason to 300 characters and the unit to 150. A line with nothing to say is
left out, and with neither the message is the prompt alone. **Run history**
shows the same reason and unit.

When the last 3 scheduled checks on a machine all fail, the task's row shows a
warning with the latest reason, since each of those runs started anyway. The
next check that answers 0 or 10 clears it.

The command is one program with its arguments, for example
`node ~/scripts/has-work.mjs --project app`. It does not run in a shell, so the
same text works on Windows, macOS and Linux: quotes group words, a word that
starts with `~/` is under your home folder, and pipes, redirects, `&&` and
variables are not available. Put those in a script and run the script. The
command gets the environment an agent's shell gets on that machine and must
answer within the time limit, 60 seconds unless you change it (600 at most).

Things to know:

- The check runs without asking for approval, whatever the task's permission
  mode. Only an agent in a chat with Full access (not in Plan mode) can set one,
  or change or delete a task that has one, and a managed policy that forbids
  Full access turns checks off.
- Anyone who can change the files the command runs can change what it does.
  Keep a check script outside the project folder when agents with less than
  Full access work in that project.
- **Run now** starts the chat without running the check.
- Webhook tasks have no check; their filters decide which requests run.
- On a shared task the same command runs on each machine. For **One machine**,
  a time one machine skipped for no work counts as done, so the next machine
  does not run it, and its **Run history** says that machine found no work. A
  machine on an older T3.CodeShip has no checks and always starts the chat.
- Moving or duplicating a task to a machine on an older T3.CodeShip would drop
  its check, so the editor asks you to remove it or pick another machine.
- **Run history** keeps the last 10 skipped times apart from the last 50 runs,
  so a task that skips often does not push its real runs out.
- Agents set it with `schedule_task` (`runCondition`) and read it, with the last
  skipped time and its reason and a check that keeps failing
  (`failingCheck`), from `list_scheduled_tasks`. Its `runCounts` counts every
  run and skip on that machine over the last 7 and 30 days, by outcome and
  skip reason, so the share of skipped times can be measured.

### Read and write ThreadPage from a check

A check can use this machine's [ThreadPage](threadpage.md) connection without
seeing its token. While the check runs, it has two environment variables:
`T3CODE_THREADPAGE_URL`, an address on this machine's T3.CodeShip server, and
`T3CODE_THREADPAGE_TOKEN`, which works only until the check ends. Send the token
as `Authorization: Bearer <token>`.

| Request                                                                                                                        | Answer                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET $T3CODE_THREADPAGE_URL/threads?folder_id=<folder id>`                                                                     | 200 `{"threads": [...]}`: the folder's active threads, each with `id`, `title`, `description`, `status`, `status_name`, `revision`, `last_activity_at`, `url`. |
| `POST $T3CODE_THREADPAGE_URL/notes` with `{"thread_id": "…", "markdown": "…"}`                                                 | 201 `{"note_id": "…", "url": "…", "operation_id": "…"}`.                                                                                                       |
| `PATCH $T3CODE_THREADPAGE_URL/threads/<thread id>` with `{"expected_revision": <revision>, "description": "…", "status": "…"}` | 200 `{"revision": …, "status": "…", "operation_id": "…"}`: the thread's revision and status after the change.                                                  |

Add `"operation_id"`, a UUID, to a note or a thread change to retry it safely:
ThreadPage makes each change once per id. Adding a note to a thread needs
ThreadPage Pro; on other plans ThreadPage refuses it with `pro_required`.

A thread change sets its description (`""` clears it), its status (`active`,
`waiting`, `done` or another status key a listed thread shows), or both.
CodeShip reads the thread right before changing it and sends the change only
while it is still at `expected_revision`, the `revision` the check read from the
folder list; otherwise it answers 409 `stale_revision` with the thread as it is
now in `thread`. ThreadPage itself takes no revision, so a change made between
that read and the write can still be overwritten. A retry with the same `operation_id`
and body whose first try already landed answers 200 instead; a different body
under that id is refused with `operation_id_reused`. Changing a thread needs
**Can edit and organize** access.
Other answers:

- 400 `invalid_request`: no folder, a note body that is not that JSON or is over
  64 KiB, or a thread change without a thread id, `expected_revision`, or a
  description or status.
- 401 `unauthorized`: the token is missing, wrong, or its check has ended.
- 503 `not_connected`: this machine has no ThreadPage token, or cannot read it
  from its secret provider. Save one in **Settings → Threads → ThreadPage**;
  adding notes needs **Can add notes** access.
- 502 `threadpage_failed`: ThreadPage refused or did not answer, or the folder
  has more than 500 active threads, more than a check can list. `status` is
  ThreadPage's HTTP status, `code` its error code, such as `write_not_allowed`,
  and `retry_after` the seconds to wait when it limits requests.

For example, a Node check that starts the chat only when a folder has a waiting
thread:

```js
const response = await fetch(
  `${process.env.T3CODE_THREADPAGE_URL}/threads?folder_id=${process.argv[2]}`,
  { headers: { Authorization: `Bearer ${process.env.T3CODE_THREADPAGE_TOKEN}` } },
);
if (!response.ok) process.exit(1);
const { threads } = await response.json();
if (!threads.some((thread) => thread.status === "waiting")) {
  console.log(JSON.stringify({ needsRun: false, reason: "Nothing is waiting" }));
  process.exit(10);
}
```

## Prompt from a file

A task can read its prompt from a file in its project's git repository instead
of keeping its own copy. Under **Prompt** in the task's editor, choose **Read
from a file** and give the file's path from the repository's root, such as
`automations/daily.md`.

- Each run fetches the default branch of the project's remote, usually
  `origin/main`, and reads the file there. A change pushed to that branch
  reaches the next run on every machine; edits that are not pushed are not used.
- Saving reads the file once, so a wrong path is refused right away. The editor
  shows the text the last read found and the commit it came from.
- A run that cannot read the file, because it is missing or empty, fails, and
  **Run history** names the file and the branch. It never runs text an earlier
  read found. For **One machine**, the next machine in the order tries.
- When the remote can't be reached, as right after the machine wakes, a
  scheduled run waits for the network and reads again, on the delays stopped
  chats resume on. It fails when the network is not back after 5 minutes, or
  the read still fails once it is, and **Run history** says which, with the
  step Git was stuck on. **Run now** does not wait.
- Anyone who can push to that branch decides what the task does, with the
  task's permissions.
- A shared task carries the path, and each machine reads the file through its
  own checkout of the project.
- Webhook tasks fill their prompt from each request, so they can't use a file.
- Moving or duplicating a task to a machine on an older T3.CodeShip would
  replace the file with the text it last read, so the editor asks you to use
  that text or pick another machine.
- Agents set it with `schedule_task` (`promptFile`, or `null` to type the prompt
  again) and read it, with the last read, from `list_scheduled_tasks`.

## Skip runs while accounts are out of usage

A scheduled run does not start when every account it could use is out of usage:
the account its model runs on, or, with **Switch to another account, else resume
when the limit resets** on, every account of that provider. **Run history** lists
the time as skipped and says until when the accounts are limited; the task's run
count and last run do not change. A **Once** task moves to that time instead.

- A task with [Check before running](#check-before-running) still runs its
  check, which needs no model, and is skipped only when the check finds work.

- A task that hands work to other providers, such as a Claude task that
  delegates to Codex, names them under **Hands work to** in its editor. Its runs
  are also skipped while every account of one of those providers is out of
  usage.
- T3.CodeShip reads a limited account's usage again at most once an hour, so a
  limit that ends early frees the next run.
- A shared task set to **One machine** leaves a time it skips this way to the
  next machine in its order.
- When memory has refused every scheduled run on a machine for an hour,
  **Needs you** says so under **System items**, with the process that holds the
  most memory, until a scheduled run starts there. Agents see it in
  `list_scheduled_tasks`.
- **Run now** and webhook runs always start.
- Agents set it with `schedule_task` (`delegateProviders`).

## Idle interval tasks

When an interval task confirms that there is no work using
`report_scheduled_run_no_work`, the scheduler doubles the wait for its next
run, up to a fixed two hours. Intervals of two hours or more keep their usual
cadence. Reporting `completed` or using a pre-run check also keeps the regular
cadence.

The task list shows the next run time. **Run now**, an interval edit, pausing
or re-enabling a task, or adding a pre-run check resets the wait. An agent
that adds work can start its task with `run_scheduled_task_now`.

Fixed-time, one-time, webhook, and shared **One machine** tasks keep their
regular timing.

## Wait while memory is short

Automated work does not start while the machine that would run it is short of
memory. A scheduled run is skipped, and **Run history** names the reading. A
**Once** task tries again 5 minutes later; a repeating task waits for its next
time. Memory is read again after a run condition answers, and a run that waited
for the network to read its prompt file fails if memory went short meanwhile.
An emulator or simulator an agent asks to start stays off. A command an agent
runs with `t3_command_run` is never refused: it waits its turn and starts once
memory frees up, in the order the commands were asked for, and `task_status`
reports it as queued with the reason. Its time limit counts from when it
starts, and it keeps its place through a restart. Chats you start, **Run now**
and webhook runs always start.

Chats that continue by themselves after a restart, a network outage or a usage
limit resume one at a time, each once the one before it has reached its agent,
the chat that stopped first first, and none resumes while memory is short. A
task an agent delegates while memory is short waits in the same line from when
it was asked for, and `task_status` reports it as queued with the reason. A
waiting chat says **Waiting for memory** and keeps its place through another
restart. A message you send in a waiting chat starts it at once; one an agent
sends waits behind it. **Stop**, or `task_cancel` for a delegated task, takes a
waiting chat out of the line. A task another machine delegates here is refused
instead, so that machine can run it elsewhere.

- On macOS, memory is short once compressed memory takes 35% of it, or when
  macOS reports memory pressure. On Linux and Windows, memory is short once
  less than 2 GiB is available.
- Turn it off, or change both limits under **Advanced**, in **Settings →
  Maintenance & about → Background activity**. Each machine keeps its own
  setting.
- A shared task set to **One machine** leaves a time it skips this way to the
  next machine in its order.

## Limit how many runs work at once

A task that starts a new chat for each run skips a scheduled time while as many
of its runs as its **Live runs** limit allows are still working. The limit is 1
unless you raise it in the task's editor (up to 10). A run is working while its
chat runs or waits, including one a restart cut that has not continued yet, and
while a task its chat delegated to another agent still runs. **Run history**
lists the time as skipped, and the task's run count and last run do not change;
the next time after a run finishes starts as usual.

- A chat in which nothing has happened for 2 hours on Claude, or 5 hours on
  other providers, including one waiting for an answer, has stalled and no
  longer counts as working. Work in a delegated task it waits on, or in the
  tasks those wait on, counts as something happening, and a chat waiting on a
  task that runs on another machine never counts as stalled. The next time
  stops the chat and its delegated tasks, and **Run history** marks that chat's
  run as failed with the reason.
- In a task with Full access, when the provider still asks to approve a step
  (such as Claude editing its own settings), in the chat or in a delegated task
  with Full access it started, the step is declined, because
  nobody is watching to approve it. The agent finishes the rest and says what
  still needs you. A step in work you started yourself, such as a message you
  sent into one of those chats, still waits for you.
- A task that posts into one thread queues behind that thread's turn instead.
- A shared task set to **One machine** counts its working runs on all of its
  machines. A stalled chat counts on none of them: the machine it runs on stops
  it at the next time, even while it waits its turn.
- **Once** tasks, **Run now** and webhook runs always start.
- Agents set it with `schedule_task` (`maxLiveRuns`), and `list_scheduled_tasks`
  shows how many runs are working.

## Finding failing scheduled tasks

On web and desktop, the **Scheduled tasks** page brings failed runs, skips with
errors, and running tasks forward, then upcoming tasks by their next run, then
paused ones. Without folders, one table covers every machine in this order, with
no machine to switch to; with folders, each folder is its own table in this
order, and the folders themselves are ordered by what needs attention: a folder
with a failing task comes before one without, and folders that tie stay in name
order. Pinned tasks in the sidebar also use this order until you move them by
hand.

Each row has a **Status**, the task's name and folder, the **Machines** it runs
on as badges, its **Schedule** and next run, and its **Last result**. The
row's buttons **Run now**, **Pause** or **Resume**, and **Run history** each
name the task, and the **Actions** menu holds the rest: edit, duplicate, move,
folder, where it shows, and delete. At narrow widths the table scrolls sideways
inside its own frame, which you can reach with the keyboard.

Select **Failing (N)** to see tasks whose latest actual run failed on a connected
machine in the current scope. A later skip doesn't hide that failure, and a skip
with its own error doesn't count as a failed run. A shared task counts once if any of its visible copies
failed. Select **Failing (N)** again to restore the full list. Where seven days of
run counts are available, each row shows how many recorded occurrences failed.

## Shared scheduled tasks

A task's **Runs** choice keeps a copy of it on each of your machines:

- **Every machine** runs it on each machine, on its own schedule, in its own
  time zone. Uncheck a machine to keep the task off it; a machine you connect
  later gets the task too.
- **One machine** runs each occurrence at most once, on the online machine
  with the largest share of its implementation seats free; the project's
  machine order breaks ties. Each machine waits a few minutes per machine ahead
  of it, asks the other machines whether one has the time, and
  claims it on every machine it reaches. It runs the task only when none of them
  has it, or their run failed (for example when a machine is offline or out of
  usage), and more than half of the machines recorded its claim. While another
  machine is still running it, the machine keeps asking every few minutes and
  runs the task itself if that run fails, until the next run is due. Machines
  on different versions of T3.CodeShip can each decide a time is theirs, so a
  machine that finds another one in the order on a different version leaves
  the task to it and says to update both machines, in the task's row and in
  **Run history**; **Settings → Machines & access → Linked environments** says
  which machine is behind. A run you or an agent stop stays
  stopped. A fixed time is the same time on machines in
  different time zones, each at its own local hour, so it still runs once. The
  order belongs to the project, so changing it in one task changes it for every
  one-machine task in that project. A machine missing from the order adds
  itself and its linked machines, sorted by their ids. Until a change to the
  order has reached every machine, which takes a few minutes, two machines may
  both run one time, so change it away from a run's time. Agents read the order
  from `list_scheduled_tasks` (`machineOrder`, `machineWitness`) and set it
  with `schedule_task` (`machineOrder`, `machineWitness`).

For **One machine**, link each machine to every other machine in the order, in
**Settings → Machines & access → Linked environments** on that machine (see
[Linked environments](remote-access.md)), with more than read-only access. The
editor and the task's badge warn about a missing, expired, or turned-off link.
When too few machines answer, the time runs nowhere rather than twice, and
**Run history** says so: with three or more machines, more than half must
reach each other; with two, the first runs alone and the second runs nothing
while the first is off. Remove a machine you no longer use from the order, or
it still counts.

When one machine is always on, such as a server, and the others can be off at
the same time, choose it as the **Always-on witness** under the order. Its
vote counts twice and breaks ties, so with three machines it runs each time
while the other two are off, and either of them runs it while the other is
off, as long as it reaches the witness. Without the witness, the two others
run nothing. The witness also votes for tasks that leave it out, without
running them, so keep it linked to every machine in the order. Saving a
witness, or adding a machine to an order that has one, is refused until each
machine new to it answers over its link with a version of T3.CodeShip that has
this setting, since an older machine counts votes without it and could run a
time a second time. A machine that joins the order and brings in other
machines linked to it clears the witness, so set it again once they are linked.

Copies sync while T3.CodeShip on web, desktop, or mobile is connected to both
machines. A machine that links to another also fetches newer copies from it
every few minutes, even with no app open. Editing, pausing, or deleting a
shared task on one machine does the same on the others; pinning and **Run now**
stay on the machine where you use them. Choosing **Only** with the machine's name
keeps the task only on that machine.

A shared task is one row, with a badge and a line for each machine: when it runs there next, how its last run went, and anything
that stops it, such as a copy that didn't sync. Its **Run history** covers every
machine.

A shared task starts a new thread on each run and can't use a webhook. It runs
in **No project**, or in the project with the same git remote on each machine;
a machine without that project shows why its copy is missing. If a task's model
isn't set up on a machine, such as another account, that machine runs its
scheduled tasks model instead and the task's row says so.

## Webhook automations

On the **Scheduled tasks** page on web or desktop, or in the **Tasks** tab
on mobile, choose **On webhook** as a task's schedule to run it whenever another
service calls its URL, such as GitHub on a new pull request or a CI job that failed. A public URL needs a
[T3 Connect](remote-access.md) managed tunnel; after you save the task, copy
its URL from the editor. Without one, the editor shows only the URL's path.
**Rotate** replaces the URL and the old one stops working.

The prompt decides what the agent sees. Placeholders pull values out of the
request: `{{body.path}}` for a JSON or form field, `{{headers.name}}`,
`{{query.name}}`, `{{body}}` for the raw body, and `{{request}}` for everything.
For example, `Review this PR: {{body.pull_request.html_url}}` sends only the
pull request link. A placeholder with no value is left empty.

Each value reaches the agent wrapped in `<webhook-data-…>` tags and marked as
untrusted request data. This helps the agent tell it apart from your
instructions, but it doesn't guarantee the agent ignores what the text says.
Inside a value, every `$`, other currency sign and `@`, and a `/` that starts
a lone word, gets an invisible character after it, so mentions like `$skill`,
`@file` and `/command` don't act. Text copied from a value, such as an email
address or a command, carries that character too. Without a signature, anyone
with the URL can start a run with any content. A signature only proves which
service sent the request: a GitHub payload still carries text written by any
GitHub user.

For GitHub, turn on **Require signature**, keep the header
`x-hub-signature-256`, hex encoding and the `sha256=` prefix, and enter the
same secret in the repository's webhook settings with content type
`application/json`. For a service that signs with
[Standard Webhooks](https://www.standardwebhooks.com/), such as ThreadPage,
choose the **Standard Webhooks** scheme and enter its `whsec_` secret. Such a
request is also rejected when its `webhook-timestamp` is more than 5 minutes
from when it arrived, and a repeated `webhook-id` runs only once. Requests
without a valid signature are rejected. Set this up on desktop or web; mobile
keeps an existing signature check but can't turn one on.

To run only for some requests, add **Filters**. Each one tests a value named
like a placeholder, without the braces, such as `headers.x-github-event` equals
`pull_request` or `body.action` is one of `opened, reopened`. A task runs only
when every filter matches; other requests are answered normally, logged as
**Filtered** with the first filter that failed, and start nothing. Values
compare as text, and a value that is an object or a list only passes
**exists**. Separate **is one of** values with commas; a value can't contain
a comma or start or end with a space.

To suppress repeated deliveries, set a **Duplicate request key** template, such as
`{{headers.delivery-id}}`. The same key is ignored for seven days per task.
To combine a burst, set a **Coalesce key**, such as `{{body.id}}`, and a window
of 10–3600 seconds (120 by default). One run uses the latest body, headers,
and query when the window from the first delivery closes; later requests
do not extend it. Pending windows survive a server restart. Keys must contain
request placeholders; if any placeholder is missing, or the render is empty,
that key's rule is skipped. Clear the templates to turn dedupe off.

Duplicate and coalesced log entries share a limit of 10 per task per minute.
Additional deliveries are accepted without a log entry, and coalesced deliveries
always replace the persisted payload. Coalesced updates count toward a separate
60-per-minute validation limit; exceeding it receives HTTP 429.

On desktop and web, pick **Deliveries** from a task's menu to see recent
requests and the prompt each one produced. They open in a side sheet beside the list.

If the environment is offline, the sender gets an error and nothing runs;
redeliver from the sender, such as GitHub's **Recent Deliveries**, once it is
back. To have T3 Connect keep requests instead, turn on **Hold webhooks while
offline** in **Settings → Machines & access**. T3 Connect then stores requests to a
T3 Connect URL for up to 24 hours and delivers them when the environment
returns. Leave it off if you don't want request bodies stored outside your
machine. To skip requests that waited too long, set **Skip requests older
than** on the task.

## Defaults and inheritance

Threads contains the model and workspace for new threads. Browser controls agent browser
and terminal access. Source control contains automatic pull, the default pull request merge method and text
generation. The same rows edit environment defaults or project overrides depending on the
project crumb.

The Projects category, under Code, holds the project's name, icon, actions,
checkouts and removal. Actions belong to a project: editing them creates the project's own list
on each selected environment, and reset returns to the environment's shared list. A project's
`t3.json` actions can be imported there. When a project has several checkouts on one environment,
choose one in the scope line at the top to see or change only that checkout's settings. A project that has no action list of its own still runs the
`runOnWorktreeCreate` action its `t3.json` declares when a worktree is created, so chats started by
agents or scheduled tasks get their setup too. On mobile, the same list is in **Settings → Projects →
Actions**, and a thread's terminal menu offers **Add action** while the project has none. Action
shortcuts are set on desktop.

Settings a repository can also declare in `t3.json`, such as the workspace for new threads,
resolve in one order: a project override, then the environment setting, then `t3.json`, then the
built-in default. Leave a setting on **Inherit** to let the next tier decide.
Browser access changes apply when an agent session next starts; terminal access changes apply
right away.

New worktrees initialize git submodules recursively. If that step is slow because the repository
declares many nested submodules, set **Submodules** in **Settings → Source control & worktrees** under Advanced (with the project
selected to override it there) to **Top level only** to stop at the ones the repository declares
itself, or **Skip** to leave them for a setup script. It resolves in the same order as the
workspace default: a `"worktreeSubmodules"` value in the `t3.json` of the branch being checked out
applies when the project and environment are both on **Inherit**.

New worktrees check out every file. For a large repository, set `"worktreeSparsePatternsPath"` in
`t3.json` to a repository-relative file of git sparse-checkout patterns in non-cone syntax. New
worktrees then check out only the matching files, before any other file is written. Both files are
read from the branch being checked out, so the patterns can leave out `t3.json` and `.gitmodules`.
If the pattern file is missing, creating the worktree fails instead of checking out everything.
Submodules still follow **Submodules** above, also under excluded paths; set it to **Skip** to leave
them empty. The first sparse worktree turns on Git's `extensions.worktreeConfig` for the repository.
This needs Git 2.35 or newer.

## Worktree location

New worktrees go in the `worktrees` folder of the T3 home directory. To put them somewhere else,
such as another drive, set **Settings → Source control & worktrees → Worktree location** to an absolute path like
`D:\worktrees` or `~/worktrees`. The setting is per machine. Existing worktrees stay where they
are, and cleanup covers both the default folder and the custom one.

## Fast worktree checkout on macOS

Fast worktree checkout is a beta. Turn it on for each Mac in **Settings → Labs → Fast worktree
checkout**. T3.CodeShip then keeps a few recent checkouts of each repository in the `caches` folder of
the T3 home directory. A new worktree is cloned from one of them with APFS copy-on-write, which is
about twice as fast as writing every file and makes the first `git status` in it fast as well.
Turning it off deletes the cache.

The first worktree of a repository uses Git's normal checkout and fills the cache. It needs Git 2.42
or newer. Git's normal checkout is also used for worktrees on a different drive from the T3 home
directory, sparse checkouts, repositories whose attributes use filters such as Git LFS, and
repositories whose checkout settings changed.

## Storage cleanup

Open **Settings → Maintenance & about → Storage & cleanup** to enable automatic cleanup on one machine or all connected
environments. Policies are off by default and run on the server at startup, when changed, and
hourly. Offline machines keep their existing policies.

Select a project to set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.
Inherit follows each machine's rules; Off keeps that project's worktrees until you remove them
manually. Custom applies separate worktree rules to the selected project or checkout. Browser
captures and log retention remain machine-wide.

Worktrees can be removed after a chosen number of inactive days, after a thread settles, after
merging, or when they have no commits beyond the default branch and their thread is settled or
archived. Set settled retention to 0 days to remove a worktree at the next cleanup after
settlement. In repositories without remotes,
unchanged-worktree cleanup compares against the branch checked out in the project workspace;
if that checkout has a detached HEAD, the worktree is kept. Only T3-managed worktrees are eligible.
Active sessions and shared worktrees prevent removal. **Keep worktrees with local changes** defaults
to **Uncommitted changes**, which protects tracked edits and untracked files but deletes ignored
files such as `.env` and build output. **Any local files** also protects ignored files other than
`node_modules`. **Edited tracked files** protects only tracked edits and allows untracked and
ignored files to be deleted. Branches and thread history stay; starting another turn recreates the checkout.
On macOS and Linux, cleanup keeps a checkout when a tracked file or directory has metadata
that Git cannot restore, such as a resource fork, a custom extended attribute or an access
control list. This also applies to tracked files inside populated submodules.
Merge cleanup requires a merged pull request whose commits are included in the remote default
branch. A squash or rebase merge on GitHub also counts when the pull request targeted the default
branch and the worktree is still at the pull request's last commit.

Enable **Delete worktrees with deleted threads** to remove safe worktrees after their last
thread is deleted, including archived threads and worktrees left by earlier deletions. The
server waits for sessions and terminals to stop and retries skipped worktrees after restart.
Existing prompts for deleting a worktree manually remain available when this policy is off.

For a single delivered task, the checkout owner can queue a release on the machine running
the server. Use this for a disposable managed checkout once other users, automation claims
and external writers have relinquished it. Keep it reserved for the server until removal
or withdrawal. Pass the thread and run IDs from the task and the full ref containing
the delivered commits.

```sh
t3 thread release-worktree "$thread_id" --run "$run_id" --worktree "$checkout" --durable-ref refs/remotes/origin/main
```

Run `t3 thread release-queue` on the server machine to see pending requests and their last
known hold reasons. Requests pending for at least 24 hours are marked stale. Use `--json`
for scripting.

When a root chat shares the exact checkout and branch with its subagents or side chats, pass
the root chat's IDs. The command records each member and its current run. The root must
settle after the work finishes. A parent must receive each delegate's result in a
completed run. An unfinished run or an outstanding delivery keeps the checkout.
For an older acknowledgement, CodeShip can verify the full result in the original
`delegate_task` response. If the available records cannot establish which result the
parent received, read the delegate's final result again from an active parent run and
let that run finish.
If membership or a run changes, issue a new request once the family finishes. A member,
or a new fork or side chat that inherits its checkout, can start the first follow-up.

For a local no-change handoff, use the primary checkout's branch, such as `refs/heads/main`.
If earlier commits are preserved elsewhere, repeat `--also-durable-ref <full-ref>` for each
additional local branch, remote-tracking branch or archive ref that covers them.

For a checkout with verified CodeShip setup, the release command can recreate the verified
dependencies and environment links. It keeps additional ignored files in a private backup
and prints the location and retained file allocation. A checkout whose installed files
cannot be verified is kept. On macOS and Linux this includes installed files with
custom extended attributes or access control lists, and checkouts set up before
CodeShip recorded that metadata. Add `--save-ignored` to preserve every ignored file.

Backups require hard-link support and a T3 home on the checkout's filesystem. Run
`t3 thread backups <thread-id>` on the server machine to find the original paths and
retained file allocation for each release. For a shared checkout, use the root thread ID that
queued the release. Use `--json` for scripting or omit the thread ID to list all backups,
including older folders whose release receipt is missing.
Retained allocation measures file data in the backup. It does not measure disk space freed.

Copy the files you need from the listed directory to a separate location. A follow-up uses
a fresh checkout and does not restore files from the backup. Backups have no automatic
expiry. Once the release finishes and you have verified your copies, you can remove the
listed backup directory and its sibling `saved-….json` receipt, if present. Newly created
or replaced files without a matching saved file keep the checkout. Tracked changes and
ordinary untracked files also keep it.

The server checks the request at startup and every minute and waits for delivery and
process teardown. To withdraw a pending request, remove the printed request file.
Once it has moved to `.releasing`, wait for the result before reusing the checkout.
**Storage & cleanup** shows the reason a checkout was kept. After an interrupted family
removal, a follow-up can resume the original checkout once CodeShip verifies its identity,
branch, commit, tracked files and any saved ignored files. A partially removed original stays available for inspection.
If rollback finds a checkout awaiting recovery, send a follow-up in the owning chat before retrying rollback.
If a file replaces the checkout's parent directory or Git still lists the missing checkout,
the release stays pending. Run `git worktree list --porcelain` in the project to inspect the
registration. If Git lists the branch under another path, check for a moved worktree or an
alternate spelling such as a Windows short path before repairing the registration.

A follow-up starts from the project's current base when that base contains the delivered
commit or a recorded durable ref still preserves it. If no recorded durable ref still
preserves a diverged commit, an existing task branch keeps its tip with a warning and a
deleted task branch refuses to recreate. When Git has deleted the task branch, CodeShip
restores the pull request base and local or remote ref recorded in the release receipt.
Existing branches keep their current settings. If the owner moved the task branch in the
meantime, the follow-up uses the new branch tip.

When a recovered checkout's setup action fails, open **Worktree setup** in the thread to see the
command and its output. Fix the action in the project's **Project settings** sheet, under **Actions** or turn off its
worktree trigger if setup is no longer needed. If the checkout changed branches, save your local
changes and switch it back to the expected branch shown in the error. Send a follow-up in an
owning chat to retry setup in this checkout. Keep the setup receipt and saved-file directory
through recovery. Rollback becomes available after setup finishes.

Read-only turns can use an intact checkout, including a replacement at a former checkout's
path once CodeShip verifies its Git registration, branch, and hook state. If the checkout
needs recovery, an owner must start a turn with write access. If Git's post-checkout hook exited with an error, check the
hook's changes before retrying it. After correcting the cause, send a new message yourself
in an owning chat. If the hook's exit could not
be confirmed, CodeShip shows the path of its running record. Inspect the process and checkout on
the server host before making any change to that record. A running or interrupted hook may have
already performed some of its actions.

Choose **Delete now** to run the enabled rules immediately. The latest results show which
worktrees were removed or kept and why, plus any failures.
Results also list folders in the worktree folder that no thread uses, with their sizes; cleanup never removes them, so remove them manually if you want.

The inactive and settled retention periods also apply to the folders of
[threads without a project](./thread-sidebar.md#start-without-a-project). Those folders are not
Git repositories, so their files are deleted with them and cannot be recovered; the thread stays,
and its next turn starts in a new, empty folder. A folder is kept when it has a Git repository
anywhere inside it or when its thread has an enabled scheduled task. Every file in such a folder
counts as untracked, so only **Edited tracked files** removes a folder that holds anything other
than `node_modules`; the other two rules remove only empty folders. Folders that no thread uses
are listed here too.

Browser captures and rotated logs have separate retention periods. Expired capture links stop
working. Current logs, message attachments, and browser profiles are kept.

**Remove old tool output** removes command and tool output from settled and archived chats
after the chosen number of idle days (7 by default; turn it off to keep all output). The steps
stay in the chat and show "Output is no longer available." A chat keeps its output while it or
any fork of it is open or pinned. After a day idle, such chats also keep only the latest state of
each message and step; nothing in them changes. The Database section shows how large each
machine's database is and how much it grew or shrank a day over the past week.

## Project icons

Select the project and open Project to choose an icon, emoji, monogram, or image. The choice applies to
every checkout in the project group and appears on connected clients. Choose **Automatic** to let
T3.CodeShip detect an icon again.

Choose **Monogram** in the icon picker to set one or two letters or numbers and a color.

When no image is found, web and desktop show a two-character monogram with a color
from the icon palette, derived from the saved project name. For example, `Nebula` becomes `NA`,
`Silver Orchard` becomes `SO`, and `M7 Forge` becomes `M7`. A name that starts with a Chinese,
Japanese, or Korean character uses only that character, so `健康顾问` becomes `健`.

## Keep the default branch current

In Source control & issues, enable **Automatically pull** to keep the default-branch checkout up to date
with its configured upstream. Choose an environment to set the default or a project to override it.
On mobile, use **Settings → Source control & worktrees** to change selected environment defaults or project overrides.

T3.CodeShip only pulls when it can fast-forward and the checkout has no changed files, untracked files,
or local commits. It skips checkouts on another branch or without an upstream. If a checkout has
local work, resolve it yourself before automatic pulls can resume.

## Import Claude Code and Codex conversations

On the Projects page, open **Defaults** and enable **Import conversations** to bring Claude Code and Codex conversations from that
computer into T3.CodeShip. Choose an environment to set the default or a project to override it. The
project's settings sheet has the same switch. On mobile, use **Settings → Threads**.

While it is on, T3.CodeShip imports a project's whole history, then picks up new conversations when the
server starts, when you add the project, and every few minutes. Conversations from while T3.CodeShip was
closed appear the next time it starts. Only conversations started in a project's own folder are
imported, so add a project to manage its conversations in T3.CodeShip. Codex app chats that have no
project go to **No project** on that computer. Imported threads start settled. When you turn the
switch on, T3.CodeShip says how many conversations it brought in once the import finishes. On web and
desktop, **Show** opens the most recently active one and expands **Settled**.
Conversations T3.CodeShip already owns, and imported threads you deleted, are not imported again.
Imports follow the limits described in [the Welcome page](welcome-page.md#projects),
except that there is no 30-day window and no per-run file cap.

## Projects page

**Projects** lists every project as one compact row: its name, how many threads need you, are working and
are finished, and the new-thread and menu buttons. Select the arrow at the end of a row to expand it into
its recent thread previews, and again to fold it. While a filter or search is active, matching rows open
by themselves.

- **Defaults** in the page header opens a sheet with the settings that apply to every project: **Add project starts in**,
  **Clone into host folders** and **Import conversations**. Press Esc to close it.
- **Project settings** in a row's menu opens that project's name, icon, checkouts, repositories and actions in a sheet.
  The address becomes `/projects?project=<id>`, so the link opens the same sheet.

**Settings → Projects** no longer exists on web and desktop. Old links to it, and settings search results for
these fields, open the Projects page with the right sheet. Mobile keeps its own **Settings → Projects**.
