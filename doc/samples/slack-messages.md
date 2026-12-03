# Slack message samples (v1.0)

These are renderings of the messages `src/channels/slack.ts` produces after the
1.0 redesign. Open `slack-messages.html` for a visual preview; this file is the
text/payload reference.

## Behavior in one paragraph

Every user mention or DM gets **one** `task_card` in the original thread,
posted as `in_progress` with the prompt as `details`, then edited in place with
`chat.update` to `complete` or `error` with the answer in `output`. A compact
`context` footer carries agent/model/usage. Answers longer than
`SLACK_CARD_MAX_CHARS` (2500) skip the card output and fall back to chunked
`markdown` blocks. Scheduled task results are posted as an already-complete
card. Rate limits and `msg_too_long` are retried/split inside `postChunk`.

---

## 1. Mention: working → finished (one card, edited in place)

Posted immediately after ack:

```text
┌──────────────────────────────────────────────────────────────┐
│ ◐  marvin is working…                                        │
│                                                              │
│    <@U12345678> summarize today's deploy failures and        │
│    suggest a fix                                             │
└──────────────────────────────────────────────────────────────┘
```

Then updated in the same message (no second post):

```text
┌──────────────────────────────────────────────────────────────┐
│ ✓  marvin finished                                           │
│                                                              │
│    Three deploys failed today, all on the payments service:  │
│    - 09:12  timeout calling the ledger API                   │
│    - 11:40  OOM after the batch job change                   │
│    - 16:05  timeout again, same ledger call                  │
│                                                              │
│    Suggested fix: raise the ledger client timeout to 8s and  │
│    cap the batch job at 500 rows.                            │
│                                                              │
│    Agent: marvin · Model: deepseek-chat · Usage: 1284        │
└──────────────────────────────────────────────────────────────┘
```

Payload (progress):

```json
[
  {
    "type": "task_card",
    "task_id": "slack-C123-1700000000.001",
    "title": { "type": "plain_text", "text": "marvin is working…" },
    "status": "in_progress",
    "details": {
      "type": "rich_text",
      "elements": [{ "type": "rich_text_section", "elements": [{ "type": "text", "text": "<@U12345678> summarize today's deploy failures and suggest a fix" }] }]
    }
  }
]
```

Payload (finished):

```json
[
  {
    "type": "task_card",
    "task_id": "slack-C123-1700000000.001",
    "title": { "type": "plain_text", "text": "marvin finished" },
    "status": "complete",
    "output": {
      "type": "rich_text",
      "elements": [{ "type": "rich_text_section", "elements": [{ "type": "text", "text": "Three deploys failed today, all on the payments service: …" }] }]
    }
  },
  {
    "type": "context",
    "elements": [{ "type": "mrkdwn", "text": "*Agent*: `marvin` · *Model*: `deepseek-chat` · *Usage*: `1284`" }]
  }
]
```

Note: `details` is dropped on the update, so the prompt does not linger in the
final message.

---

## 2. Failure: the card turns red, the answer is the error

```text
┌──────────────────────────────────────────────────────────────┐
│ ✕  marvin could not finish                                   │
│                                                              │
│    (AI loop error: model returned 529 overloaded)            │
│                                                              │
│    Agent: marvin · Model: deepseek-chat · Usage: (none)      │
└──────────────────────────────────────────────────────────────┘
```

Same payload as sample 1 with `"status": "error"` and title
`"marvin could not finish"`.

---

## 3. Long answer: markdown fallback instead of a card

If the answer is over 2500 chars, or Slack rejects the card, the update is
skipped and the answer goes out as regular messages. The first chunk carries a
divider so the thread still reads as a reply to the running card:

```text
─────────────────────────────────────────────
## Deployment review

Three deploys failed today…

… answer continues …
```

```text
… second chunk, threaded under the first …
```

```text
---
*Agent*: `marvin` · *Model*: `deepseek-chat` · *Usage*: `9182`
```

Messages use Slack's `markdown` block (headers, bold, lists, links render
natively). Chunks split on paragraph, then line, then a hard cut.

---

## 4. Scheduled task result: posted as an already-complete card

No progress phase, because nothing is waiting on it:

```text
┌──────────────────────────────────────────────────────────────┐
│ ✓  marvin finished a task                                    │
│                                                              │
│    Model: deepseek-chat                                      │
│                                                              │
│    Weekly digest: 14 PRs merged, 3 open, 1 blocked.          │
│                                                              │
│    Agent: marvin · Model: deepseek-chat · Usage: 640         │
└──────────────────────────────────────────────────────────────┘
```

If the task result is over the card limit it falls back to the same chunked
markdown path as sample 3.

---

## 5. Owner notices (DM or configured channel)

Posted by `Engine.notifyOwner()` to `settings.owner.slack`. Plain text with markdown formatting, no card.

Startup / reload / post-update restart:

```text
**Marvin v1.0.0 is online**

- Agents: **2** (marvin, researcher)
- Tasks: **4 enabled**
- Started: 2026-12-03 17:24:04 UTC
```

New release on a source checkout (auto-update skipped):

```text
Marvin v1.0.3 is available (current 1.0.2, auto-update skipped (source checkout)).
```

Auto-update disabled:

```text
Marvin v1.0.3 is available (current 1.0.2, set settings.autoUpdate=true to install).
```

Update starting:

```text
Marvin v1.0.3 is installing and will restart shortly.
```

Each version is announced once; `update.json` records `notified`.

---

## 6. Slash commands: captured CLI output, plain markdown

`/marvin pause`:

```text
tasks paused (run "marvin resume" to continue)
```

`/marvin resume`:

```text
tasks resumed
```

`/marvin status`:

```text
marvin v1.0.0 (exec, paused), 4 task(s).
```

`/marvin help`:

```text
usage: marvin [command]
commands:
  help      show this help
  ...
```

Slash output is posted with `sendMessage` (no agent attached), so it always uses
the markdown path, never a task card.

---

## Channel vs thread notes

- Mention/DM replies stay in the original thread (`thread_ts = event.thread_ts ??
  event.ts ?? event.event_ts`).
- The progress card and the final answer are the **same** message (`chat.update`
  by `ts`); a slow run shows the spinner for its whole duration.
- Scheduled results go to the task's configured channel, in the configured
  thread if any, without a progress card.
- Fallback markdown chunks: chunk 1 continues the requested thread, chunks 2..N
  are threaded under chunk 1.
