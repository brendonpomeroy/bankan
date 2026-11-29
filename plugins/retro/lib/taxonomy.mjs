// The friction taxonomy. It is the same for every project so results can be
// compared; changing a key orphans the retros already recorded under it.

export const CATEGORIES = [
  { key: "discovery", label: "Discovery", description: "Finding the relevant code or information took real effort" },
  { key: "context", label: "Context", description: "The ticket or docs gave too little context, or so much that it got in the way" },
  { key: "scope", label: "Scope", description: "The ticket was ambiguous, or too big for one piece of work" },
  { key: "documentation", label: "Documentation", description: "Docs were missing, out of date or contradicted the code" },
  { key: "architecture", label: "Architecture", description: "Boundaries between systems or modules were unclear" },
  { key: "dependencies", label: "Dependencies", description: "A prerequisite was missing: other work, access, data or a decision" },
  { key: "tooling", label: "Tooling", description: "Commands, scripts or integrations were slow, broken or awkward" },
  { key: "rework", label: "Rework", description: "An implementation turned out wrong and had to be redone" },
  { key: "verification", label: "Verification", description: "It was hard to establish that the work is correct" },
  { key: "design", label: "Design", description: "The design direction was unclear or took too many iterations" },
];

export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);

/** How much of the effort a better ticket, docs or tooling would have saved, by the agent's own estimate. */
export const EFFORTS = ["none", "low", "medium", "high"];
