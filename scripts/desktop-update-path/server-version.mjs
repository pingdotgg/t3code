// Asks each loopback port for the T3 environment descriptor and prints the server version found.
// Exits 0 only when a port answers with the expected version.
//   node server-version.mjs <expected-version> <port> [port ...]
const [expected, ...ports] = process.argv.slice(2);
let matched = false;
for (const port of new Set(ports)) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      console.log(`port ${port}: HTTP ${response.status}`);
      continue;
    }
    const descriptor = await response.json();
    console.log(
      `port ${port}: serverVersion=${descriptor.serverVersion} environmentId=${descriptor.environmentId}`,
    );
    if (descriptor.serverVersion === expected) matched = true;
  } catch (error) {
    console.log(`port ${port}: ${error.message}`);
  }
}
process.exit(matched ? 0 : 1);
