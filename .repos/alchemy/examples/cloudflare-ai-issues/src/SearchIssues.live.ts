import * as GitHub from "@alchemy.run/github";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Repo } from "./Repo.ts";
import { SearchIssues } from "./SearchIssues.tool.ts";

/**
 * How `search_issues` searches the repository. It binds GitHub, so it is apart from the tool's declaration: the
 * web app imports the declaration (through the board's model), never this.
 */
export const SearchIssuesLive = SearchIssues.make(
  Effect.gen(function* () {
    const search = yield* GitHub.SearchIssues(yield* Repo);

    return Effect.fn(function* ({ query }) {
      const found = yield* search({ q: query, per_page: 10 }).pipe(Effect.orDie);
      return {
        issues: found.items.map((issue) => ({
          number: issue.number,
          title: issue.title,
          state: issue.state,
        })),
      };
    });
  }),
).pipe(Layer.provide(GitHub.SearchIssuesHttp));
