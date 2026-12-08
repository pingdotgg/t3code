# Dispatch pairs

A dispatch pair is a driver and a supervisor that work through an initiative for you, started from the chat where you planned it. The **driver** does the work, one wave of parts at a time. The **supervisor** checks in on the driver, asks you when a decision is yours, and winds the work down near the budget. Both run as threads under that chat, so you can open either one like any other thread.

A pair runs through dispatch, the `dp` command-line tool, which must be installed on each machine that can run one. Nothing starts on a machine until you choose it.

## Start a pair

Plan the initiative in a chat, then start the pair from the **start card** that appears in the chat. The card shows the ceiling (the most the pair may spend), the driver and supervisor models, and where it will run.

- **Start pair** starts the pair on the chat's own machine.
- **Move to {machine} and start…** appears when you pick a different machine. See [Move the chat to another machine](#move-the-chat-to-another-machine).
- **Not now** leaves the pair proposed. The chat's sidebar row shows **Input** until you start it or decline.

### Pick the machine

The **Run on** picker lists your connected machines with what each one can do for a pair. Pick the one that keeps running while you are away:

- **Starts at boot** or **Starts at login** means the machine's [background service](./background-service.md) brings RuCode back up on its own, so the pair can continue after a restart. Starts at login means the service comes back when you log in, not at boot.
- **Stops when this Mac sleeps** means the pair stops when that Mac sleeps. A Mac doesn't count as unattended, so pick another machine for a pair you want left running overnight.
- **Doesn't start at boot** means the pair stops when that machine restarts. The line links to the service settings if you want to turn it on.

RuCode pre-selects the chat's own machine when it starts unattended and isn't a Mac. If it doesn't, RuCode pre-selects the first machine that does.

A machine can also be unavailable for a pair, and the picker says why:

- **Not connected**, **Dispatch isn't installed**, or **Needs a newer dispatch** means that machine can't run a pair yet.
- **Open this project on {machine} first** means the project has to exist on that machine before the pair can start there.

### Move the chat to another machine

Choosing a machine other than the chat's own moves the chat there first, then starts the pair. The planner thread moves the same way a [thread handoff](./thread-sidebar.md) does, and you see the move in the confirm dialog before anything changes. The pair's driver and supervisor start fresh on the new machine.

If the move fails before anything has started, nothing changes: the card says so and the pair stays ready to start where the chat is. If the move finished but the chat's copy couldn't be cleaned up, the card says the pair started on the new machine. Once the pair starts, the sidebar and the card show where it is running.

If the start fails at the move step, the picker disables every machine except the chat's own and shows dispatch's reason. A move is refused once a seat has launched or the pair was approved, when the project's source grant is missing, or when a part is already past the specced stage.

## Read the pair card

The card sits at the bottom of the planner's chat, where live status already appears.

- **Spend** shows the total against the ceiling, with the percentage.
- **Seat rows** show the driver and the supervisor, each with its status, how long it has been working, and its model.
- **Progress** shows the current wave and how many parts have merged.
- **The pair line** names the one thing that needs attention right now, with the action that helps (see [When the pair is stuck](#when-the-pair-is-stuck)).
- **The machine line** shows where the pair runs and the machine's CPU and memory. It turns to a warning when the machine is under pressure or a gate or job is queued behind others.

On a narrow window the card stacks its parts instead of putting them side by side.

**Machine load** opens by default while a pair runs, because that is what you are most likely to be watching. Turning it off in the thread details stays off.

### Seat statuses

Each seat shows one word:

| Status       | Meaning                                                                      |
| ------------ | ---------------------------------------------------------------------------- |
| **Starting** | The seat is launching.                                                       |
| **Working**  | The seat is running, with how long it has run.                               |
| **Idle**     | The seat is waiting for its next turn.                                       |
| **Decision** | The supervisor has a question that needs you.                                |
| **Paused**   | Supervision is paused, or the pair is paused.                                |
| **Late**     | The supervisor missed its check-in.                                          |
| **Stuck**    | The driver is stuck on a part.                                               |
| **Failed**   | The seat's last run ended with an error, or dispatch marked the pair failed. |
| **Stopped**  | The pair was stopped.                                                        |
| **Done**     | The pair finished and was settled.                                           |

## Switch between seats

The header of any seat in the pair shows a **switcher** with the planner, driver and supervisor. Select one to open it, or use the keyboard:

- **⌘⌥[** and **⌘⌥]** move to the previous and next seat on macOS.
- **Ctrl+Alt+[** and **Ctrl+Alt+]** do the same on Linux and Windows.

The keys stop working while a terminal has focus, so they reach the terminal. The sidebar also lists the seats under their planner, so you can open any seat from there.

On a narrow window the switcher drops its status words first, then its icons, and then folds into a menu. A seat's name never shortens.

## Supervisor notes

When the supervisor sends the driver a note, the note appears in full in a bubble labelled **Supervisor**, so you can read it without opening the driver. Each note shows its read state:

- **Sending** means RuCode has not yet confirmed the note reached the driver.
- **Queued · waiting to be read** means the driver is busy and will read the note when it can.
- **Steer · waiting to be read** means the note was sent into the driver's running turn and will be read there.
- **Read** means the driver has read it.
- **Not delivered** means the note failed to reach the driver.

To send the supervisor a message yourself, open the pair's menu and choose **Message supervisor**.

## Control a pair

The controls sit in the card's menu, the chat's thread menu, and the command palette. They read the same everywhere, in this order:

| Control               | What it does                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pause supervision** | The driver keeps working, with no check-ins until you resume. **Resume supervision** starts check-ins again.                                |
| **Check in now**      | Asks the supervisor to check in now. It is unavailable while supervision is paused.                                                         |
| **Stop pair**         | Asks first. The driver stops now. Parts that are running keep their branches, and the supervisor stops checking in.                         |
| **Settle pair**       | Closes out a stopped pair. It is unavailable while the pair still runs, so stop it first.                                                   |
| **Raise ceiling**     | Opens a box for a new ceiling in dollars, prefilled half again above the current one. Dispatch pauses the pair when it reaches the ceiling. |

**Raise ceiling** is offered only on the pair card and its line, because its number box needs room to show. The menus and command palette offer the other controls.

## When the pair is stuck

When something needs attention, the pair card shows one line at the top, with the one action that helps. The line shows the most urgent problem first:

- **At the ceiling** shows that dispatch has paused the pair. Press **Raise ceiling** to let it continue.
- **Driver stopped with an error** shows the error. Press **Message driver** to tell the driver what to do.
- **Driver stuck on a part** names the part. Press **Check in now** so the supervisor looks at it.
- **Supervisor hasn't checked in** means the check-in is late. Press **Check in now**.
- **Near the ceiling** warns that spend is close to the limit. Press **Raise ceiling** if you want more room.
- **RuCode restarted** means the pair is reconciling which parts finished. No action is needed. **Continued after the restart** means it has resumed.
- **The supervisor needs you** or **Dispatch reports a problem with this pair** means there is a question or a fault for the supervisor. Press **Open supervisor**.
- **Supervision paused** means check-ins are off. Press **Resume supervision**.
- **Pair stopped** means the pair is finished. Press **Settle pair**.

A question from the supervisor shows as its **Decision** status with the question underneath. Its options appear as buttons on the line, recommended option first. Choosing one answers the supervisor.

## What counts as waiting on you

Only two things put a pair in your waiting list:

- A pair proposed in a chat, which shows **Input** in the sidebar until you start or decline it.
- A pair that has reached its ceiling, which shows **Decision** until you raise it.

A supervisor's question is shown on its card and its line, but it doesn't add the chat to the waiting list.

## Pairs started elsewhere

A pair started from a terminal still runs in tmux, the terminal session manager, rather than in RuCode's own process. On the phone, a pair's seats appear as ordinary threads in your list. The phone has no pair card, so use a computer to start, control or settle a pair.

Pair seats keep resetting their agent sessions in place, and an ad hoc driver handover can use [`t3 thread handoff`](./thread-handoff.md#for-scripts-dp-and-dispatch).
