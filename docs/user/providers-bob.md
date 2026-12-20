# IBM Bob

Run [Bob Shell](https://bob.ibm.com/docs/shell) in T3 Code with your IBM Bob account, custom modes, skills, and MCP config.

## Set up IBM Bob

1. Install Bob Shell 2.1.0 or later (needs Node.js 24+) on the server machine:
   - macOS / Linux: `curl -fsSL https://bob.ibm.com/download/bobshell.sh | bash`
   - Windows (PowerShell): `powershell -ep Bypass "iwr https://bob.ibm.com/download/bobshell.ps1 -OutFile $env:TMP\bob.ps1; &$env:TMP\bob.ps1"`
   - npm: `npm install --registry=https://registry.npmjs.org/ --allow-scripts=@officecli/officecli -g @ibm/bob`
2. Run `bob` and `/login` as the user running T3 Code (or set `BOB_API_KEY`; see [Enterprise](#enterprise)).
3. Open **Settings → Providers**, enable **IBM Bob**, and refresh. Set **Binary path** if `bob` isn't on `PATH`.

- **Sign-in**: T3 Code reads Bob's sign-in state and never starts a browser login itself. On a remote or headless server, the sign-in page redirects to `http://127.0.0.1:<port>/bob-callback` on that server: set `SSO_PORT` and forward that port over SSH, or use an API key.
- **License**: On a new install, your first message shows Bob's license question. Accept it to continue; T3 Code never accepts it for you.
- **Updates**: **Update now** works when npm, pnpm, Yarn, Bun, Volta, or Vite+ installed Bob. Bob has no update command of its own, so update other installs on the host.

## Models and modes

- **Models**: Bob chooses its own model, so there is one entry, **Bob default**.
- **Modes**: Pick Agent, Plan, Ask, your custom modes, or modes from Bob packages under **Mode** in the model picker. Custom and package modes appear after the first Bob session since the server started. T3 Code's plan mode toggle isn't shown for Bob; use Bob's **Plan** mode.

## Permission modes

- **Supervised**: Bob asks before edits and commands; reads run without asking. Answer with **Allow once**, **Always allow**, or **Reject**.
- **Full access**: Bob approves tool calls itself. It still asks you about commands it flags, changes to its own settings, and paths outside the workspace.

Other modes fall back to Supervised. **Always allow** saves the approval for that Bob task; for a tool from an MCP server T3 Code added, Bob also saves it in its settings.

## Steering, forks, and limitations

- **Steering**: Not supported mid-turn. A follow-up restarts the turn or waits in the queue.
- **Forking**: Starts a new Bob session with the conversation's context.
- **Compaction**: Bob compacts on its own; `/compact` is not supported.
- **Subagents**: Each shows its task and its reply; the steps in between aren't shown.
- **Skills and MCP**: Bob's skills and MCP prompts appear as slash commands, and Bob gets T3 Code's MCP tools.
- **Not available**: Bob as a model for titles and commit messages.

## Bobalytics

The **Bobalytics** link in the sidebar footer appears once IBM Bob is enabled. It shows what Bob has recorded on the server machine: Bobcoins spent, spend over time, and figures per project, thread, and tool, including each thread's context use.

- **What it covers**: Every Bob task on that machine, including ones started in Bob Shell outside T3 Code. Opening the page reads Bob's saved tasks; it sends no prompt and spends no Bobcoins.
- **Who sees it**: Only clients allowed to manage providers.
- **What it is not**: IBM's own [Bobalytics](https://bob.ibm.com/docs/ide/features/bobalytics) dashboard. Bob factor, activity rate, budgets, and team views stay there.

## Enterprise

- **API key**: Create a key with the **Inference** scope at [bob.ibm.com](https://bob.ibm.com) and set `BOB_API_KEY` in the instance's environment variables. A General key needs a team ID, which T3 Code can't pass to Bob.
- **On-premises gateway**: Set `BOB_GATEWAY_URL` in the instance's environment variables. The provider card shows the endpoint in use.
- **Proxy and certificates**: Add `HTTPS_PROXY` or `HTTP_PROXY`, and `NODE_EXTRA_CA_CERTS` for a custom CA, to the instance's environment variables.
- **Multiple instances**: Instances share the machine's Bob login (`~/.bob`) unless given their own API key.
- **Teams**: Switch with `/team` in Bob Shell. T3 Code has no team picker, because switching applies to your whole account and stops running turns.
- **Managed policy**: Bob's own policy file (`/etc/bob/policy.json`) keeps applying. T3 Code's [managed policy](./managed-policy.md#providers) can allow or block the `bob` driver.
