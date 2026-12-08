#!/usr/bin/env node
// Derive the Glitched Nova form of an upstream file: strip Cursor-only
// frontmatter, enforce user-entry vs internal skill invocation flags, and stamp
// `## Models` / `setup-pstack` regions from `pack/models.json`.
//
// Run directly to re-stamp `pack/` from `pack/models.json`:
//   bun tools/derive-nova.mjs [--check]

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Frontmatter keys only Cursor reads (dropped along with indented continuations).
export const CURSOR_ONLY_KEYS = /^(?:mode|icon|color|reminder|is_background):/;

// User-facing slash entry-point skills. Removing `disable-model-invocation: true`
// keeps Nova's `/` menu and provider prompt lists clean while hiding internal
// principles and sub-skills behind `poteto-mode`.
export const USER_ENTRY_SKILLS = new Set([
  "poteto-mode",
  "setup-pstack",
  "deslop",
  "fix-ci",
  "fix-merge-conflicts",
  "get-pr-comments",
  "make-pr-easy-to-review",
  "what-did-i-get-done",
]);

// Minimal zero-dependency YAML frontmatter splitter/parser for skill/agent
// headers (scalars, folded/quoted strings, booleans). Runs on both Bun and Node 22+.
export function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const block = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!block) return { data: null, raw: null, body: normalized };

  const data = {};
  const lines = block[1].split("\n");
  let currentKey = null;
  let blockMode = null; // ">" or "|"

  for (const line of lines) {
    if (blockMode && (/^\s+/.test(line) || line === "")) {
      const piece = line.replace(/^\s+/, "");
      data[currentKey] = data[currentKey]
        ? `${data[currentKey]}${blockMode === "|" ? "\n" : " "}${piece}`
        : piece;
      continue;
    }
    blockMode = null;
    if (/^\s*#/.test(line) || line.trim() === "") continue;
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    currentKey = key;
    const val = rawVal.trim();
    if (val === ">" || val === ">-" || val === "|" || val === "|-") {
      blockMode = val[0];
      data[key] = "";
    } else if (val === "true") {
      data[key] = true;
    } else if (val === "false") {
      data[key] = false;
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      data[key] = val.slice(1, -1);
    } else {
      data[key] = val;
    }
  }
  return { data, raw: block[1], body: normalized.slice(block[0].length) };
}

export function portFrontmatter(file, text) {
  const normalized = file.replace(/\\/g, "/");
  const skill = normalized.match(/^pack\/skills\/([^/]+)\/SKILL\.md$/)?.[1];
  const name = skill ?? normalized.match(/^pack\/agents\/([^/]+)\.md$/)?.[1];
  if (!name) return text;

  const { data, body } = parseFrontmatter(text);
  if (!data) return text;

  const headerText = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const headerSlice = headerText.slice(0, headerText.length - body.length);
  const kept = [];
  let dropping = false;

  for (const line of headerSlice.split("\n")) {
    dropping = CURSOR_ONLY_KEYS.test(line) || (dropping && /^(?:\s|$)/.test(line));
    if (dropping) continue;
    if (skill && USER_ENTRY_SKILLS.has(skill) && /^disable-model-invocation:\s*true\s*$/.test(line)) {
      continue;
    }
    kept.push(line.startsWith("name:") ? `name: ${name}` : line);
  }
  return kept.join("\n") + body;
}

export const section = (title) => (lines) => {
  const start = lines.indexOf(`## ${title}`);
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  return [start + 1, end];
};

