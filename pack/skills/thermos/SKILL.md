---
name: thermos
description: "Launch both thermo-nuclear review subagents in parallel, then synthesize their findings. Use for thermos, double thermo review, or combined bug/security and code-quality branch audits."
disable-model-invocation: true
---

# Thermos

Run the two thermo review passes as async background subagents in parallel, then synthesize their results.

## Workflow

1. Determine the review scope from the user request, PR, current branch, or relevant changed files.
2. Gather the diff and any file/context excerpts needed for reviewers to evaluate the change without guessing.
3. Launch both subagents in the same response as two `subagent_create` calls on the first two model families of the `interrogate reviewers` sheet line, then end your turn so `CaptainReactor` wakes you when both finish:
   - a prompt opening with `Read ${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/skills/poteto-mode/worker.md before anything else.` and `Read ${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/agents/thermo-nuclear-review-subagent.md in full and act as it says.` (plus `skills/thermo-nuclear-review/SKILL.md`) for bugs, breakages, security, devex regressions, feature-flag leaks, and other branch-audit risks.
   - a prompt opening with `Read ${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/skills/poteto-mode/worker.md before anything else.` and `Read ${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/agents/thermo-nuclear-code-quality-review-subagent.md in full and act as it says.` (plus `skills/thermo-nuclear-code-quality-review/SKILL.md`) for maintainability, structure, file-size growth, spaghetti, abstractions, and codebase-health risks.
4. Pass each subagent the same scoped diff/file context and ask it to return prioritized findings with file references and evidence.
5. After both finish, synthesize the results with findings first, deduplicated across reviewers. Weight overlapping findings more heavily, resolve disagreements with your own judgment, and keep summaries brief.

If individual background summaries are already visible to the user, do not restate them wholesale. Surface the unified verdict, the highest-signal findings, and any remaining uncertainty.
