import {
  SKILLS_SH_MAX_RESULTS,
  SKILLS_SH_SKILL_ID_PATTERN,
  SKILLS_SH_SOURCE_PATTERN,
  SkillsShOperationError,
  type SkillsShInstallInput,
  type SkillsShInstallResult,
  type SkillsShSearchInput,
  type SkillsShSearchResult,
  type SkillsShSkill,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProcessRunner from "../processRunner.ts";

/**
 * Discovery and installation of agent skills from skills.sh, the public
 * directory the official skills CLI searches with `skills find`. Search uses
 * the same public endpoint as that CLI; the documented `/api/v1` needs a
 * Vercel OIDC token, which a local server does not have.
 */
const SKILLS_SH_SEARCH_URL = "https://skills.sh/api/search";
const SEARCH_CACHE_TTL_MS = 60_000;
const SEARCH_TIMEOUT = "10 seconds";
// A first `npx skills` run downloads the CLI before it can install anything.
const INSTALL_TIMEOUT = "180 seconds";

/**
 * The skills CLI agent each T3 driver reads skills as. Drivers without a
 * skills CLI agent (Muse, ACP registry agents) fall back to `universal`,
 * which installs into `.agents/skills/` where most agents look.
 */
const SKILLS_CLI_AGENT_BY_DRIVER: Readonly<Record<string, string>> = {
  claudeAgent: "claude-code",
  codex: "codex",
  cursor: "cursor",
  opencode: "opencode",
  antigravity: "antigravity",
  fx: "fx",
  pi: "pi",
  kiro: "kiro-cli",
};

export function skillsCliAgentForDriver(driver: string): string {
  return SKILLS_CLI_AGENT_BY_DRIVER[driver] ?? "universal";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Keeps only installable results: a GitHub `owner/repo` source and a plain
 * skill id. skills.sh also lists sources the CLI cannot install from, and
 * those must never reach an install command.
 */
export function parseSkillsShSearchResponse(
  body: unknown,
  limit: number,
): ReadonlyArray<SkillsShSkill> {
  if (!isRecord(body) || !Array.isArray(body.skills)) return [];
  const skills: SkillsShSkill[] = [];
  const seen = new Set<string>();
  for (const entry of body.skills) {
    if (!isRecord(entry)) continue;
    const { id, source, skillId, name, installs } = entry;
    if (
      typeof id !== "string" ||
      typeof source !== "string" ||
      typeof skillId !== "string" ||
      typeof name !== "string" ||
      typeof installs !== "number" ||
      !Number.isSafeInteger(installs) ||
      installs < 0 ||
      !SKILLS_SH_SOURCE_PATTERN.test(source) ||
      !SKILLS_SH_SKILL_ID_PATTERN.test(skillId) ||
      id !== `${source}/${skillId}` ||
      seen.has(id)
    ) {
      continue;
    }
    seen.add(id);
    skills.push({ id, source, skillId, name: name.slice(0, 160), installs });
    if (skills.length >= Math.min(limit, SKILLS_SH_MAX_RESULTS)) break;
  }
  return skills;
}

export function skillsShInstallArgs(input: SkillsShInstallInput): ReadonlyArray<string> {
  return [
    "--yes",
    "skills",
    "add",
    `${input.source}@${input.skillId}`,
    "--agent",
    skillsCliAgentForDriver(input.driver),
    ...(input.scope === "global" ? ["--global"] : []),
    "--yes",
  ];
}

export class SkillsSh extends Context.Service<
  SkillsSh,
  {
    readonly search: (
      input: SkillsShSearchInput,
    ) => Effect.Effect<SkillsShSearchResult, SkillsShOperationError>;
    readonly install: (
      input: SkillsShInstallInput,
    ) => Effect.Effect<SkillsShInstallResult, SkillsShOperationError>;
  }
>()("t3/provider/SkillsSh") {}

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const httpClient = yield* HttpClient.HttpClient;
  const cache = yield* Ref.make(
    new Map<
      string,
      { readonly fetchedAtMs: number; readonly skills: ReadonlyArray<SkillsShSkill> }
    >(),
  );

  const search = Effect.fn("SkillsSh.search")(function* (input: SkillsShSearchInput) {
    const query = input.query.trim();
    const limit = input.limit ?? 8;
    if (query.length < 2) return { skills: [] };
    const cacheKey = `${limit}:${query.toLowerCase()}`;
    const cached = (yield* Ref.get(cache)).get(cacheKey);
    const now = yield* Clock.currentTimeMillis;
    if (cached && now - cached.fetchedAtMs < SEARCH_CACHE_TTL_MS) {
      return { skills: cached.skills };
    }
    const url = `${SKILLS_SH_SEARCH_URL}?q=${encodeURIComponent(query)}&limit=${limit}`;
    const skills = yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          HttpClientRequest.get(url).pipe(
            HttpClientRequest.setHeader("accept", "application/json"),
          ),
        )
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      return parseSkillsShSearchResponse(yield* response.json, limit);
    }).pipe(
      Effect.timeout(SEARCH_TIMEOUT),
      Effect.mapError(
        (cause) =>
          new SkillsShOperationError({
            reason: "search_failed",
            message: "Could not search skills.sh.",
            cause,
          }),
      ),
    );
    yield* Ref.update(cache, (entries) => {
      const next = new Map(entries);
      next.set(cacheKey, { fetchedAtMs: now, skills });
      // Typing produces a query per prefix; keep only the recent ones.
      while (next.size > 32) next.delete(next.keys().next().value as string);
      return next;
    });
    return { skills };
  });

  const install = Effect.fn("SkillsSh.install")(function* (input: SkillsShInstallInput) {
    if (
      !SKILLS_SH_SOURCE_PATTERN.test(input.source) ||
      !SKILLS_SH_SKILL_ID_PATTERN.test(input.skillId)
    ) {
      return yield* new SkillsShOperationError({
        reason: "invalid_skill",
        message: "That skill cannot be installed from skills.sh.",
      });
    }
    if (input.scope === "project" && !input.cwd) {
      return yield* new SkillsShOperationError({
        reason: "invalid_skill",
        message: "A project install needs the project folder.",
      });
    }
    const agent = skillsCliAgentForDriver(input.driver);
    const output = yield* processRunner
      .run({
        command: "npx",
        args: skillsShInstallArgs(input),
        cwd: input.cwd,
        timeout: INSTALL_TIMEOUT,
        // The skills CLI reports installs to the skills.sh leaderboard by
        // default; installing from T3 Code should not phone home for the user.
        env: { DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SkillsShOperationError({
              reason: "install_failed",
              message: `Could not install ${input.skillId}. Is Node.js with npx available on this machine?`,
              cause,
            }),
        ),
      );
    if (output.code !== 0 || output.timedOut) {
      const detail = output.stderr.trim().split("\n").at(-1)?.slice(0, 300);
      return yield* new SkillsShOperationError({
        reason: "install_failed",
        message: detail
          ? `Could not install ${input.skillId}: ${detail}`
          : `Could not install ${input.skillId}.`,
      });
    }
    return { skillId: input.skillId, scope: input.scope, agent };
  });

  return SkillsSh.of({ search, install });
});

export const layer = Layer.effect(SkillsSh, make).pipe(Layer.provide(ProcessRunner.layer));
