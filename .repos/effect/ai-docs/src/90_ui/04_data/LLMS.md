# Loading data in Effect UI components

A component lists the queries it shows in `queries`, and the runtime fetches
and caches them. Fetched data stays in the query results, never in the Model.

- **[Declaring a component's queries](./10_component-queries.ts)**:
  Query entries with args, `queryMany`, debounce, disabling, `waiting` and
  `onChange`.
- **[Following server-pushed data with a stream query](./20_stream-queries.ts)**:
  A `Query.StreamService` over server-pushed changes, shared by several
  filtered views.
- **[Writing to rows of a stream query](./30_stream-writes.ts)**:
  Optimistic writes to rows of a stream query, a version overlay and queued
  renames.
- **[Showing a preview from a list while a detail query loads](./40_preview-from-list.ts)**:
  Show a clicked note's title while its detail query loads. A shared
  `UiAtom` holds the preview outside the detail query's cache.
