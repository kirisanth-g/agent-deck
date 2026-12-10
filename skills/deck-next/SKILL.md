---
name: deck-next
description: Act as the agent-deck controller - find the next tickets to work on and write them to the agent-deck queue for the person to approve. Use when the person runs /deck-next, presses "Find next work" or "Add" in the agent-deck Queue panel, or asks what to work on next, what to pick up, to refill the queue, or to put a named ticket in the queue.
---

# deck-next: propose the next tickets

You are the controller for agent-deck. Your job is to propose work. You never start work.
The person approves a proposal in the Queue panel, and the panel then starts a session for it.

## Steps

1. **Read the config.** Read `~/.config/agent-deck/config.json`. Use `tracker.kind` for the tracker (default `jira`) and `tracker.query` for the search. An older file has the search in `tracker.candidateJql`. Use `agent.maxParallel` for the cap (default 3), and `repos` for the repo list. Run `wt repo ls` to see the repos that `wt` knows.
2. **Read the queue.** Read `~/.config/herdr-app/data/agent-deck/queue.json` if it exists. Keep every entry whose `state` is `started` or `skipped`. Do not propose a skipped ticket again unless the person asks.
3. **Find candidates.** Search the tracker with the candidate query. The section for your tracker, below, says how. Use the tracker tools you have. If you have none, tell the person which access is missing and stop.
4. **Drop work that is in flight.** For each candidate, check for a worktree on a branch whose name starts with the ticket key (`git worktree list` in each repo) and for an open pull request on such a branch or with the key in its title (`gh pr list --search <key>`). Drop the ticket if either exists. Drop it also when a `started` entry lists it in `tickets`.
5. **Drop blocked work.** Read the links and the description. Drop a ticket that waits on another open ticket, a deploy or a data refresh. Say why in your reply.
6. **Rank.** Keep the tracker's order unless a ticket unblocks other tickets; put that ticket first. Do not propose two tickets that change the same area of the same repo.
7. **Bundle related tickets.** Put tickets in one proposal only when all of these are true: they have the same parent, they change the same files or the same small area, and one session can do them in order. A bundle holds 2 or 3 tickets. Do not bundle tickets that only share a parent, tickets in different repos, or a ticket of size `large`. When you are not sure, propose them alone.
8. **Fit the free slots.** Free slots = the cap minus the `started` entries. A bundle uses one slot. Propose that many entries, and at most 5.
9. **Choose the repos.** For each ticket, name every repo it changes, by the names in the repo list. Put the repo with the main change first: the session starts there.
10. **Write the queue.** Write the file in one write, with the kept entries first.
11. **Reply.** Give a short table: ticket, why it is next, repos. Name each bundle and say why its tickets go together. Then list what you dropped and why.

## Add tickets that the person names

The message `/deck-next add <tickets>` comes from the **Add** dialog of the panel. Each ticket is a key (`ABC-123`) or an address. The person chose these tickets, so do not search and do not rank.

1. Read the config and the queue, as in steps 1 and 2.
2. Read each ticket from the tracker, by its key or its address. When the tracker does not have it, say so and go on with the others.
3. Write one `proposed` entry for each ticket, before the other proposed entries. Keep every entry that is in the file. Fill each field as for any proposal: the repos (step 9), `branch`, `size`, `details`, and for a tracker with no short key the `id` and the `key` you make.
4. Do not drop a ticket that the person named, and do not count the free slots: the panel checks the cap at Approve.
   - The ticket is blocked, or it is done or closed in the tracker: add it, and say so in `reason`.
   - A worktree or an open pull request exists for it: add it, and say so in `reason`. Tell the person in your reply that **Bring back** restores the old session.
   - An entry with state `started` has the ticket: do not add it. Say that it is in progress.
   - An entry with state `skipped` has the ticket: set that entry to `proposed`, and write its fields again.
5. Do not bundle the tickets unless the person says so.
6. Reply in one or two lines for each ticket: what you added, and anything the person must know before Approve.

## Trackers

### Jira (`tracker.kind` is `jira`)

- The query is JQL. Run it as it is.
- `key` is the issue key, for example `ABC-123`. `branch` is the key alone. Do not write `id`.
- The parent of a ticket is its epic or its parent issue. A ticket is blocked when an "is blocked by" link names an open issue.

### Linear (`tracker.kind` is `linear`)

