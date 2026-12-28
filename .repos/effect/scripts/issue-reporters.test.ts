import { assert, describe, it } from "@effect/vitest"
import { addReporterSection, fetchPullRequests, type Issue, type PullRequest } from "./issue-reporters.ts"

const issue = (number: number, login: string, authorAssociation = "CONTRIBUTOR", repo = "Effect-TS/effect"): Issue => ({
  number,
  author: { login },
  authorAssociation,
  repository: { nameWithOwner: repo }
})

const pullRequests = (
  ...prs: ReadonlyArray<readonly [number, string, string, ReadonlyArray<Issue>]>
): Map<number, PullRequest> =>
  new Map(prs.map(([number, login, authorAssociation, issues]) => [number, {
    author: { login },
    authorAssociation,
    issues
  }]))

const line = (number: number) =>
  `- [#${number}](https://github.com/Effect-TS/effect/pull/${number}) [\`abc1234\`](https://github.com/Effect-TS/effect/commit/abc1234) - Change.\n`

describe("addReporterSection", () => {
  it("thanks reporters of issues closed by maintainer pull requests in effect@4.1.7", () => {
    const changelog = `# effect

## 4.1.7

### Patch Changes

${line(10972).replace("Change.", "Follows up on [#5](https://github.com/Effect-TS/effect/pull/5).")}
${line(10939)}
${line(10982)}
${line(10962)}
${line(10967)}
${line(10961)}
## 4.1.6

### Patch Changes
`
    // Real 4.1.7 data, plus issues that must be skipped
    const result = addReporterSection(
      changelog,
      "4.1.7",
      pullRequests(
        [10972, "effect-bot", "MEMBER", [
          issue(10964, "RhysSullivan"),
          issue(2, "tim-smart", "MEMBER"),
          issue(3, "effect-bot"),
          issue(4, "someone", "CONTRIBUTOR", "Effect-TS/language-service")
        ]],
        [10939, "RhysSullivan", "CONTRIBUTOR", [issue(10938, "RhysSullivan"), issue(7, "someone")]],
        [10982, "effect-bot", "MEMBER", [issue(10958, "RhysSullivan")]],
        [10962, "effect-bot", "MEMBER", [issue(10948, "RhysSullivan")]],
        [10967, "gcanti", "MEMBER", [issue(10915, "dmmulroy")]],
        [10961, "effect-bot", "MEMBER", [issue(10950, "RhysSullivan")]],
        [5, "effect-bot", "MEMBER", [issue(6, "someone")]]
      )
    )

    assert.strictEqual(
      result,
      changelog.replace(
        "\n## 4.1.6",
        `
### Thanks to these issue reporters

- @RhysSullivan for [#10948](https://github.com/Effect-TS/effect/issues/10948), [#10950](https://github.com/Effect-TS/effect/issues/10950), [#10958](https://github.com/Effect-TS/effect/issues/10958), [#10964](https://github.com/Effect-TS/effect/issues/10964)
- @dmmulroy for [#10915](https://github.com/Effect-TS/effect/issues/10915)

## 4.1.6`
      )
    )
    assert.strictEqual(addReporterSection(result, "4.1.7", new Map()), result)
  })
})

describe("fetchPullRequests", () => {
  it("fetches every page of closing issues with bounded concurrency", async () => {
    const numbers = Array.from({ length: 242 }, (_, i) => i + 1)
    let active = 0
    let peak = 0
    const result = await fetchPullRequests(numbers, async (_query, { after, number }) => {
      peak = Math.max(peak, ++active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active--
      const hasNextPage = number === 1 && after === null
      return {
        repository: {
          pullRequest: {
            author: { login: "effect-bot" },
            authorAssociation: "MEMBER",
            closingIssuesReferences: {
              nodes: [issue(after === null ? (number as number) * 10 : 11, after === null ? "first" : "second")],
              pageInfo: { hasNextPage, endCursor: hasNextPage ? "cursor" : null }
            }
          }
        }
      }
    })
    assert.deepStrictEqual(result.get(1)?.issues, [issue(10, "first"), issue(11, "second")])
    assert.deepStrictEqual([...result.keys()].sort((a, b) => a - b), numbers)
    assert.isAtMost(peak, 10)
  })
})
