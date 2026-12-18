# Voice updates

An agent can say one short line out loud when it needs you after a long wait: a login only you can
approve, a decision, or finished long work. The line plays on the device you used last, and it always
appears in the thread as text too.

## Allow it in a chat

The first time an agent tries to speak in a chat, a card asks **Let the agent talk to you out loud
in this chat?** Choose **Allow** or **Not now**. The answer is kept for that chat. If you do not
answer within 10 minutes, the agent carries on in text and the card closes.

Change your mind at any time:

- **Web and desktop:** **Turn voice updates on/off for this chat** in the command palette. While voice
  is on, the composer also shows a voice switch; click it to turn voice off.
- **Mobile:** **Turn voice updates on/off** in the chat menu, opened from the thread's title.

Turning voice on after **Not now** clears that answer.

## Where it plays

Only on the device you interacted with most recently, in an app that is open and in the foreground.
Nothing plays on another device as a fallback. If that device cannot play (the app is in the
background, voice updates are off on it, the browser blocks audio until you click the page, or
playback fails), the agent is told why and the line stays text-only.

A device counts as active when you touch, type in, or focus it. Idle devices send nothing.

## Settings

**Settings → Voice → Read aloud → Speak agent voice updates on this device** is on by default, even
while read aloud itself is off. Turn it off on a device that should never speak. Voice updates use your read-aloud voice, or the system voice
when read aloud is off.

## Limits

- Lines are up to 300 characters.
- Agents working for another agent (delegated tasks) cannot speak; they report to their parent.
  Subagents an agent starts inside its own session (such as Claude's Agent tool) can still speak in
  the parent's chat, under that chat's consent.
- Guest links never speak.
- Voice updates need a device connected to the environment; a phone with the app closed hears nothing.
