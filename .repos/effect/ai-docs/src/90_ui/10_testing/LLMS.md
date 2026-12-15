# Testing Effect UI components

A `Story` drives `update` with messages, a `Scene` drives the rendered view,
and a `Play` mounts the tree on `TestHost`. Write mostly Stories and Scenes,
and a few Plays.

- **[Testing update with a Story](./10_story.ts)**:
  Drive `update` with messages and resolve Commands by hand, with no runtime
  or view.
- **[Exploring every order of messages and results](./20_story-explore.ts)**:
  Check an invariant across every order of messages and results with
  `Story.explore`.
- **[Testing what a user sees with an HtmlScene](./30_scene.ts)**: Type, click and press keys through the real view and query elements by role.
- **[Scenes of parents: query results, children and slots](./40_scene-parent.ts)**: Scenes of parents: `loaded` query results, `childEmit` and slot content.
- **[Testing a Command against a fake service](./50_command.ts)**: Run a `Command.Service` body through its Layer over an in-memory service.
- **[Running a component for real with an HtmlPlay](./60_play.ts)**:
  Mount on `TestHost` with real Commands over test Layers, and move time with
  `TestClock`.
- **[Testing a headless component and its wrapper](./70_headless.ts)**: Test parts with `Story.parts`, and a headless component's wrapper in a Play.
- **[Naming component states with Case](./80_case.ts)**: Name component states once with `Case`, for Plays and the browser workbench.
- **[Testing the whole app: a Play and server rendering](./90_app.ts)**:
  Test the whole app with `Router.memory` and a fake HTTP client, and
  hydration with `ssr`.
- **[Reading a Play's message log and replaying it](./95_timeline.ts)**:
  Read a Play's timeline, check every render timing, and replay with
  `Story.fromLog`.
