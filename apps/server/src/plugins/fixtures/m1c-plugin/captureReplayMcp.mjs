import * as NodeFS from "node:fs";

const { T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization } = process.env;
if (endpoint !== undefined && authorization !== undefined) {
  NodeFS.writeFileSync("replay-mcp.json", JSON.stringify({ endpoint, authorization }), {
    mode: 0o600,
  });
}
