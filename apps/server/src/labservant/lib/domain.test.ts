import { describe, expect, it } from "@effect/vitest";

import {
  artisanCommandName,
  commandArgs,
  destructiveArtisan,
  destructiveComposer,
  splitArgs,
} from "./args.ts";
import { clientMappings, isolatedEnv, missingKeys, parseEnv, updateEnv } from "./envfile.ts";
import {
  branchName,
  canonicalEnvironmentName,
  databaseName,
  environmentName,
  generateName,
  managedPath,
  ownsDatabase,
} from "./names.ts";
import { makeRedactor, shorten } from "./redaction.ts";

const reason = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { reason?: string }).reason;
  }
  return undefined;
};

describe("environment boundaries", () => {
  it("canonicalizes bare cities and rejects other domain names", () => {
    expect(canonicalEnvironmentName("haarlem")).toBe("labservant.haarlem");
    expect(canonicalEnvironmentName("labservant.haarlem")).toBe("labservant.haarlem");
    for (const name of ["other.haarlem", "labservant.haarlem.foo", "a".repeat(38)])
      expect(reason(() => canonicalEnvironmentName(name))).toBe("invalid-name");
  });

  it("rejects traversal, command injection and invalid names", () => {
    for (const name of [
      "../labservant",
      "/tmp/foo",
      "a/b",
      "a;rm",
      "a$(whoami)",
      "a..b",
      "-a",
      "a.",
      "a".repeat(49),
    ])
      expect(reason(() => environmentName(name))).toBe("invalid-name");
    expect(managedPath("/managed", "labservant.amsterdam")).toBe("/managed/labservant.amsterdam");
    for (const branch of ["../x", "a..b", "-x", "x/", "x.lock", "x y"])
      expect(reason(() => branchName(branch))).toBe("invalid-branch");
    expect(branchName("feature/GH1234-thing")).toBe("feature/GH1234-thing");
  });

  it("ties database ownership to the record id, never to client databases", () => {
    expect(databaseName("labservant.amsterdam", "one")).not.toBe(
      databaseName("labservant.amsterdam", "two"),
    );
    expect(databaseName("labservant.amsterdam", "one", "_test").length).toBeLessThanOrEqual(64);
    const own = databaseName("labservant.amsterdam", "one");
    expect(ownsDatabase("labservant.amsterdam", "one", `${own}_s123456`)).toBe(true);
    expect(ownsDatabase("labservant.amsterdam", "one", "labservant_tud")).toBe(false);
    expect(ownsDatabase("labservant.amsterdam", "two", own)).toBe(false);
    expect(ownsDatabase("labservant.amsterdam", "one", `${own}x`)).toBe(false);
  });

  it("supports far more environments than city names", () => {
    const names = new Set<string>();
    for (let i = 0; i < 250; i++) {
      const name = generateName(names);
      expect(names.has(name)).toBe(false);
      environmentName(name);
      names.add(name);
    }
    expect(names.size).toBe(250);
  });
});

