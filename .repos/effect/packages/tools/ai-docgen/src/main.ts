#!/usr/bin/env node
/**
 * @since 4.0.0
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Array from "effect/Array"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { pipe } from "effect/Function"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as String from "effect/String"
import * as Yaml from "yaml"

const directory = Argument.Directory("directory", { mustExist: true })

const output = Flag.Path("output").pipe(
  Flag.withAlias("o"),
  Flag.withDescription("Output file path")
)

const watch = Flag.Boolean("watch").pipe(
  Flag.withAlias("w"),
  Flag.withDescription("Watch for file changes and regenerate documentation"),
  Flag.withDefault(false)
)

// The name of the file a guide directory is rendered to.
const guideFileName = "LLMS.md"

interface RenderOptions {
  // Links are written relative to this directory.
  readonly linkBase: string
  // The heading prefix for inlined examples.
  readonly heading: string
}

Command.make("effect-ai-docgen", { directory, output, watch }).pipe(
  Command.withHandler(Effect.fnUntraced(function*({ directory, output, watch }) {
    const fs = yield* FileSystem.FileSystem
    const pathService = yield* Path.Path
    const options: RenderOptions = { linkBase: pathService.dirname(output), heading: "###" }
    const markdown = yield* directoryToMarkdown(directory, options)
    yield* fs.writeFileString(output, markdown)

    if (!watch) return

    yield* Effect.logInfo("Watching for changes...")

    yield* fs.watch(directory).pipe(
      // Guides are written inside the watched directory.
      Stream.filter((event) => pathService.basename(event.path) !== guideFileName),
      Stream.debounce(1000),
      Stream.tap(() => Effect.logInfo("Changes detected, regenerating documentation...")),
      Stream.switchMap(() =>
        directoryToMarkdown(directory, options).pipe(
          Stream.fromEffect
        )
      ),
      Stream.runForEach(Effect.fn(function*(markdown) {
        yield* fs.writeFileString(output, markdown)
        yield* Effect.logInfo("Documentation updated.")
      }))
    )
  })),
  Command.run({
    version: "0.0.0"
  }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain
)

const Frontmatter = Schema.Struct({
  title: Schema.String,
  description: Schema.String
})

// Reads a directory's `index.md`. Frontmatter marks the directory as a guide.
const readIndex = Effect.fn("readIndex")(function*(directory: string) {
  const pathService = yield* Path.Path
  const fs = yield* FileSystem.FileSystem

  const content = yield* fs.readFileString(pathService.join(directory, "index.md")).pipe(
    Effect.map(normalizeNewlines),
    // Only a missing index is an empty one. Any other failure stops the run.
    Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed(""))
  )
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content)
  if (match === null) {
    return { guide: undefined, body: String.trim(content) } as const
  }
  const guide = yield* Schema.decodeUnknownEffect(Frontmatter)(Yaml.parse(match[1])).pipe(Effect.orDie)
  return { guide, body: String.trim(content.slice(match[0].length)) } as const
})

// Files checked out with CRLF line endings generate the same output.
const normalizeNewlines = String.replaceAll("\r\n", "\n")

const linkItem = (title: string, path: string, description: string | undefined) => {
  const link = `- **[${title}](./${path})**`
  if (!description) return link
  if (!description.includes("\n")) return `${link}: ${description}`
  const indented = description.split("\n").map((line) => `  ${line}`).join("\n")
  return `${link}:\n${indented}`
}

const directoryToMarkdown = Effect.fn("directoryToMarkdown")(
  function*(
    directory: string,
    options: RenderOptions
  ): Effect.fn.Return<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
    const pathService = yield* Path.Path
    const fs = yield* FileSystem.FileSystem

    const indexMd = (yield* readIndex(directory)).body

    const allFiles = yield* fs.readDirectory(directory)
    const hasInlineFiles = allFiles.some((file) => pathService.basename(file).startsWith("0") && /\.tsx?$/.test(file))

    const tsFileContent = yield* Effect.forEach(
      allFiles,
      Effect.fn(function*(file) {
        const filePath = pathService.join(directory, file)
        const stat = yield* fs.stat(filePath)
        const basename = pathService.basename(filePath)

        if (stat.type === "Directory") {
          if (basename === "fixtures") return null

          // A guide is written to its own file and linked from here.
          const { guide } = yield* readIndex(filePath)
          if (guide) {
            const guidePath = pathService.join(filePath, guideFileName)
            const markdown = yield* directoryToMarkdown(filePath, { linkBase: filePath, heading: "##" })
            yield* fs.writeFileString(guidePath, `# ${guide.title}\n\n${markdown}\n`)
            return linkItem(guide.title, pathService.relative(options.linkBase, guidePath), guide.description)
          }

          // An inlined section may have been a guide before.
          yield* fs.remove(pathService.join(filePath, guideFileName), { force: true })
          return `${yield* directoryToMarkdown(filePath, options)}\n`
        } else if (/\.tsx?$/.test(file)) {
          const metadata = yield* tsFileMetadata(filePath)

          if (metadata.fileNameWithoutExt.startsWith("0")) {
            return `${options.heading} ${metadata.title}

${metadata.description ?? ""}

\`\`\`ts
${metadata.content}
\`\`\`
`
          }

          const item = linkItem(
            metadata.title,
            pathService.relative(options.linkBase, filePath),
            metadata.description
          )
          return hasInlineFiles && metadata.fileNameWithoutExt.startsWith("10")
            ? `${options.heading} More examples\n\n${item}`
            : item
        }

        return null
      }),
      { concurrency: 5 }
    ).pipe(
      Effect.map(Array.filter((s): s is string => s !== null && s.trim() !== "")),
      Effect.map(Array.join("\n")),
      Effect.map(String.trim)
    )

    return indexMd ? `${indexMd}\n\n${tsFileContent}` : tsFileContent
  }
)

const tsFileMetadata = Effect.fn("tsFileMetadata")(function*(filePath: string) {
  const pathService = yield* Path.Path
  const fs = yield* FileSystem.FileSystem

  let content = normalizeNewlines(yield* fs.readFileString(filePath))
  const fileNameWithoutExt = pathService.basename(filePath, pathService.extname(filePath))

  let title: string = pipe(
    fileNameWithoutExt,
    String.replaceAll(/^\d+/g, ""),
    String.replaceAll(/[-_]/g, " "),
    String.trim,
    String.capitalize
  )

  const firstDocString = content.indexOf("/**")
  if (firstDocString === -1) {
    return {
      title,
      description: undefined,
      content,
      fileNameWithoutExt
    } as const
  }

  const linesWithComment = content.slice(firstDocString).split("\n")

  let description = ""

  for (let i = 1; i < linesWithComment.length; i++) {
    const line = linesWithComment[i]
    if (!line.startsWith(" *")) break
    if (line.endsWith(" */")) {
      content = linesWithComment.slice(i + 1).join("\n").trim()
      break
    }
    const lineContent = line.replace(/^ \*\s?/, "")
    if (lineContent.startsWith("@title")) {
      title = lineContent.replace("@title", "").trim()
      continue
    }
    description += lineContent + "\n"
  }

  return {
    title,
    description: String.trim(description) || undefined,
    content,
    fileNameWithoutExt
  } as const
})
