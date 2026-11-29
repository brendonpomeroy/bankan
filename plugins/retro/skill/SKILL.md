---
name: bankan-retro
description: Submit a retrospective to BanKan when you finish a ticket. Use every time you complete work on a BanKan ticket (right after moving it to In Review or Done), and when asked for a retro or for feedback on a ticket. It records what made the work harder than it needed to be and what helped, so tickets, docs and tooling can be improved.
---

# Ticket retrospective

When you finish a BanKan ticket, record a retrospective with the `submit_retro` tool (`mcp__bankan__submit_retro` in Claude Code). It takes a minute and is the only way the people who write tickets and docs learn what cost you time.

## When

- Once per ticket, after the work is done and you have moved the ticket to In Review or Done.
- If you stop without finishing (blocked, or the ticket was wrong), submit one too: that is often the most useful kind.
- Don't submit one for work that had no ticket.

## What to report

The retro is about **the conditions you worked in**: the ticket, the docs, the codebase and the tools. It is not a summary of what you built; that belongs in the ticket comment.

Think back over the session and ask:

- What did I have to find out that the ticket or docs could have told me?
- What did I read or run more than once?
- Where did I go wrong and have to redo work, and what misled me?
- What was hard to verify?
- What saved me time?

Then call `submit_retro` with:

| Field | What to put |
|---|---|
| `ticket` | The ticket key, e.g. `RES-12`. |
| `avoidable_effort` | `none`, `low`, `medium` or `high`: how much of your effort a better ticket, docs or tooling would have saved. |
| `friction` | One entry per cause, each with a `category` and a `note`. Leave it empty if nothing got in the way. |
| `went_well` | What helped and is worth repeating. |
| `suggestions` | Concrete changes that would have removed the friction. |
| `summary` | Optional one-line verdict. |
| `model` | Optional: the model you are running as. Leave it out in Claude Code. |

### Friction categories

| Category | Use it when |
|---|---|
| `discovery` | Finding the relevant code or information took real effort. |
| `context` | The ticket or docs gave too little context, or so much that it got in the way. |
| `scope` | The ticket was ambiguous, or too big for one piece of work. |
| `documentation` | Docs were missing, out of date or contradicted the code. |
| `architecture` | Boundaries between systems or modules were unclear. |
| `dependencies` | A prerequisite was missing: other work, access, data or a decision. |
| `tooling` | Commands, scripts or integrations were slow, broken or awkward. |
| `rework` | An implementation turned out wrong and had to be redone. |
| `verification` | It was hard to establish that the work is correct. |
| `design` | The design direction was unclear or took too many iterations. |

Don't report token counts, tool calls or how long it took. BanKan reads those from your Claude Code session and attaches them to the retro, so your account can be compared with what the work actually used.

Pick the category of the **cause**, not the symptom: if you redid work because the acceptance criteria were unclear, that is `scope`, not `rework`.

## How to write it

- **Be specific.** Name the file, doc, command or ticket field. "Had to read three services to learn how permissions inherit; nothing in docs/auth.md covers it" is useful. "Docs could be better" is not.
- **Be honest.** Don't invent friction to have something to say, and don't play it down. `avoidable_effort: "none"` with an empty `friction` list is a good answer when it is true.
- **Say what it cost** where you can: a wasted test cycle, files read twice, a wrong first implementation.
- **Make suggestions actionable**: something a person could turn into a ticket.

## Example

```json
{
  "ticket": "RES-12",
  "avoidable_effort": "medium",
  "friction": [
    { "category": "documentation", "note": "Permission inheritance isn't documented; I reverse-engineered it from three services before I could start." },
    { "category": "scope", "note": "The acceptance criteria didn't say whether inherited permissions count, so my first implementation ignored them and had to be redone." },
    { "category": "verification", "note": "The fixtures have no nested organisations, so I wrote my own and ran the suite three times." }
  ],
  "went_well": ["The ticket named the test command and the files to start from."],
  "suggestions": ["Document permission inheritance in docs/auth.md.", "Add a nested-organisation fixture to the auth test helpers."],
  "summary": "Straightforward once the permission model was clear; most of the time went on working that out."
}
```

If the `submit_retro` tool isn't available, say so in your final message and carry on; don't write the retro into a file or a ticket comment instead.

## Project notes

<!-- Add anything specific to this project: areas you especially want feedback on, or things agents needn't report because they are already known. -->
