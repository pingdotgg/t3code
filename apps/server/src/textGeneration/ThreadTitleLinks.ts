import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { scriptPunctuationAfterAscii } from "@t3tools/shared/markdownLinks";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";

const encodeSubject = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String, body: Schema.String })),
);

export const resolveThreadTitleLinks = Effect.fn("resolveThreadTitleLinks")(function* (input: {
  message: string;
  cwd: string;
}) {
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const seen = new Set<string>();
  const links = new Map<
    string,
    NonNullable<Effect.Success<ReturnType<typeof providers.resolveLink>>>
  >();
  yield* Effect.gen(function* () {
    for (const match of input.message.matchAll(/https:\/\/[^\s<>|"')\]`]+/gi)) {
      // `new URL` reads a full-width dot in the host as a dot and `\` as `/`, so scan only after the host.
      const hostEnd = match[0].slice("https://".length).search(/[/\\?#]/);
      const afterHost = hostEnd >= 0 ? hostEnd + "https://".length : -1;
      const end = afterHost >= 0 ? scriptPunctuationAfterAscii(match[0].slice(afterHost)) : -1;
      const cut = end > 0 ? match[0].slice(0, afterHost + end) : match[0];
      const candidate = cut.replace(/[.,:;!?*।॥]+$/, "");
      if (!URL.canParse(candidate)) continue;
      const url = new URL(candidate);
      url.hash = "";
      url.search = "";
      if (seen.has(url.href)) continue;
      seen.add(url.href);
      // Resolving loads the host's driver on first use, which must not hold up or fail the title.
      const lookup = yield* providers
        .resolveLink({ cwd: input.cwd, url })
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (!lookup) continue;
      links.set(url.href, lookup);
      if (links.size === 2) break;
    }
  }).pipe(Effect.timeoutOption("3 seconds"));
  const subjects = yield* Effect.forEach(
    links,
    ([url, lookup]) =>
      lookup.pipe(
        Effect.flatMap((subject) =>
          encodeSubject({
            title: subject.title.slice(0, 300).replace(/\p{Surrogate}$/u, ""),
            body: subject.body?.slice(0, 1_200).replace(/\p{Surrogate}$/u, "") ?? "",
          }),
        ),
        Effect.map((summary) => `${url}\n${summary}`),
        Effect.timeout("3 seconds"),
        Effect.orElseSucceed(() => `${url}: unavailable`),
      ),
    { concurrency: 2 },
  );
  return subjects.length > 0 ? subjects.join("\n\n") : undefined;
});
