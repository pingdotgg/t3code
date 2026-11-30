# Project board

The board is fork state. It is not an orchestration command stream.

`projection_projects.board_items_json` is the V1 snapshot. Fork migration `3_BoardItems` copies it once into `fork_board_items` and leaves the JSON column in place. A later edit of a card does not write the JSON column again. If `fork_board_items` already has rows, the copy does not run.

`BoardService` is the read and write path. Clients subscribe with `board.subscribe` and mutate with `board.upsert`, `board.handoff`, `board.archive`, `board.restore`, and `board.delete`. Those methods are merged into `WsRpcGroup` before scope checks. Listing is a read scope. Changes are an operate scope.

The same service backs the `board_*` MCP tools, so Jcode, Claude, and Codex see one board. A write publishes to every subscriber, which is how a second client updates without a reload.

When the board has active cards, the turn-start prompt includes the digest on a thread's first turn and again only when a card is added, removed, renamed, or changes status (in-memory per server process, see `turnContextPrompt.ts`). The digest prints 8-character card ids; board MCP tools accept a unique prefix as well as the full id (`findProjectBoardItem`). `board_digest` and the command palette can still insert it into the composer.

When the user's message names a card by id, that turn carries the card's brief and latest handoff instead of the digest, once per thread and card, and the server moves a backlog or ready card to in progress with the thread as its executor. The agent then needs one closing `board_handoff` with a status. This exists for cost: an agent left to read the card and move its status itself spends several extra model round trips per card, each rereading the whole context. The board Start button sends only the card id and title for the same reason.
