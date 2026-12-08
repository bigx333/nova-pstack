---
name: setup-pstack
description: Configure which Glitched Nova provider, model, and effort level pstack uses per role. Detects available providers and models via provider_capabilities and writes the model sheet. Use for /setup-pstack, "configure pstack models", "pstack budget", or changing pstack's model choices.
---

# Setup pstack

Write the Nova model sheet at `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md` (exact path returned by `pstack_status` as `modelsPath`). It sets the `provider_id`, `model_id`, and `effort` that pstack skills pass to `subagent_create`.

## Steps

### 1. Detect available models and pack paths

Call `pstack_status` to confirm the installed pack paths (`packDir`, `skillsDir`, `agentsDir`, `modelsPath`) and `provider_capabilities` with `refresh: true` to list installed, authenticated providers, their `models`, and their `capabilities.effortLevels`.

A target is valid only when its provider has `available: true` and `authenticated: true`, and lists the model in `models`. Never write a provider or model you did not observe in `provider_capabilities`. The aliases `inherit-parent` and `auto` are always valid.

### 2. Load current state

The default role-to-target mapping is the sheet shape in step 5 below. If `modelsPath` already exists, read it and treat its `# budget` line and role lines as the current choices. Otherwise start from the defaults.

Drop any line for a retired role (`how explorer`, `how explainer`, `why investigators`, `why synthesizer`, `hardest tasks`, `strongest judgment`, `reflect tooling`, `reflect judgment, divergent, synthesizer`, `architect runners`), any `default effort` line, and any value that is not a valid Nova entry (`<provider_id>/<model_id>` with optional `effort=<level>`, or `inherit-parent` / `auto`).

If the sheet has no `# defaults: 3` line, replace `# budget: unlimited` with `large` because no role runs above `xhigh`, and keep every valid user choice (including `inherit-parent` and `auto`). Tell the user what was dropped or migrated.

### 3. Budget, map, and confirm

**(a) Ask for a budget.** Call `clarify_questions` with one question offering these three options with these exact labels, noting the current budget if the sheet already records one (or stating that `large` matches the skill defaults when no sheet exists):

- `large - xhigh reasoning`
- `medium - high reasoning`
- `small - medium reasoning`

**(b) Apply it.** Build the working table from the defaults, keeping any prior user override by provider, family, list, or alias (`inherit-parent`, `auto`). Each role has a target effort moved from its default by the budget on the ladder `xhigh` > `high` > `medium` > `low`: `large` keeps the default effort, `medium` lowers it one step, and `small` lowers it two steps. Never exceed `xhigh`. If the provider's `capabilities.effortLevels` omits that level, pick its highest supported level at or below the target, or mark the role as needing a choice. Leave `inherit-parent` and `auto` unchanged.

**(c) Show the roles and confirm.** Show every role with its mapped target, flagging any default not available on this host as needing a choice, and list any lines dropped in step 2. Ask via `clarify_questions` whether to accept as-is or adjust specific roles. For panel roles (`arena runners`, `interrogate reviewers`) and `arena cross-judge pool`, the value is a comma-separated list spanning at least two distinct model families (excluding `inherit-parent`/`auto`). A model's family is the first segment of its ID's last `/` part (`claude`, `gpt`, `gemini`), except `claude-fable-*` is its own family. `arena cross-judge pool` runs one judge from a vendor different from the parent's, in list order.

**(d) Ask about the session-start preamble.** Ask via `clarify_questions` whether Nova's SessionStart pstack preamble should stay enabled for new threads (`session hook: on` or `session hook: off`).

### 4. Validate

Write the candidate sheet to a temp file and save the `provider_capabilities` result JSON to a temp file. Run:

```sh
node <packDir>/skills/setup-pstack/scripts/nova-sheet.mjs <candidate.md> <catalog.json>
```

(or `bun` if `node` is unavailable), using `packDir` from `pstack_status`. Fix every problem it prints. A role omitted from the sheet falls back to its default in `pack/models.json`, so add an explicit line for any role whose default this host cannot run.

### 5. Write the sheet

Write the validated candidate atomically to `modelsPath` (`${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md`), creating its parent directory if missing. Keep `# defaults: 3` and `# budget: <label> (<effort>)` in the header. Overwrite the whole file so re-runs stay idempotent. With every default kept, the sheet reads:

```markdown
# pstack model configuration (Glitched Nova). One line per role. Delete a line to fall back to the skill default.
# `inherit-parent` or `auto` as a value: the role runs on the parent thread's model (`subagent_create` omits `provider_id`/`model_id`/`effort`). Alias entries in a panel list still count toward its fan-out.
# defaults: 3
# budget: large (xhigh)
feature, refactoring: claude/claude-opus-5-5 effort=xhigh
bug-fix: claude/claude-opus-5-5 effort=xhigh
perf-issue: claude/claude-opus-5-5 effort=xhigh
hillclimb: claude/claude-opus-5-5 effort=xhigh
judgment and prose: claude/claude-opus-5-5 effort=xhigh
arena runners: claude/claude-opus-5-5 effort=high, antigravity/gemini-4-neon effort=xhigh, codex/gpt-6.2-sol effort=medium
arena cross-judge pool: claude/claude-opus-5-5 effort=high, antigravity/gemini-4-neon effort=xhigh, codex/gpt-6.2-sol effort=medium
swarm workers: claude/claude-opus-5-5 effort=high
interrogate reviewers: claude/claude-opus-5-5 effort=high, antigravity/gemini-4-neon effort=xhigh, codex/gpt-6.2-sol effort=medium
session hook: on
```

### 6. Confirm

Tell the user `modelsPath` was written and applies to new threads immediately. Re-running `/setup-pstack` updates it.

### 7. Offer a verification skill (optional)

Check whether the project already has a `verify-*` skill or verification harness. If not, offer once to generate one with `/create-verification-skill`. On yes, read [`../create-verification-skill/SKILL.md`](../create-verification-skill/SKILL.md) and follow it. On no, move on.

### 8. Offer a formal verification skill (optional)

Check whether the project already has a formal verification skill. If not, offer once to generate one with `/create-formal-verification-skill`. On yes, read [`../create-formal-verification-skill/SKILL.md`](../create-formal-verification-skill/SKILL.md) and follow it. On no, move on.
