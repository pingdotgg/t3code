# Routing in Effect UI apps

A `Route.union` parses and prints typed URLs, the root keeps the current route
in its Model, and each page sets its part of the document head.

- **[Mounting a routed app](./10_routing.ts)**:
  Typed routes, per-page head, and search state in the URL with
  `Router.patchSearch`.
- **[Animating navigation with view transitions](./20_view-transitions.ts)**: Slide pages in the direction of navigation with `$.viewTransition`.
