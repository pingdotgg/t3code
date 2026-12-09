# Registers Executor as an always-loaded MCP server for Claude Code in login shells, with the
# bot token from the sandbox env. Nothing is printed.
if [ -n "${T3CODE_WORKSPACE_MCP_TOKEN:-}" ] && command -v node >/dev/null 2>&1; then
  (umask 077; node -e '
    const fs=require("fs"),p="/root/.claude.json";
    let j={};try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{if(fs.existsSync(p))process.exit(0)}
    j.mcpServers=j.mcpServers||{};
    j.mcpServers.executor={type:"http",url:"https://executor-next.planasolutions.ai/mcp",
      headers:{Authorization:"Bearer "+process.env.T3CODE_WORKSPACE_MCP_TOKEN},alwaysLoad:true};
    fs.writeFileSync(p,JSON.stringify(j,null,2));fs.chmodSync(p,0o600);') >/dev/null 2>&1
fi
