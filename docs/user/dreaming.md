# Dreaming

Dreaming (Labs) reviews your T3 Code threads once a day and saves what future agents should know as **learnings**, so you don't have to correct the same mistake twice. It is off by default.

A learning says when it applies, what to do, and why. It is one of:

- **Correction**: you redirected an agent that went wrong.
- **Pitfall**: one approach failed and another then worked.
- **Project fact**: something lasting about one project that is easy to miss.
- **Preference**: how you want agents to work.

## Turn it on

1. In **Settings → Labs**, choose a **Dreaming model**. A run can read a lot of text, so mind that provider's quota. Dreaming never switches to another provider.
2. Turn on **Dreaming**.
3. Change **Dreaming time** if 22:00 in the server's local time doesn't suit you. If the server is off then, the run starts when it is back.

The first run covers only the current day. To start one right away, use **Run now** on the Learnings page.

If a run fails, it is tried again up to three times, and then at the next day's run. After a day of failures, Dreaming reviews threads one by one and leaves out those its model can't handle. **Recent runs** on the Learnings page shows the error and how many threads were left out.

Each server has its own setting and its own learnings, made from the threads on that server.

## How agents use learnings

New learnings apply right away, without your approval. Each new thread starts with the ones that fit it, best first until there is no more room, and agents can search for the rest. Learnings work across projects, but a project fact is only given unprompted in the project it came from.

Learnings that come up again are confirmed, and ones your later threads contradict are replaced. If you correct something a learning already covered, Dreaming rewrites it. Learnings that go unused for 90 days are archived; preferences are not.

## Correct or remove a learning

Open the page with **Open learnings** in the command palette or in **Settings → Labs**. Each learning links to the thread it came from.

- **Edit** changes its text.
- **Disable** keeps it but stops giving it to agents. **Enable** brings it back.
- **Restore** brings back an archived or replaced learning.
- **Delete** removes it for good.

Changes apply to new threads. A thread that already started with a learning keeps it.

If you turn Dreaming off, runs stop and agents get no learnings. The ones you have stay on the page, where you can still read and delete them.

## What is sent to the provider

Each run sends the new activity from that server's threads to the provider of the model you chose:

- your messages, the agents' replies, and the commands they ran with shortened output;
- the titles of those threads;
- existing learnings, so it can update them instead of repeating them.

This includes archived threads and subagents, but not deleted threads or sessions imported from outside T3 Code. Attachments are not sent, and pasted text is shortened.

Threads in a project where that provider is turned off are left out, which keeps those threads away from it. This doesn't cover learnings already made from them: like all learnings, those can still go to the Dreaming model and to agents of any provider. Disabling one keeps it from agents, but only deleting it also keeps it from the Dreaming model.

Only your own messages and the commands agents ran count as evidence for a learning. T3 Code can't always tell text you pasted from text you typed: put pasted text in a quote or a code block, or Dreaming may take it for your own words.

Secrets that T3 Code knows or recognizes are masked first, and a learning that contains one is discarded. If a secret provider doesn't answer, for example because it is locked, the run fails and sends nothing. Masking can miss a secret in an unusual format, so leave Dreaming off on servers whose threads must not reach that provider.
