# nova-pstack

Compiled `pstack` skill pack, upstream sync compiler, and release packager for [Glitched Nova](https://github.com/bigx333/glitched-nova).

## What is inside

`nova-pstack` compiles three MIT-licensed subtrees from [`cursor/plugins`](https://github.com/cursor/plugins) into a Glitched Nova bundle under [`pack/`](pack/):

- `pstack` (excluding `make-bot-ui`)
- 6 workflow skills from `cursor-team-kit/skills` (`deslop`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`, `make-pr-easy-to-review`, `what-did-i-get-done`)
- 3 review skills and 2 subagent personas from `thermos`

Every Cursor-specific mechanism is rewritten in place for Glitched Nova (`subagent_create`, `provider_capabilities`, `pstack_status`, `clarify_questions`, `request_credentials`, `nova-browser`, `html_render`, `pr_*`, `automation_create`, `wait`, and `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md`).

`pack/` is committed so every upstream sync diff is auditable and CI can check drift deterministically.

## How Glitched Nova installs and updates it

Glitched Nova's managed pstack manager (`bigx333/nova-pstack`) downloads the latest GitHub Release `manifest.json` and `nova-pstack-v<VERSION>.tar.gz`, verifies its SHA-256 and archive safety limits (no symlinks, <=2000 files, <=64 MiB), and extracts it atomically into `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/pack/`:

- `pack/skills/` — staged through Nova's skill overlay (lowest precedence behind project, user, and Drive skills)
- `pack/agents/` — subagent persona files loaded by pointer in `subagent_create` prompts
- `pack/session-start.md` — SessionStart preamble injected by Nova's orchestrator alongside `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md`
- `pack/models.json` — default per-role provider, model, and effort assignments

Run `/setup-pstack` inside Nova to detect available providers via `provider_capabilities` and write `${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md`.

## Upstream sync compiler

`tools/` has zero npm runtime dependencies and runs directly with Bun or Node 22+:

| Command | Purpose |
| --- | --- |
| `bun tools/validate.mjs` | Validate `VERSION`, `pack/models.json`, frontmatter, Nova overlay/archive limits, denylist, local Markdown links, stamped regions, and `nova-sheet.mjs` unit tests. |
| `bun tools/sync.mjs --check` | Verify `pack/` matches the pinned upstream SHA in `tools/upstream.json` with zero drift, dead rules, undeclared forks, or denylist hits. |
| `bun tools/sync.mjs [sha]` | 3-way merge upstream `cursor/plugins` changes into `pack/` using `tools/substitutions.json`, `tools/derive-nova.mjs`, and `tools/forks.json`. |
| `bun tools/derive-nova.mjs` | Re-stamp `## Models` sections and `setup-pstack` default sheet block from `pack/models.json`. |
| `bun tools/build-release.mjs` | Build deterministic `dist/nova-pstack-v<VERSION>.tar.gz`, `dist/manifest.json`, and `dist/checksums.txt`. |

### Testing locally

```sh
bun tools/validate.mjs
bun tools/sync.mjs --check
bun tools/build-release.mjs
```

To test a local build against Glitched Nova before publishing a release, install from `dist/nova-pstack-v<VERSION>.tar.gz` or point Nova's pstack source override at the local tarball or `pack/` directory.

## Attribution and licenses

Licensed under the MIT License ([`LICENSE`](LICENSE)).

- Upstream `pstack` by Lauren Tan — [`LICENSE-pstack`](LICENSE-pstack)
- Upstream `cursor-team-kit` by Cursor — [`LICENSE-cursor-team-kit`](LICENSE-cursor-team-kit)
- Upstream `thermos` by Cursor — [`LICENSE-thermos`](LICENSE-thermos)
- Compiler architecture adapted from Christian Bager Bach Houmann's MIT-licensed `t3-pstack`
