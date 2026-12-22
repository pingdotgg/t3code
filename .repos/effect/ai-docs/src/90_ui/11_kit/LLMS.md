# Using the Effect UI kit

`effect/ui/kit` has unstyled, accessible components such as `Dialog`, `Select`
and `Field`. You draw each element with your own `h` builders and style it
with classes and data attributes. Each module's JSDoc lists its parts, data
attributes and keys.

- **[Building a dialog from kit parts](./10_dialog-form.ts)**:
  A rename dialog from `Dialog`, `Form`, `Field`, `Input` and `Button`, with
  refused close requests.
- **[Styling the kit once in app view functions](./20_styled-wrappers.ts)**: Style kit components once in the app's own view functions and components.
- **[Showing toasts from components and services](./30_toasts.ts)**:
  Draw `ToastProvider` in the app shell and post toasts from components and
  services.
