## 2026-12-14 — Agents learn where a misplaced tool argument belongs

- T3 tools now refuse an unknown key inside an argument sent as JSON text, such as `delegate_task`'s `target` or `schedule_task`'s `schedule`, as they already did for the same argument sent as an object. Before, the key was dropped and the call ran without it.
- A refused argument now comes with a hint: where its key belongs (`"model" belongs inside "target".`), or the close name the agent likely meant (`Did you mean "target.model" instead of "target.modl"?`). When unknown keys sit in different objects, the message lists the keys each object accepts.
- A call to a linked environment refuses a nested argument that machine's version does not take, even when the caller marked it as safe to leave out. Only a whole top-level argument is left out.
- `delegate_task` describes a workflow participant's `targets`, `differentDriverFrom` and target `environmentId` in its schema, so agents see those rules.
