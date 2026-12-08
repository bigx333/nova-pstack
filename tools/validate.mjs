#!/usr/bin/env node
// Validate the nova-pstack repository and compiled `pack/` bundle against
// Glitched Nova's pstack manager (`archive.go`, `overlay.go`, `overlay_tree.go`,
// `models_sheet.go`) and compiler invariants.
//
// Runs on Bun or Node 22+ with zero runtime dependencies.

import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CURSOR_ONLY_KEYS,
  USER_ENTRY_SKILLS,
  loadModels,
  parseFrontmatter,
  stampAllRegions,
} from "./derive-nova.mjs";
import { denylistHits, parseSubstitutions } from "./sync.mjs";
import { checkSheet, family, panelFamilies, parseEntry, parseSheet } from "../pack/skills/setup-pstack/scripts/nova-sheet.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACK_DIR = join(REPO_ROOT, "pack");
const SKILLS_DIR = join(PACK_DIR, "skills");
const AGENTS_DIR = join(PACK_DIR, "agents");

// Glitched Nova hard limits from internal/daemon/pstack/archive.go and
// internal/daemon/skills/overlay_tree.go.
const LIMITS = {
  maxSkills: 256,
  maxSkillFiles: 1000,
  maxSkillDepth: 24,
  maxSkillBytes: 8 * 1024 * 1024,
  maxArchiveFiles: 2000,
  maxArchiveEntries: 4000,
  maxArchiveBytes: 64 * 1024 * 1024,
};

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|lock)$/;
const CONFLICT_RE = /^(?:<{7} |={7}$|>{7} )/m;

function validOverlaySkillName(name) {
  if (!name || name.length > 64) return false;
  if (name.length === 1) return /^[a-z0-9]$/.test(name);
  return /^[a-z0-9][a-z0-9_-]*[a-z0-9]$/.test(name);
}

function isBinary(rel, raw) {
  return BINARY_EXT.test(rel) || raw.includes(0) || !Buffer.from(raw.toString("utf8")).equals(raw);
}

function walkStrict(dir, depth = 0, stats = { files: 0, entries: 0, bytes: 0, maxDepth: 0, filePaths: [] }, problems = []) {
  stats.maxDepth = Math.max(stats.maxDepth, depth);
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = relative(PACK_DIR, full);
    const st = lstatSync(full);
    stats.entries += 1;
    if (st.isSymbolicLink()) {
      problems.push(`symlink forbidden in pack/: ${rel}`);
      continue;
    }
    if (st.isDirectory()) {
      walkStrict(full, depth + 1, stats, problems);
    } else if (st.isFile()) {
      stats.files += 1;
      stats.bytes += st.size;
      stats.filePaths.push(full);
    } else {
      problems.push(`special file forbidden in pack/: ${rel}`);
    }
  }
  return stats;
}

function markdownTargets(text) {
  const targets = [];
  for (const [, raw] of text.matchAll(/\]\(([^)\n]*)\)/g)) targets.push(parseDestination(raw));
  for (const [, raw] of text.matchAll(/^\s{0,3}\[(?!\^)[^\]\n]+\]:\s*(.+)$/gm)) {
    targets.push(parseDestination(raw));
  }
  return targets.filter(Boolean);
}

