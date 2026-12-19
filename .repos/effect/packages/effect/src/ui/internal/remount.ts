import { TaggedClass } from "../../Data.ts"

// Avoids an import cycle from `devOn.ts` through `Command.ts`.
export class InterruptedByRemount extends TaggedClass("InterruptedByRemount")<{
  readonly message: string
  /** The path of the instance that unmounted. */
  readonly path: string
  /** The new instance's path; a move into or out of a slot changes it. */
  readonly remountedAt: string
  /** The stopped runs, each with the path of the instance that issued it. */
  readonly commands: ReadonlyArray<{ readonly path: string; readonly command: string }>
}> {}