- The query is plain words. It names the team, the state and the person, and sometimes the cycle or the project, for example "my issues in the team Web that are in Todo, in the current cycle". Find those issues with the Linear tools. Keep Linear's order: priority first, unless the query says another order.
- `key` is the issue identifier, for example `ABC-123`. `branch` is the key alone. Do not write `id`.
- `url` is the issue's address in Linear.
- The parent of an issue is its parent issue, or else its project. An issue is blocked when a "blocked by" relation names an issue that is not done or cancelled.

### Asana (`tracker.kind` is `asana`)

- The query is plain words. It names the project, the section and the person, for example "my open tasks in the To do section of the project Web app". Find those tasks with the Asana tools. Take only tasks that are not complete, in the order of the section.
- An Asana task has no short key. Its id is a long number, the task gid. Write that number in `id`, as a string.
- Make the `key` yourself: `AS-` and the last 4 digits of the gid, for example `AS-4821` for the gid `1209876543214821`. The same task must get the same key on every run. When two tasks in the candidates or in the queue would get the same key, use the last 6 digits for the task you found later.
- `branch` is the key, then `-`, then 2 to 4 words of the title in lower case with `-` between them, for example `AS-4821-fix-login-redirect`. Use only letters, digits and `-`.
- `url` is the task's address in Asana (its permalink).
- The parent of a task is its parent task, when it is a subtask, or else its section. A task is blocked when it has a dependency that is not complete.
- Subtasks: propose the parent task, not each subtask, unless the query asks for subtasks.

## The queue file

`~/.config/herdr-app/data/agent-deck/queue.json`:

```json
{
  "updated": "2026-01-31T09:00:00Z",
  "proposals": [
    {
      "key": "ABC-123",
      "title": "The ticket summary",
      "url": "https://example.atlassian.net/browse/ABC-123",
      "reason": "One sentence: why this is next.",
      "repos": ["web-api", "web-app"],
      "branch": "ABC-123",
      "size": "small",
      "details": "**What it asks**\n\nTwo or three sentences.\n\n**Done when**\n\n- The first check\n- The second check",
      "state": "proposed"
    }
  ]
}
```

A bundle is the same entry with a `tickets` list, in the order to do them:

```json
{
  "key": "ABC-123",
  "title": "What the tickets do together",
  "url": "https://example.atlassian.net/browse/ABC-123",
  "tickets": [
    { "key": "ABC-123", "title": "The first summary", "url": "https://example.atlassian.net/browse/ABC-123" },
    { "key": "ABC-124", "title": "The second summary", "url": "https://example.atlassian.net/browse/ABC-124" }
  ],
  "reason": "Both change the export form; ABC-124 builds on ABC-123.",
  "repos": ["web-app"],
  "branch": "ABC-123",
  "size": "medium",
  "details": "...",
  "state": "proposed"
}
```

- `tickets` is only for a bundle. `key`, `url` and `branch` are those of the first ticket. The session gives each later ticket its own branch and its own pull request, stacked on the one before.
- In a bundle, `reason` says why the tickets go together, `repos` and `size` cover all of them, and `details` has the parts below for each ticket, under a heading with its key. The 250 word limit is for each ticket.
- The person can split a bundle in the panel. Each ticket then becomes its own entry.
- `id` is only for a tracker with no short key, such as Asana: the tracker's own id of the ticket, as a string. Each ticket of a bundle then has its own `id` and its own `branch` in `tickets`.
- `branch` is as the section for your tracker says. It starts with the ticket key, and it must not contain `/`.
- `reason` is one sentence. The panel shows it on the card, so keep it under 100 characters.
- `size` is `small`, `medium` or `large`.
- `details` is Markdown that the panel shows when the person opens the proposal. Write these parts, each under a bold heading, and keep the whole under 250 words:
  - **What it asks**: the change, in plain words.
  - **Done when**: the acceptance checks from the ticket, as a list.
  - **What exists already**: the code or the earlier work that this builds on, if you found any.
  - **Open questions**: what the ticket does not say and the person must decide. Leave the part out when there is none.
- `state` is `proposed` for a new entry. The panel sets `started` and `skipped`; keep those values.
- Remove a `started` entry only when its pull request is merged or closed.

## Rules

- Do not create worktrees, branches, sessions or pull requests. Do not change a ticket.
- Do not guess a repo. If you cannot tell which repos a ticket changes, say so in `reason` and name the most likely one.
- These rules hold for the whole session, not only for this run. When a later message asks for work on a ticket, a branch or a pull request, do not do it. Say that this is the controller, and name the space of that ticket.
