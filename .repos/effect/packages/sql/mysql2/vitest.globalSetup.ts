import { MySqlContainer } from "@testcontainers/mysql"
import type { TestProject } from "vitest/node"

declare module "vitest" {
  export interface ProvidedContext {
    readonly mysqlUrl: string
  }
}

// One server for every integration file. Each MysqlDatabase.layer build
// creates its own database on it, so files can run in parallel. Commits skip
// the disk flush, which the throwaway server does not need.
export default async function setup(project: TestProject) {
  const container = await new MySqlContainer("mysql:lts").withCommand([
    "--innodb-flush-log-at-trx-commit=0",
    "--sync-binlog=0"
  ]).withHealthCheck({
    test: [
      "CMD-SHELL",
      "MYSQL_PWD=\"$MYSQL_ROOT_PASSWORD\" mysqladmin ping --protocol TCP --host 127.0.0.1 --user root --silent"
    ],
    interval: 250,
    timeout: 1000,
    retries: 1000
  }).start()
  // The test user creates its own test_* databases and can see lock waits.
  const user = `'${container.getUsername()}'@'%'`
  await container.executeQuery(
    `GRANT ALL ON \`test\\_%\`.* TO ${user}; GRANT SELECT ON performance_schema.* TO ${user}`,
    [],
    true
  )
  project.provide("mysqlUrl", container.getConnectionUri())
  return () => container.stop().then(() => undefined)
}
