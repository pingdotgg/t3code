import * as SqlEventLogServerUnencryptedStorageTest from "effect-test/eventlog/SqlEventLogServerUnencryptedStorageTest"
import { MysqlDatabase } from "./utils.ts"

SqlEventLogServerUnencryptedStorageTest.suite(
  "sql-mysql2",
  MysqlDatabase.layerClient
)
