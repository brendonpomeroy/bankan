// The tools this plugin adds to `bankan mcp` (see "MCP tools" in docs/PLUGINS.md).

import { CATEGORIES, CATEGORY_KEYS, EFFORTS } from "./taxonomy.mjs";
import { Invalid, build, confirmation, normalize, record } from "./retros.mjs";
import { sessionUsage } from "./usage.mjs";

const strings = (description) => ({ type: "array", items: { type: "string" }, description });

export const TOOLS = [
  {
    name: "submit_retro",
    title: "Submit a ticket retrospective",
    description:
      "Record your retrospective on a ticket you just finished: what made the work harder than it needed to be, what helped, and what would make the next ticket like it easier. " +
      "Call it once, after the work is done and the ticket is moved on. Be specific (name the file, doc or command) and honest: an empty `friction` list with avoidable_effort \"none\" is a useful answer. " +
      "It is about the ticket, docs, codebase and tooling, not a summary of what you built. " +
      "In Claude Code the session's token and tool usage is attached for you; don't estimate it.",
    inputSchema: {
      type: "object",
      properties: {
        ticket: { type: "string", description: "Ticket key, e.g. RES-12." },
        avoidable_effort: {
          type: "string",
          enum: EFFORTS,
          description: "Your estimate of how much of the effort a better ticket, docs or tooling would have saved: none, low (a little), medium (a noticeable part), high (most of it).",
        },
        friction: {
          type: "array",
          description: "What caused unnecessary work, one entry per cause. Categories: " + CATEGORIES.map((c) => `${c.key} (${c.description.toLowerCase()})`).join("; ") + ".",
          items: {
            type: "object",
            properties: {
              category: { type: "string", enum: CATEGORY_KEYS },
              note: { type: "string", description: "What happened and what it cost, in a sentence or two." },
            },
            required: ["category", "note"],
          },
        },
        went_well: strings("What made the work easier and is worth repeating: a doc, a ticket detail, a test, a tool."),
        suggestions: strings("Concrete changes that would have removed the friction, e.g. \"Document permission inheritance in docs/auth.md\"."),
        summary: { type: "string", description: "Optional one-line verdict on how the ticket went." },
        model: { type: "string", description: "Optional: the model you are running as, e.g. claude-sonnet-5-5. Not needed in Claude Code, where it is read from the session." },
      },
      required: ["ticket", "avoidable_effort"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

/**
 * Checks a retro, looks its ticket up and stores it, with the Claude Code
 * usage of `session` when that session has a transcript on this machine.
 * Returns the stored record. Throws `Invalid` with a message meant for the agent.
 */
export async function submit({ api, dataDir, claudeDir, args, agent, component, session }) {
  const retro = normalize(args);
  let ticket;
  try {
    ticket = await api.ticket(retro.ticket);
  } catch (e) {
    if (e.status === 404) throw new Invalid(`Ticket ${retro.ticket} not found.`);
    throw e;
  }
  const usage = session ? sessionUsage(session, claudeDir ? { claudeDir } : undefined) : null;
  const stored = build(retro, { ticket, agent, component, usage });
  record(dataDir, stored);
  return stored;
}

/** `POST /mcp/call`: returns the text shown to the agent. */
export async function callTool(ctx, { name, arguments: args, agent, component, session }) {
  if (name !== "submit_retro") throw new Invalid(`Unknown tool '${name}'.`);
  return confirmation(await submit({ ...ctx, args: args ?? {}, agent, component, session: session?.claude_code }));
}
