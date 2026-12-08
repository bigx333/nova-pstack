---
name: arena
description: "Spawn N parallel candidates at the same task, pick a base, graft the strongest parts of the losers into it. Use for /arena, 'arena this', 'throw it in the arena', or when one attempt at a non-trivial artifact would lock in the wrong shape."
disable-model-invocation: true
---

# Arena

Open a todolist with one entry per phase (Frame, Fan out, Cross-judge, Pick, Graft, Verify) before launching anything.

## Phase A: Frame

Every candidate gets the same prompt, so the prompt is the contract.

1. State the artifact each candidate is producing.
2. Derive the rubric, 3-6 concrete gradeable criteria for what success looks like on *this* task. It is the picker's tool in Phase D. Candidates only see the task.
3. Pick the runners from the `arena runners` line in the model sheet, by default one each on the entries in [Models](#models). An `auto` or `inherit-parent` entry is the parent model, so omit `provider_id`, `model_id`, and `effort`. If `subagent_create` rejects an entry, run that seat on another model of the same family from `provider_capabilities` or drop it, keep at least two runners, and say so. A model's family is the first segment of its ID's last `/` part, such as `claude`, `gpt`, or `gemini`, whatever provider serves it, except that Fable (`claude-fable-*`) is its own family. Spawn more for multiple design directions, and repeat one model when the work is generation-bound, not judgment-sensitive. Pick each subagent's reasoning level per the Subagents section of the **poteto-mode** skill.
4. Give each candidate its own output location (pass `worktree: "worktree"` on `subagent_create` where possible, otherwise `/tmp/arena-<slug>/candidate-<n>/`), per the **separate-before-serializing-shared-state** principle skill. Tell each worktree candidate to report `pwd`, `git branch --show-current`, and `git rev-parse HEAD` in its reply.

## Phase B: Fan out

Spawn all N subagents in one message with `subagent_create` (async with `CaptainReactor` wake), each with the task, the path to the shared grounding, its own output path, and instructions to produce the artifact and a short rationale naming the alternatives it considered and what it rejected.

If a candidate produces no output, proceed with N-1 and note the dropout.

## Phase C: Cross-judge

After all Phase B candidates complete, dispatch one judge via `subagent_create`, instructed to inspect only and change no file, from the `arena cross-judge pool` line in the model sheet, by default the entries in [Models](#models), in that order. The judge is never from the parent's vendor, and Fable counts as Claude for that check, so use the first entry from another vendor. An `auto` or `inherit-parent` entry is the parent model. If `thread_get` (`thread_id: "this"`) does not report the parent's model, use the first concrete entry and say that the vendor check did not run. If `subagent_create` rejects an entry, use another model of the same family from `provider_capabilities`, then the next such entry, or skip the judge, and say so. While you read in Phase D, the judge scores each candidate, by path label, on each rubric criterion and recommends a base.

## Phase D: Pick a base

Read every candidate end to end before picking. Score each against the rubric criterion by criterion, not on holistic feel, and compare with the cross-judge when Phase C ran one. Agreement on the base confirms the pick. Disagreement means one of you is biased or the rubric was ambiguous. Read both rationales before deciding.

Pick the base a future maintainer can extend most easily without breaking invariants. When two feel tied, prefer the cleaner boundary or smaller API, per the Laziness Protocol.

## Phase E: Graft

Walk each losing candidate once more for what is worth porting into the base, usually one or two things per candidate, not most of it. Fold each graft in by hand, per the **redesign-from-first-principles** principle skill, so the result stays coherent under one mental model. Don't paste mechanically.

If the candidates converge on one shape, that is strong agreement. Note it and ship the consensus shape. No graft is needed. If they wildly diverge, Phase A was under-specified. Reframe and re-run rather than averaging the divergence.

## Phase F: Verify

Verify the synthesized artifact like any other output, per the **prove-it-works** principle skill. If verification finds a problem the arena missed, either Phase A was wrong (re-frame and re-run) or a candidate caught it and you missed the graft (go back to Phase E). Don't paper over it.

## Outputs

One synthesized artifact, with a short synthesis note alongside naming the base and why, the cross-judge's verdict or that Phase C skipped the judge, each graft with its source candidate, what was rejected and why, any convergence or dropouts, and the verification result.

## Models

Role defaults on Glitched Nova, stamped from `pack/models.json`. A role line in the model sheet overrides each one. The sheet lives at `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md` (`modelsPath` from `pstack_status`), and `/setup-pstack` writes it. Each entry is `<provider_id>/<model_id>` plus optional `effort=<level>`, mapping directly onto `subagent_create`'s `provider_id`, `model_id`, and `effort` parameters. Use `provider_capabilities` to verify available providers, models, and supported effort levels. `inherit-parent` or `auto` omits `provider_id`, `model_id`, and `effort`.

- arena runners: `claude/claude-opus-5-5 effort=high`, `antigravity/gemini-4-neon effort=xhigh`, `codex/gpt-6.2-sol effort=medium`
- arena cross-judge pool: `claude/claude-opus-5-5 effort=high`, `antigravity/gemini-4-neon effort=xhigh`, `codex/gpt-6.2-sol effort=medium`
