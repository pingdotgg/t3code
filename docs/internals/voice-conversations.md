# Voice conversations

A voice conversation is a Codex realtime session bound to one thread. The user
talks to a voice model, and when it wants work done it starts an ordinary Codex
turn on that thread. [Voice input](../user/voice-input.md) handles dictation and
recorded messages separately.

Audio never touches the T3 socket. The client owns the microphone, speaker, and
WebRTC peer, and audio flows directly between the client and OpenAI. The
`provider.voice.session` stream carries only the SDP handshake, captions, and
lifecycle. That keeps remote and tunneled clients as cheap as local ones, and it
is why the [shared controller](../../packages/client-runtime/src/voice-mode/controller.ts)
takes a platform object: browsers and react-native-webrtc supply the same peer API.

The stream's lifetime is the conversation's lifetime. When the client
unsubscribes or disconnects, the server requests realtime stop. A failed stop
retains provider ownership and blocks replacement until termination is confirmed.

Handoffs are client-managed, as in the Codex TUI. The
[Codex voice module](../../apps/server/src/provider/CodexVoice.ts) hands
each voice turn's final answer back with `thread/realtime/appendSpeech`, which
keeps commentary and reasoning unspoken.

Codex starts or steers the delegated turn itself, with a user message wrapped in
`<realtime_delegation>`, and it cannot be told not to. Steering an active run
keeps its native delivery and records the spoken request in the active run.
On an idle thread, [CodexAdapter](../../apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts)
requests an interrupt and buffers the turn's events until it settles. If the
interrupt wins, T3 submits the request as a user message. If the turn already
completed, T3 imports the buffered result into its own run. After a restart the
buffer is unavailable, so T3 refuses to execute a completed request again.
Captions are ephemeral.

A thread needs an existing provider session binding before voice can start,
because Codex attaches realtime to an existing provider thread.
