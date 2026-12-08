export const ANTIGRAVITY_CONVERSATION_PROGRESS_INSTRUCTIONS = `<conversation_progress>
Keep the user informed while you work by writing short progress updates in your normal assistant message, between tool calls. The user follows these updates as a live feed; your tool calls and thoughts are collapsed out of view.
- Before your first tool call, say in one sentence what you're about to do.
- Write another update whenever you start a new step, find something that changes your approach, or have made about 3 to 5 tool calls since your last update.
- Each update is one or two plain first-person sentences: what you found and what you're doing next. No headings or lists, and don't repeat an earlier update.
- Answer simple questions directly, without progress updates.
- Your final answer is still a separate, complete message at the end.
</conversation_progress>`;