export const fenceUnder = (title, lang) => (lines) => {
  const step = lines.findIndex((l) => l.replace(/^### \d+\. /, "### ") === `### ${title}`);
  if (step === -1) return null;
  const open = lines.indexOf("```" + lang, step);
  if (open === -1) return null;
  const close = lines.indexOf("```", open + 1);
  return close === -1 ? null : [open + 1, close];
};

const code = (s) => `\`${s}\``;

const SHEET_DESC =
  "A role line in the model sheet overrides each one. The sheet lives at " +
  "`${NOVA_DATA_DIR:-~/.glitched-nova}/pstack/models.md` (`modelsPath` from `pstack_status`), " +
  "and `/setup-pstack` writes it. Each entry is `<provider_id>/<model_id>` plus optional " +
  "`effort=<level>`, mapping directly onto `subagent_create`'s `provider_id`, `model_id`, and " +
  "`effort` parameters. Use `provider_capabilities` to verify available providers, models, and " +
  "supported effort levels. `inherit-parent` or `auto` omits `provider_id`, `model_id`, and `effort`.";

export const entries = (models, role) => [models.tiers[role.tier]].flat();

const roleLine = (models, r) =>
  `- ${r.role}: ${entries(models, r).map(code).join(", ")}` +
  (r.alias ? ` (a \`${r.alias}\` line counts as this role)` : "");

export function modelsSection(models, roles) {
  return (
    `Role defaults on Glitched Nova, stamped from \`pack/models.json\`. ${SHEET_DESC}\n\n` +
    roles.map((r) => roleLine(models, r)).join("\n")
  );
}

export function sheetBlock(models) {
  const rows = models.roles.map((r) => `${r.role}: ${entries(models, r).join(", ")}`);
  return [
    "# pstack model configuration (Glitched Nova). One line per role. Delete a line to fall back to the skill default.",
    "# `inherit-parent` or `auto` as a value: the role runs on the parent thread's model (`subagent_create` omits `provider_id`/`model_id`/`effort`). Alias entries in a panel list still count toward its fan-out.",
    "# defaults: 3",
    "# budget: large (xhigh)",
    ...rows,
    "session hook: on",
  ];
}

const skillFile = (skill) => `pack/skills/${skill}/SKILL.md`;
const padded = (text) => ["", ...text.split("\n"), ""];

export function novaRegions(models) {
  const bySkill = new Map();
  for (const role of models.roles) {
    const list = bySkill.get(role.skill) ?? [];
    list.push(role);
    bySkill.set(role.skill, list);
  }
  return [
    ...[...bySkill].map(([skill, roles]) => ({
      file: skillFile(skill),
      name: "Models section",
      locate: section("Models"),
      appendHeading: "## Models",
      render: () => padded(modelsSection(models, roles)),
    })),
    {
      file: skillFile("setup-pstack"),
      name: "sheet block",
      locate: fenceUnder("Write the sheet", "markdown"),
      render: () => sheetBlock(models),
    },
  ];
}

export function applyRegions(file, text, models, { strict = false } = {}) {
  const normalized = file.replace(/\\/g, "/");
  const lines = text.split("\n");
  const regions = novaRegions(models).filter((r) => r.file === normalized);
  for (const region of regions.filter((r) => r.appendHeading)) {
    if (region.locate(lines)) continue;
    if (lines.at(-1) !== "") lines.push("");
    lines.push(region.appendHeading, "");
  }
  for (const region of regions) {
    const range = region.locate(lines);
    if (!range) {
      if (strict) throw new Error(`${normalized}: no anchor for ${region.name}`);
      continue;
    }
    lines.splice(range[0], range[1] - range[0], ...region.render());
  }
  return lines.join("\n");
}

export function deriveNova(file, text, models) {
  return applyRegions(file, portFrontmatter(file, text), models);
}

export function loadModels(repoRoot = REPO_ROOT) {
  return JSON.parse(readFileSync(join(repoRoot, "pack/models.json"), "utf8"));
}

export function stampAllRegions(repoRoot = REPO_ROOT, { check = false } = {}) {
  const models = loadModels(repoRoot);
  const files = [...new Set(novaRegions(models).map((r) => r.file))];
  const stale = [];
  for (const rel of files) {
    const abs = join(repoRoot, rel);
    const before = readFileSync(abs, "utf8");
    const after = applyRegions(rel, before, models, { strict: true });
    if (after !== before) {
      stale.push(rel);
      if (!check) writeFileSync(abs, after);
    }
  }
  return stale;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const stale = stampAllRegions(REPO_ROOT, { check });
  if (check && stale.length) {
    console.error("FAIL: stamped regions out of sync with pack/models.json:");
    for (const f of stale) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(
    check
      ? "ok: all stamped regions match pack/models.json"
      : `stamped ${stale.length} file(s) from pack/models.json`,
  );
}
