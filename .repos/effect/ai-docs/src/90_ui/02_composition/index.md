---
title: "Composing Effect UI components"
description: "Children and their events, providing Layers, slots, bound children, code splitting and project structure."
---

A parent declares children in its view, passes them props and maps their
events to its own messages. Each component provides its own Layers with
`Component.provide`.
