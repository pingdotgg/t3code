import { Schema } from "effect"

// The Markdown vocabulary of the guides, shared by the build and the view.
// `vite.config.ts` passes it to the plugin, which rejects a guide that uses an
// unknown island or attribute. The page passes it to `Markdown.islandsFor`,
// which decodes the attributes it renders. Keep it in its own module so the
// Vite config doesn't import any components.

// An island is a component placed in the prose with a directive:
// `::NoteActivity{note="n1"}` on its own line, or `:::Callout{tone="tip"}`
// ... `:::` around Markdown it wraps. Attributes are strings, so use
// transforming Schemas such as `Schema.NumberFromString` for other types.
export const GuideIslands = {
  Callout: Schema.Struct({ tone: Schema.Literals(["tip", "warning"]) }),
  NoteActivity: Schema.Struct({ note: Schema.String })
}

// Flat `key: value` lines between `---` fences. A field the struct doesn't
// know fails the build.
export const GuideFrontmatter = Schema.Struct({
  title: Schema.String,
  summary: Schema.optionalKey(Schema.String)
})
