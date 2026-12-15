---
title: "Headless Effect UI components"
description: "Components that own behaviour and ARIA but no markup, and how to draw and compose them."
---

A headless component owns its Model, `update`, keyboard handling and ARIA but
no markup. It finishes with `parts` instead of `view`, and whoever places it
draws it.
