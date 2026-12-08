## Nova pstack (SessionStart)

You have Nova's managed pstack skill pack installed (`nova-pstack`).

Enter `poteto-mode` and follow `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/skills/poteto-mode/SKILL.md` when a task meets any of these:

- it touches more than one file, or changes a signature other files call
- it involves a design or architecture choice
- it is a bug whose cause is not yet known, or a performance issue

For smaller tasks (a contained single-file edit with an obvious test, a question, or a one-line fix), work directly and verify on the real artifact.

When the user asks for a specific workflow (such as TDD, a design sketch, how or why something works, an arena, or an adversarial review), still enter through `poteto-mode` and read the bundled skill from `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/skills/<name>/SKILL.md`.

### Dispatch and model sheet on Glitched Nova

- Call `pstack_status` to get exact resolved paths (`packDir`, `skillsDir`, `agentsDir`, `modelsPath`) when needed.
- Call `provider_capabilities` to inspect installed providers, models, and supported effort levels (for example during `/setup-pstack` or when selecting a fallback target).
- Dispatch working subagents and review panel seats with `subagent_create`, passing `provider_id`, `model_id`, and `effort` from the active model sheet appended below (`${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md`). Use `worktree: "worktree"` for isolated writers.
- Nova's `CaptainReactor` automatically wakes this parent thread when a `subagent_create` child finishes (`[Subagent completion notification]`), so end your turn instead of polling.
- A `subagent_create` child is a leaf. It does the work itself and starts no subagents unless its kickoff prompt explicitly names one.

User instructions (`AGENTS.md`, `CLAUDE.md`, direct requests) take precedence. Add `session hook: off` to `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md` to disable this preamble.
