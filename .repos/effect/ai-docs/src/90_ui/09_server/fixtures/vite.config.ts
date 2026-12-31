import { markdown } from "effect/ui/html/MarkdownVite"
import { GuideFrontmatter, GuideIslands } from "./guides.ts"

// Compiles every imported `.md` file at build time, so no parser ships to the
// browser, and fails the build on Markdown outside the vocabulary.
export default {
  plugins: [markdown({ islands: GuideIslands, frontmatter: GuideFrontmatter })]
}
