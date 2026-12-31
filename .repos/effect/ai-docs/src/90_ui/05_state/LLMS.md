# Owning and sharing state in Effect UI

Each value has one owner: a caller's prop, a component's Model, a headless
owner of shared state, or an effect Atom.

- **[Who owns the state](./10_who-owns-the-state.ts)**:
  Choose between a controlled prop, the Model and an `initial*` seed, and
  which channel carries what.
- **[Resetting a draft when its value changes](./20_resetting-a-draft.ts)**:
  Keep a draft beside the value it follows, and react to a prop change, which
  sends no message.
- **[Choosing a popup or modal by who closes it](./30_popups-and-modals.ts)**: Choose a popover or dialog mode by who decides when it closes.
- **[Sharing state with descendants](./40_shared-state.ts)**:
  Share an owner's state with its descendants with `shares`, `reads` and
  `$.send`.
- **[Nested owners, optional reads and reports](./50_nested-owners-and-reports.ts)**:
  Owners that read their own kind, derived shares, optional readers and
  `collects` reports.
- **[Sharing effect Atoms with components](./60_sharing-atoms.ts)**:
  Share effect Atoms with components through `UiAtom.share` and
  `UiAtom.family`.
- **[What Back and forward restore](./70_history-restore.ts)**:
  Use `restore` to keep secrets and in-flight state out of what Back and
  forward bring back.
