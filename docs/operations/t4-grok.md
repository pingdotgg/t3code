# Wake Grok Bot from T4

On a Linux or macOS T4 host, you can run a Grok Bot routine when a new task, follow-up or approval decision reaches the built-in `grokBot` inbox. This is optional and consumes Grok usage. T4 sends an empty authenticated POST. Message text, IDs and files stay out of the webhook. The separate [MCP inbox](../user/outside-agents.md#inbox-connections) still shares project details, attachment names and company files with Grok Bot.

1. Connect Grok Bot to this host using the [custom connector](https://docs.grok.com/grok-bot/computer-and-apps) and the [T4 inbox setup](../user/outside-agents.md#inbox-connections). Check that it can collect and answer a task. Use a host where Grok Bot is authorized to read all work in that inbox.
2. Set up one [webhook routine](https://docs.grok.com/grok-bot/routine-triggers) for the bot. Have it collect the `grokBot` inbox once per run and answer through the connector. Leave webhook filters empty. Turn off any scheduled checks for the same inbox.
3. In the routine's Webhook section, copy its POST URL and raw key directly into a private JSON file outside the repository. Never put the key in a chat, command line or project settings. Use a directory owned by the T4 host user with mode `0700` and a regular file owned by that user with mode `0600`.

   ```json
   {
     "url": "<POST URL from the routine>",
     "key": "<key without the Bearer prefix>"
   }
   ```

   T4 accepts HTTPS on `grok.com`, `x.ai` or their subdomains, with a path and no embedded credentials, custom port, query or fragment. It does not follow redirects. Hosts without POSIX user ownership checks cannot use this setup.

4. Set `T4_GROK_CONFIG` to the file's absolute path in the T4 server environment and restart that host. Send a harmless message in a new Grok Bot thread.

**Waiting for Grok Bot** means the routine accepted the request. Only an MCP inbox pickup changes the notice to **Grok Bot picked up the task**. The thread stays open for the answer.

If pickup stalls, check the routine history, paused state, filters, usage limits and connector sign-in. Replace a rotated key in the private file. T4 rereads it on the next new event. After a timeout, verify whether the run started before asking for a manual pickup. T4 never polls, retries the POST or wakes a restored task automatically. While enabled, the inbox also skips timed redelivery of previously collected Grok messages. Check outstanding work with the bot before resubmitting.

To disable the trigger, unset `T4_GROK_CONFIG` and restart the host. Revoke the routine key in Grok to invalidate it. The MCP connector is independent and must be disconnected separately to revoke inbox access.
