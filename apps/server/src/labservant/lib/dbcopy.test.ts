import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { isLabServantRefusal } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as LabServantExec from "../LabServantExec.ts";
import * as LabServantMysql from "../LabServantMysql.ts";
import { copyDatabase } from "./dbcopy.ts";

const SOURCE = "lsm_src";
const TARGET = "lsm_dst";

/** A server whose source schema holds three tables, one with a generated column. */
function scriptedServer(targetTables: string) {
  const batch: string[] = [];
  const sessions: string[][] = [];
  const fake = LabServantExec.makeFake({
    run: {
      mysql: (call) =>
        Effect.sync(() => {
          const query = call.input ?? "";
          batch.push(query);
          if (query.includes(`table_schema='${TARGET}'`)) return targetTables;
          if (query.includes("information_schema.views")) return "0\n";
          if (query.startsWith("SELECT table_name, COALESCE"))
            return "parents\t300\nchildren\t500\ntelescope_entries\t100\n";
          if (query.includes("GENERATED")) return "children\t`id`,`parent_id`,`price`\n";
          return "";
        }),
    },
    spawn: {
      mysql: ({ input, stdout }) => {
        const statements: string[] = [];
        sessions.push(statements);
        return input.pipe(
          Stream.splitLines,
          Stream.runForEach((line) => {
            const marker = /^SELECT '(__t3_lsm_\d+__)';$/.exec(line);
            if (marker !== null) return stdout(`${marker[1]}\n`);
            statements.push(line);
            const show = /^SHOW CREATE TABLE `lsm_src`\.`(\w+)`;$/.exec(line);
            return show === null
              ? Effect.void
              : stdout(`${show[1]}\tCREATE TABLE \`${show[1]}\` (\\n  \`id\` int\\n)\n`);
          }),
          Effect.as(0),
        );
      },
    },
  });
  return { fake, batch, sessions };
}

const withMysql = <A, E>(
  fake: LabServantExec.FakeExec,
  body: (services: {
    readonly mysql: LabServantMysql.LabServantMysql["Service"];
    readonly exec: LabServantExec.LabServantExec["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const mysql = yield* LabServantMysql.LabServantMysql;
    const exec = yield* LabServantExec.LabServantExec;
    yield* mysql.configure({ host: "127.0.0.1", port: "3306", user: "root", password: "pw" });
    return yield* body({ mysql, exec });
  }).pipe(
    Effect.provide(
      LabServantMysql.layer.pipe(
        Layer.provideMerge(fake.layer),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

describe("copyDatabase", () => {
  it.effect(
    "recreates tables and copies rows on parallel sessions, naming generated columns and skipping data where asked",
    () => {
      const { fake, sessions } = scriptedServer("0\n");
      return withMysql(fake, (services) =>
        Effect.gen(function* () {
          const result = yield* copyDatabase(services, {
            source: SOURCE,
            target: TARGET,
            skipData: ["telescope_entries"],
          });
          expect(result).toMatchObject({ tables: 3, copied: 2, empty: 1, method: "server" });
          // Two tables to copy, so two sessions; every session starts READ COMMITTED.
          expect(sessions).toHaveLength(2);
          for (const statements of sessions)
            expect(statements).toContain("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;");
          const all = sessions.flat();
          expect(all).toContain("USE `lsm_dst`;");
          expect(all).toContain("CREATE TABLE `telescope_entries` (");
          expect(all.filter((line) => line.startsWith("INSERT")).sort()).toEqual([
            "INSERT INTO `lsm_dst`.`children` (`id`,`parent_id`,`price`) SELECT `id`,`parent_id`,`price` FROM `lsm_src`.`children`;",
            "INSERT INTO `lsm_dst`.`parents` SELECT * FROM `lsm_src`.`parents`;",
          ]);
          expect(all.some((line) => /IMPORT TABLESPACE/i.test(line))).toBe(false);
          expect(fake.calls.filter((call) => call.argv.includes("--unbuffered"))).toHaveLength(2);
        }),
      );
    },
  );

  it.effect("refuses a target that already has tables", () => {
    const { fake, sessions } = scriptedServer("2\n");
    return withMysql(fake, (services) =>
      Effect.gen(function* () {
        const error = yield* copyDatabase(services, { source: SOURCE, target: TARGET }).pipe(
          Effect.flip,
        );
        expect(isLabServantRefusal(error) && error.reason).toBe("database-config-changed");
        expect(sessions).toEqual([]);
      }),
    );
  });

  it.effect("a statement error ends the session with the client's message", () => {
    const fake = LabServantExec.makeFake({
      spawn: {
        mysql: ({ stderr }) =>
          stderr("ERROR 1146 (42S02): Table 'x' doesn't exist\n").pipe(Effect.as(1)),
      },
    });
    return withMysql(fake, ({ mysql }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* mysql.session;
          const error = yield* session.run("SELECT * FROM x").pipe(Effect.flip);
          expect(error._tag).toBe("LabServantCommandError");
          expect(error._tag === "LabServantCommandError" && error.output).toContain("ERROR 1146");
        }),
      ),
    );
  });
});
