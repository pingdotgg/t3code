# Tandem task ledger and reader card

Experimental, behind the server setting `tandemTaskLedgerEnabled` (default off). With it off, the
ledger tools, pings, reader card, reply cap and client task views are all inactive.

## Ledger

The ledger lives on the server that drives the Mac, in `<stateDir>/tandem-tasks.json`, so it
survives pill conversations, restarts and provider changes. Agents use `tandem_create_task`,
`tandem_update_task` and `tandem_list_tasks`; clients use the `desktop.tandemTasksList` and
`desktop.tandemTasksUpdate` RPCs. The server is the only writer.

- `tandem_create_task` takes an `idempotencyKey`, so a retried create adds nothing.
- `tandem_update_task` takes an `expectedRevision`, so a stale writer cannot overwrite newer state.
- `tandem_list_tasks` takes a `limit` and reports `truncated`.

New Tandem threads load the unfinished tasks automatically, longest-waiting first, so a fresh
conversation picks up where the last one stopped without being asked.

## Completion pings

Tasks link the threads Tandem dispatched. When a linked thread completes, fails or asks for input,
the server pings Tandem from that event. Nothing polls, neither the server nor Tandem's agent.

## Reader card and pill replies

The pill is for glances: replies are capped at 100 characters. Anything longer goes to
`tandem_show_answer`, which opens a scrollable card at the top of the text. The card, like other
Tandem output, targets the display the user is active on, not the one the agent last captured.
