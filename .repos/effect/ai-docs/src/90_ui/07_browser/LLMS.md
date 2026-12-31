# Browser APIs in Effect UI

Mounts, page-wide keys, canvas, SVG and web components. Each runs through the
runtime, so `view` stays pure and tests need no DOM.

- **[Attaching a third-party widget with a mount](./10_mounts.ts)**:
  Hand an element to an editor library with `Mount.makeStream`, and test it in
  a Scene.
- **[Keyboard shortcuts on the whole page](./20_document-events.ts)**:
  Page-wide keyboard shortcuts with `HtmlSubscription.keySequences`, gated on
  the Model.
- **[Drawing on a canvas](./30_canvas.ts)**:
  Draw the Model with `Canvas.view`, handle pointer drags and animate with
  `onAnimationFrame`.
- **[Icons and charts with SVG](./40_svg.ts)**: SVG builders on `h` for an icon and a labelled progress ring.
- **[Using web components from other libraries](./50_custom-elements.ts)**:
  Use a third-party web component with typed properties and events via
  `Html.customElement`.
- **[Publishing a component as a web component](./60_publishing-web-components.ts)**: Publish a component as a web component with `BrowserHost.defineElement`.
