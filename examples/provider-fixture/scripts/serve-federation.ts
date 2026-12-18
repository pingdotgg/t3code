// oxlint-disable effecttsgo/global-console -- CLI diagnostics for the independently served test artifact.
import { serveFixtureArtifacts } from "./artifacts.ts";

const port = Number(process.argv[2] ?? "3102");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("The artifact server port must be an integer between 1 and 65535.");
}
const server = await serveFixtureArtifacts(port);
console.log(`Fixture Node artifact: ${server.entry}`);
console.log(`Provider descriptor: t3 plugins add ${server.providerUrl}`);
const stop = (exitCode: number) => {
  void server.close().then(
    () => {
      process.exitCode = exitCode;
    },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
};
process.once("SIGINT", () => stop(130));
process.once("SIGTERM", () => stop(143));