function parseDestination(raw) {
  const value = raw.trim();
  if (value.startsWith("<")) {
    const close = value.indexOf(">");
    return close === -1 ? value : value.slice(1, close);
  }
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (/\s/.test(ch)) break;
    if (ch === "\\" && i + 1 < value.length) {
      out += value[i + 1];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function pathIsInside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateMarkdownLinks(skillsDir, problems) {
  const root = resolve(skillsDir);
  const realRoot = realpathSync(root);
  const stats = walkStrict(root, 0, { files: 0, entries: 0, bytes: 0, maxDepth: 0, filePaths: [] }, []);
  for (const file of stats.filePaths.filter((p) => p.endsWith(".md"))) {
    const text = readFileSync(file, "utf8");
    for (const target of markdownTargets(text)) {
      if (target.startsWith("#") || target.startsWith("//")) continue;
      const scheme = target.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
      if (scheme && scheme !== "file") continue;

      const encodedPath = target.split(/[?#]/, 1)[0];
      if (!encodedPath || /^[A-Za-z]+$/.test(encodedPath)) continue;

      let decoded;
      try {
        decoded = decodeURIComponent(encodedPath);
      } catch {
        problems.push(`broken markdown link: ${relative(root, file)} -> ${target} (invalid URI encoding)`);
        continue;
      }

      const resolved = resolve(dirname(file), decoded);
      if (scheme === "file" || isAbsolute(decoded) || !pathIsInside(root, resolved)) {
        problems.push(`broken markdown link: ${relative(root, file)} -> ${target} (escapes skills tree)`);
      } else if (!existsSync(resolved)) {
        problems.push(`broken markdown link: ${relative(root, file)} -> ${target} (missing target)`);
      } else if (!pathIsInside(realRoot, realpathSync(resolved))) {
        problems.push(`broken markdown link: ${relative(root, file)} -> ${target} (escapes through symlink)`);
      }
    }
  }
}

function runNovaSheetUnitTests(models) {
  const catalog = {
    providers: [
      {
        id: "claude",
        name: "Claude",
        available: true,
        authenticated: true,
        models: [
          { id: "claude-opus-5-5", supportsEffort: true },
          { id: "claude-fable-5-2", supportsEffort: true },
        ],
        capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
      },
      {
        id: "antigravity",
        name: "Antigravity",
        available: true,
        authenticated: true,
        models: [{ id: "gemini-4-neon", supportsEffort: true }],
        capabilities: { effortLevels: ["low", "medium", "high", "xhigh"] },
      },
      {
        id: "codex",
        name: "Codex",
        available: true,
        authenticated: true,
        models: [
          { id: "gpt-6.2-sol", supportsEffort: true },
          { id: "gpt-mini-no-effort", supportsEffort: false },
        ],
        capabilities: { effortLevels: ["low", "medium", "high"] },
      },
      {
        id: "offline",
        name: "Offline",
        available: false,
        authenticated: true,
        models: [{ id: "foo-1", supportsEffort: true }],
        capabilities: { effortLevels: ["medium"] },
      },
    ],
  };

  // 1. parseEntry & family
  assert.deepEqual(parseEntry("claude/claude-opus-5-5 effort=xhigh"), {
    providerId: "claude",
    modelId: "claude-opus-5-5",
    effort: "xhigh",
  });
  assert.equal(parseEntry("inherit-parent"), null);
  assert.equal(parseEntry("auto"), null);
  assert.throws(() => parseEntry("inherit-parent effort=high"));
  assert.throws(() => parseEntry("claude-opus-5-5"));
  assert.throws(() => parseEntry("claude/claude-opus-5-5 thought_level=high"));

  assert.equal(family("claude-opus-5-5"), "claude");
  assert.equal(family("claude-fable-5-2"), "claude-fable");
  assert.equal(family("gemini-4-neon"), "gemini");
  assert.equal(family("openrouter/gpt-6.2-sol"), "gpt");
  assert.equal(
    panelFamilies([
      parseEntry("claude/claude-opus-5-5 effort=high"),
      parseEntry("antigravity/gemini-4-neon effort=xhigh"),
      null,
    ]).size,
    2,
  );

  // 2. Valid full sheet
  const validMd = [
    "# defaults: 3",
    "# budget: medium (high)",
    "feature, refactoring: claude/claude-opus-5-5 effort=high",
    "bug-fix: inherit-parent",
    "perf-issue: auto",
    "hillclimb: claude/claude-opus-5-5 effort=high",
    "judgment and prose: claude/claude-fable-5-2 effort=high",
    "arena runners: claude/claude-opus-5-5 effort=high, antigravity/gemini-4-neon effort=high, codex/gpt-6.2-sol effort=medium",
    "arena cross-judge pool: claude/claude-opus-5-5 effort=high, antigravity/gemini-4-neon effort=high",
    "swarm workers: codex/gpt-6.2-sol effort=medium",
    "interrogate reviewers: claude/claude-opus-5-5 effort=high, antigravity/gemini-4-neon effort=high",
    "how explorer: retired-role-ignored",
    "session hook: on",
  ].join("\n");
  const validProblems = checkSheet(parseSheet(validMd), {
    roles: models.roles,
    defaults: models.tiers,
    catalog,
    retired: models.retired,
  });
  assert.deepEqual(validProblems, [], `expected valid sheet to pass, got: ${validProblems.join("; ")}`);

  // 3. Invalid cases caught
  const badMd = [
    "feature, refactoring: offline/foo-1 effort=medium",
    "bug-fix: codex/gpt-6.2-sol effort=xhigh",
    "perf-issue: codex/gpt-mini-no-effort effort=low",
    "arena runners: claude/claude-opus-5-5 effort=high, inherit-parent",
    "unknown role: claude/claude-opus-5-5 effort=high",
    "session hook: maybe",
    "BadLineWithoutLowercase: claude/claude-opus-5-5",
  ].join("\n");
  const badProblems = checkSheet(parseSheet(badMd), {
    roles: models.roles,
    defaults: models.tiers,
    catalog,
    retired: models.retired,
  });
  assert.ok(badProblems.some((p) => p.includes("not available")), "should flag unavailable provider");
  assert.ok(badProblems.some((p) => p.includes("effort=xhigh")), "should flag unsupported effort level");
  assert.ok(badProblems.some((p) => p.includes("does not support effort")), "should flag supportsEffort=false");
  assert.ok(badProblems.some((p) => p.includes("at least two model families")), "should flag single-family panel");
  assert.ok(badProblems.some((p) => p.includes("not a pstack role")), "should flag unknown role");
  assert.ok(badProblems.some((p) => p.includes("not on or off")), "should flag invalid session hook");
  assert.ok(badProblems.some((p) => p.includes("line 7:")), "should flag malformed line");
}

function main() {
  const problems = [];

  // 1. VERSION & package.json
  const version = readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version)) {
    problems.push(`VERSION "${version}" is not valid semver`);
  }
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  if (pkg.version !== version) {
    problems.push(`package.json version "${pkg.version}" != VERSION "${version}"`);
  }

  // 2. pack/models.json
  const models = loadModels(REPO_ROOT);
  for (const [tier, value] of Object.entries(models.tiers)) {
    const list = [value].flat();
    const parsed = [];
    for (const raw of list) {
      try {
        parsed.push(parseEntry(raw));
      } catch (err) {
        problems.push(`pack/models.json tier "${tier}": ${err.message}`);
      }
    }
    if (Array.isArray(value) && panelFamilies(parsed).size < 2) {
      problems.push(`pack/models.json panel tier "${tier}" must span >= 2 model families`);
    }
  }
  for (const role of models.roles) {
    if (!(role.tier in models.tiers)) {
      problems.push(`pack/models.json role "${role.role}" references unknown tier "${role.tier}"`);
    }
    if (!existsSync(join(SKILLS_DIR, role.skill, "SKILL.md"))) {
      problems.push(`pack/models.json role "${role.role}" references missing skill "${role.skill}"`);
    }
  }

  // 3. pack/session-start.md
  const sessionStartPath = join(PACK_DIR, "session-start.md");
  if (!existsSync(sessionStartPath) || !readFileSync(sessionStartPath, "utf8").trim()) {
    problems.push("pack/session-start.md is missing or empty");
  }

  // 4. Whole-pack tree walk & archive limits
  const totalStats = walkStrict(PACK_DIR, 0, { files: 0, entries: 0, bytes: 0, maxDepth: 0, filePaths: [] }, problems);
  if (totalStats.files > LIMITS.maxArchiveFiles) {
    problems.push(`pack/ has ${totalStats.files} files (limit ${LIMITS.maxArchiveFiles})`);
  }
  if (totalStats.entries > LIMITS.maxArchiveEntries) {
    problems.push(`pack/ has ${totalStats.entries} entries (limit ${LIMITS.maxArchiveEntries})`);
  }
  if (totalStats.bytes > LIMITS.maxArchiveBytes) {
    problems.push(`pack/ uncompressed size ${totalStats.bytes} exceeds ${LIMITS.maxArchiveBytes} bytes`);
  }

  // 5. Skills validation & per-skill overlay limits
  const skillEntries = readdirSync(SKILLS_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const skillDirs = skillEntries.filter((e) => e.isDirectory());
  if (skillDirs.length === 0) problems.push("pack/skills/ contains no skills");
  if (skillDirs.length > LIMITS.maxSkills) {
    problems.push(`pack/skills/ has ${skillDirs.length} skills (limit ${LIMITS.maxSkills})`);
  }

  for (const entry of skillEntries) {
    if (!entry.isDirectory()) {
      problems.push(`non-directory entry under pack/skills/: ${entry.name}`);
      continue;
    }
    const name = entry.name;
    if (!validOverlaySkillName(name)) {
      problems.push(`invalid Nova overlay skill dir name: "${name}"`);
    }
    const skillRoot = join(SKILLS_DIR, name);
    const skillStats = walkStrict(skillRoot, 0, { files: 0, entries: 0, bytes: 0, maxDepth: 0, filePaths: [] }, problems);
    if (skillStats.files > LIMITS.maxSkillFiles) {
      problems.push(`skill "${name}" has ${skillStats.files} files (limit ${LIMITS.maxSkillFiles})`);
    }
    if (skillStats.bytes > LIMITS.maxSkillBytes) {
      problems.push(`skill "${name}" size ${skillStats.bytes} bytes exceeds ${LIMITS.maxSkillBytes} bytes`);
    }
    if (skillStats.maxDepth > LIMITS.maxSkillDepth) {
      problems.push(`skill "${name}" nesting depth ${skillStats.maxDepth} exceeds ${LIMITS.maxSkillDepth}`);
    }

    const skillMdPath = join(skillRoot, "SKILL.md");
    if (!existsSync(skillMdPath)) {
      problems.push(`skill "${name}" missing SKILL.md`);
      continue;
    }
    const text = readFileSync(skillMdPath, "utf8");
    const { data, raw } = parseFrontmatter(text);
    if (!data) {
      problems.push(`pack/skills/${name}/SKILL.md missing YAML frontmatter`);
      continue;
    }
    if (data.name !== name) {
      problems.push(`pack/skills/${name}/SKILL.md frontmatter name "${data.name}" != dir "${name}"`);
    }
    if (!data.description || typeof data.description !== "string" || !data.description.trim()) {
      problems.push(`pack/skills/${name}/SKILL.md missing description`);
    }
    for (const line of raw.split("\n")) {
      if (CURSOR_ONLY_KEYS.test(line)) {
        problems.push(`pack/skills/${name}/SKILL.md contains Cursor-only frontmatter key: ${line}`);
      }
    }
    const isEntry = USER_ENTRY_SKILLS.has(name);
    if (isEntry && data["disable-model-invocation"] === true) {
      problems.push(`user entry-point skill "${name}" must not set disable-model-invocation: true`);
    }
    if (!isEntry && data["disable-model-invocation"] !== true) {
      problems.push(`internal skill "${name}" should keep disable-model-invocation: true`);
    }
  }

  // 6. Agents validation
  const agentFiles = readdirSync(AGENTS_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of agentFiles) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      problems.push(`unexpected entry in pack/agents/: ${entry.name}`);
      continue;
    }
    const stem = entry.name.slice(0, -3);
    const text = readFileSync(join(AGENTS_DIR, entry.name), "utf8");
    const { data, raw } = parseFrontmatter(text);
    if (!data) {
      problems.push(`pack/agents/${entry.name} missing YAML frontmatter`);
      continue;
    }
    if (data.name !== stem) {
      problems.push(`pack/agents/${entry.name} frontmatter name "${data.name}" != "${stem}"`);
    }
    if (!data.description || !String(data.description).trim()) {
      problems.push(`pack/agents/${entry.name} missing description`);
    }
    for (const line of raw.split("\n")) {
      if (CURSOR_ONLY_KEYS.test(line)) {
        problems.push(`pack/agents/${entry.name} contains Cursor-only frontmatter key: ${line}`);
      }
    }
  }

  // 7. Denylist & conflict marker scan across all pack/ text files
  const { denylist } = parseSubstitutions(
    JSON.parse(readFileSync(join(REPO_ROOT, "tools/substitutions.json"), "utf8")),
  );
  for (const full of totalStats.filePaths) {
    const rel = relative(REPO_ROOT, full);
    const raw = readFileSync(full);
    if (isBinary(rel, raw)) continue;
    const text = raw.toString("utf8");
    if (CONFLICT_RE.test(text)) {
      problems.push(`unresolved git conflict marker in ${rel}`);
    }
    problems.push(...denylistHits(rel, text, denylist));
  }

  // 8. Relative markdown links inside pack/skills/
  validateMarkdownLinks(SKILLS_DIR, problems);

  // 9. Stamped regions fresh
  const staleRegions = stampAllRegions(REPO_ROOT, { check: true });
  for (const rel of staleRegions) {
    problems.push(`stamped region out of sync with pack/models.json: ${rel}`);
  }

  // 10. nova-sheet.mjs unit tests
  try {
    runNovaSheetUnitTests(models);
  } catch (err) {
    problems.push(`nova-sheet.mjs unit tests failed: ${err.message}`);
  }

  if (problems.length) {
    console.error(`FAIL: ${problems.length} validation error(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }

  const sizeMiB = (totalStats.bytes / (1024 * 1024)).toFixed(2);
  console.log(
    `ok: nova-pstack v${version} valid (${skillDirs.length} skills, ${agentFiles.length} agents, ${totalStats.files} files, ${sizeMiB} MiB uncompressed; nova-sheet tests passed)`,
  );
}

main();