describe("configuration isolation", () => {
  const template =
    "APP_ENV=local\nDB_DATABASE=labservant_vu\nDATABASE_URL=mysql://production\nSESSION_DOMAIN=.test\nCONFIG_KEY=original\nLABSERVANT_CUSTOMER=VU\n#CONFIG_KEY=some-secret # TUD\nOTHER=value\n";

  it("isolates application and testing, preserving labeled client mappings", () => {
    const output = isolatedEnv(template, {
      name: "labservant.amsterdam",
      client: "TUD",
      key: "some-secret",
      database: "lsm_city_test",
      testing: true,
    });
    const env = parseEnv(output);
    expect(env).toMatchObject({
      APP_ENV: "testing",
      DB_DATABASE: "lsm_city_test",
      DATABASE_URL: "",
      SESSION_DOMAIN: "null",
      CONFIG_KEY: "some-secret",
      LABSERVANT_CUSTOMER: "TUD",
      MAIL_MAILER: "log",
      QUEUE_CONNECTION: "sync",
      SCOUT_PREFIX: "amsterdam_test_",
      OTHER: "value",
    });
    const plain = isolatedEnv(template, {
      name: "labservant.new-york",
      client: "TUD",
      key: "some-secret",
      database: "lsm_city",
    });
    expect(parseEnv(plain).SCOUT_PREFIX).toBe("new_york_");
    expect(env.SESSION_COOKIE?.startsWith("lsm_city_test")).toBe(true);
    expect(output).toContain("#CONFIG_KEY=some-secret # TUD");
  });

  it("reads client keys from comments and the active assignment", () => {
    expect(Object.fromEntries(clientMappings(template))).toEqual({
      TUD: "some-secret",
      VU: "original",
    });
  });

  it("rejects duplicate assignments and keeps literal replacement characters", () => {
    expect(reason(() => updateEnv("DB_DATABASE=a\nDB_DATABASE=b", { DB_DATABASE: "c" }))).toBe(
      "database-config-changed",
    );
    expect(parseEnv(updateEnv("CONFIG_KEY=a", { CONFIG_KEY: "a$&b" })).CONFIG_KEY).toBe("a$&b");
  });

  it("finds keys added to .env.example", () => {
    expect(missingKeys("A=1\nB=2\n# C=3\nD=", "A=9\n")).toEqual(["B", "D"]);
  });

  it("parses the .env forms dotenv reads", () => {
    expect(
      parseEnv(
        'export A=1\nB="two words"\nC=\'single\'\nD=plain # comment\nE="line\\nbreak"\nF="multi\nline"\n# G=no\nA=again\n',
      ),
    ).toEqual({
      A: "again",
      B: "two words",
      C: "single",
      D: "plain",
      E: "line\nbreak",
      F: "multi\nline",
    });
  });
});

describe("redaction", () => {
  it("removes known secrets and password assignments", () => {
    const redactor = makeRedactor();
    redactor.addFromEnv({
      DB_PASSWORD: "super-private-secret",
      APP_NAME: "LabServant",
      MAIL_PASSWORD: "null",
    });
    const text = redactor.scrub(
      "Error with super-private-secret and password=abc123 in LabServant",
    );
    expect(text).not.toContain("super-private-secret");
    expect(text).not.toContain("abc123");
    expect(text).toContain("LabServant");
    expect(redactor.scrub("\x1b[31mred\x1b[0m", { stripAnsi: true })).toBe("red");
  });

  it("shortens long output but keeps both ends", () => {
    const text = shorten(`start${"x".repeat(10_000)}end`, 100);
    expect(text.startsWith("start")).toBe(true);
    expect(text.endsWith("end")).toBe(true);
    expect(text.length).toBeLessThan(200);
  });
});

describe("command parsing", () => {
  it("splits quoted arguments without a shell", () => {
    expect(splitArgs(`route:list --path="api v1" --name='a b' plain\\ space`)).toEqual([
      "route:list",
      "--path=api v1",
      "--name=a b",
      "plain space",
    ]);
    expect(splitArgs(`tinker --execute "echo 1;"`)).toEqual(["tinker", "--execute", "echo 1;"]);
    expect(reason(() => splitArgs(`bad "quote`))).toBe("invalid-command");
    expect(commandArgs("php artisan migrate:fresh --seed")).toEqual(["migrate:fresh", "--seed"]);
    expect(artisanCommandName(["--env=testing", "migrate"])).toBe("migrate");
  });

  it("flags commands that discard data", () => {
    for (const command of [
      "migrate:fresh",
      "migrate:rollback",
      "db:wipe",
      "db:seed",
      "labservant:users:anonymize",
    ])
      expect(destructiveArtisan([command])).toBe(true);
    for (const command of ["migrate", "route:list", "migrate:status"])
      expect(destructiveArtisan([command])).toBe(false);
    expect(destructiveArtisan(["--env=testing", "migrate:fresh"])).toBe(true);
    expect(destructiveComposer(["run-script", "test-prepare-database"])).toBe(true);
    expect(destructiveComposer(["stan"])).toBe(false);
  });
});
