# Headless Effect UI components

A headless component owns its Model, `update`, keyboard handling and ARIA but
no markup. It finishes with `parts` instead of `view`, and whoever places it
draws it.

- **[Drawing a headless component](./10_drawing-a-headless-component.ts)**:
  Place a headless `Listbox` with a `view` closure and apply its parts to your
  own markup.
- **[Composing headless components](./20_composing-headless-components.ts)**: Build a headless tag picker on top of the headless `Listbox` with `p.child`.
