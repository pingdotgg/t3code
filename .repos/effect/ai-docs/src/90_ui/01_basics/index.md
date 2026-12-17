---
title: "Effect UI components: the basics"
description: "Imports and setup, the shape of a component, naming, Model updates, Commands and view functions."
---

The shape of a component and the conventions every component follows: naming,
Model updates, Commands and view functions.

- `effect/ui`: components, Commands, queries, routing, validation and shared state.
- `effect/ui/html`: HTML elements, the browser host and router, server rendering.
- `effect/ui/kit`: unstyled, accessible components such as `Dialog` and `Select`.
- `effect/ui/testing` and `effect/ui/html/testing`: `Story`, `Scene` and `Play`.

Effect UI requires `strict` and `exactOptionalPropertyTypes` in
`tsconfig.json`. Without `exactOptionalPropertyTypes`, some component types
are inferred too widely and mounting them fails to type-check.

The examples in every Effect UI guide share one notes app in `../fixtures`,
laid out as it would be under `src/` in a real app. Read an example, then the
fixtures it imports.
