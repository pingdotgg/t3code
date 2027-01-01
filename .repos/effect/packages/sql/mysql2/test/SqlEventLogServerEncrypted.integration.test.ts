import { Layer } from "effect"
import * as CompactionTest from "effect-test/eventlog/EventLogServerEncryptedCompactionTest"
import * as EncryptedTest from "effect-test/eventlog/EventLogServerEncryptedTest"
import * as SqlEventLogServerEncryptedStorageTest from "effect-test/eventlog/SqlEventLogServerEncryptedStorageTest"
import * as Digest from "effect/crypto/Digest"
import * as EventLogEncryption from "effect/eventlog/EventLogEncryption"
import * as SqlEventLogServerEncrypted from "effect/eventlog/SqlEventLogServerEncrypted"
import { Reactivity } from "effect/reactivity"
import { MysqlDatabase } from "./utils.ts"

EncryptedTest.suite(
  "mysql2",
  SqlEventLogServerEncrypted.layerStorage().pipe(
    Layer.provide([MysqlDatabase.layerClient, Reactivity.layer, EventLogEncryption.layerSubtle, Digest.layerWebCrypto])
  )
)

SqlEventLogServerEncryptedStorageTest.suite("mysql2", MysqlDatabase.layerClient)

CompactionTest.suite(
  "mysql2",
  (options) => SqlEventLogServerEncrypted.layerStorage(options).pipe(Layer.provide(Digest.layerWebCrypto)),
  MysqlDatabase.layerClient
)

SqlEventLogServerEncryptedStorageTest.compactionSuite("mysql2", MysqlDatabase.layerClient)
