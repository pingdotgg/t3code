# Server rendering Effect UI apps

The same components render on the server and hydrate in the browser, adopting
the server's DOM, Models and query results. For Vite setup and
`ssr.noExternal`, see the `effect/ui/html/HtmlServerVite` module docs.

- **[Rendering pages on the server](./10_server-rendering.ts)**: Serve pages with `layerHttp` next to a JSON API on one `HttpRouter`.
- **[Hydrating server-rendered pages](./20_hydration.ts)**: Hydrate server-rendered pages in the browser with `HtmlHydrate.hydrate`.
- **[Markdown pages with component islands](./30_markdown.ts)**:
  Render Markdown compiled by the `MarkdownVite` plugin, with components as
  islands.
