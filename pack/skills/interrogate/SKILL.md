---
name: interrogate
description: "Use for \"interrogate\", \"adversarial review\", \"multi-model review\", \"challenge this\", \"stress test this code\", \"find blind spots\", or \"tear this apart\". Adversaries try to break a change or design, and only findings proven by a run survive."
disable-model-invocation: true
---

# Interrogate

Adversaries try to break a change or a design. A finding survives only when a run proves it. Report the findings. Do not apply fixes.

## Frame

The scope is what the user names. Otherwise it is the branch diff from its merge base with the base branch, through the working tree. State the intent with the **in-your-own-words** skill, from the user's message, the commits, and the PR description. Ask the user when the intent is unclear.

## Fan out

Run Phase A steps 3 and 4 and Phase B of the **arena** skill, with four changes. Read the `interrogate reviewers` line in place of `arena runners`. Copy the scope's uncommitted changes into each worktree. Dispatch each adversary via `subagent_create` with no persona override (keeping full tool access so it can run repros in its own worktree). In place of the arena task and rationale, give each adversary the scope, the intent, and this brief:

> Break this change. Prove each finding with a run against the real code, such as a failing test, a repro script, or command output that shows the wrong behavior. For a design or plan, run a prototype or probe the current tree. Keep repros in your own worktree. Report each finding with a title, the exact command, the output it printed, and the output the intent requires. Leave out anything you did not run. That covers style, naming, structure, and risks that need a future change to matter. No findings is a valid result.

## Verify

Verify each finding per arena Phase F by rerunning its command. Keep a finding when the output shows the failure and the failure breaks the intent. Drop the rest. Merge findings that share a root cause.

Skip arena Phases C, D, and E. Adversaries find different failures, so the verdict keeps every verified finding, not one adversary's list.

## Output

- **Intent**: the restatement.
- **Findings**: for each verified finding, the command, its output, how it breaks the intent, and the adversaries that found it. Say "no verified findings" when none survive.
- **Dropped**: for each adversary, the count of dropped findings and why.

## Models

Role defaults on Glitched Nova, stamped from `pack/models.json`. A role line in the model sheet overrides each one. The sheet lives at `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md` (`modelsPath` from `pstack_status`), and `/setup-pstack` writes it. Each entry is `<provider_id>/<model_id>` plus optional `effort=<level>`, mapping directly onto `subagent_create`'s `provider_id`, `model_id`, and `effort` parameters. Use `provider_capabilities` to verify available providers, models, and supported effort levels. `inherit-parent` or `auto` omits `provider_id`, `model_id`, and `effort`.

- interrogate reviewers: `claude/claude-opus-5-5 effort=high`, `antigravity/gemini-4-neon effort=xhigh`, `codex/gpt-6.2-sol effort=medium`
