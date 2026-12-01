import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as LabServantExec from "../LabServantExec.ts";
import * as LabServantMysql from "../LabServantMysql.ts";
import { copyDatabase } from "./dbcopy.ts";
import { parseEnv } from "./envfile.ts";

/**
 * Runs against the local database server when LABSERVANT_DB_TESTS=1, with the
 * credentials of the checkout in LABSERVANT_DB_SOURCE (or DB_* variables). It only
 * creates and drops its own lsm_itest_* schemas.
 */
const settings = { ...process.env };
const enabled = settings.LABSERVANT_DB_TESTS === "1";

const credentials = Effect.gen(function* () {
  const source = settings.LABSERVANT_DB_SOURCE;
  const values =
    source === undefined
      ? settings
      : parseEnv(yield* (yield* FileSystem.FileSystem).readFileString(`${source}/.env`));
  return {
    host: values.DB_HOST || "127.0.0.1",
    port: values.DB_PORT || "3306",
    user: values.DB_USERNAME || "root",
    password: values.DB_PASSWORD || "",
  };
});

describe("copyDatabase against a real server", () => {
  it.live.skipIf(!enabled)(
    "copies tables, rows, generated columns and foreign keys; skips data where asked",
    () =>
      Effect.gen(function* () {
        const mysql = yield* LabServantMysql.LabServantMysql;
        const exec = yield* LabServantExec.LabServantExec;
        yield* mysql.configure(yield* credentials);
        const source = `lsm_itest_src_${process.pid}`;
        const target = `lsm_itest_dst_${process.pid}`;
        const test = Effect.gen(function* () {
          yield* mysql.query(`CREATE DATABASE ${source}; CREATE DATABASE ${target};`);
          yield* mysql.query(
            [
              "SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO'",
              "CREATE TABLE parents (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(50), note TEXT) ENGINE=InnoDB",
              "CREATE TABLE children (id INT PRIMARY KEY, parent_id INT, price DECIMAL(8,2), doubled DECIMAL(9,2) AS (price * 2) STORED, FOREIGN KEY (parent_id) REFERENCES parents(id)) ENGINE=InnoDB",
              "CREATE TABLE legacy (id INT PRIMARY KEY, value VARCHAR(20)) ENGINE=MyISAM",
              "CREATE TABLE telescope_entries (id INT PRIMARY KEY, payload TEXT) ENGINE=InnoDB",
              "INSERT INTO parents VALUES (0, 'zero', 'tab\\there'), (1, 'one', 'line\\nbreak'), (2, 'two', NULL)",
              "INSERT INTO children (id, parent_id, price) VALUES (1, 1, 2.50), (2, 2, 4.00)",
              "INSERT INTO legacy VALUES (1, 'old')",
              "INSERT INTO telescope_entries VALUES (1, 'history')",
            ].join(";\n"),
            source,
          );
          const result = yield* copyDatabase(
            { mysql, exec },
            { source, target, skipData: ["telescope_entries"] },
          );
          expect(result).toMatchObject({ tables: 4, copied: 3, empty: 1, method: "server" });
          expect(
            yield* mysql.query("SELECT id, name, note FROM parents ORDER BY id", target),
          ).toEqual([
            ["0", "zero", "tab\there"],
            ["1", "one", "line\nbreak"],
            ["2", "two", null],
          ]);
          expect(yield* mysql.value("SELECT SUM(doubled) FROM children", target)).toBe("13.00");
          expect(yield* mysql.value("SELECT value FROM legacy", target)).toBe("old");
          expect(yield* mysql.value("SELECT COUNT(*) FROM telescope_entries", target)).toBe("0");
          expect(
            yield* mysql.value(
              `SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema='${target}'`,
            ),
          ).toBe("1");
          const again = yield* copyDatabase({ mysql, exec }, { source, target }).pipe(Effect.flip);
          expect(again._tag).toBe("LabServantRefusal");
        });
        yield* test.pipe(
          Effect.ensuring(
            mysql
              .query(`DROP DATABASE IF EXISTS ${source}; DROP DATABASE IF EXISTS ${target};`)
              .pipe(Effect.ignore),
          ),
        );
      }).pipe(
        Effect.provide(
          LabServantMysql.layer.pipe(
            Layer.provideMerge(LabServantExec.layer),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});
