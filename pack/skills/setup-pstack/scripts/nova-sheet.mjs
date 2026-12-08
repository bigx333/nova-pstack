#!/usr/bin/env node
// Nova pstack model sheet parser and validator.
//
// Format: one `<role>: <entry>` line per role, or a comma-separated list for a
// panel role. Each entry is `<provider_id>/<model_id>` with optional
// `effort=<level>`, or `inherit-parent` / `auto`. Entries map directly onto
// Glitched Nova's `subagent_create` parameters (`provider_id`, `model_id`,
// `effort`).
//
//   node nova-sheet.mjs <sheet.md> [catalog.json]
//
// Prints one line per problem and exits 1 when any problem is found.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const INHERIT = ["inherit-parent", "auto"];
const HOOK_VALUES = ["on", "off"];

// Parse one target entry. Returns null for inherit-parent / auto.
export function parseEntry(text) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty entry");
  const [target, ...pairs] = trimmed.split(/\s+/);
  if (INHERIT.includes(target)) {
    if (pairs.length) throw new Error(`"${trimmed}": ${target} takes no options`);
    return null;
  }
  const match = target.match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/);
  if (!match) {
    throw new Error(`"${trimmed}" must start with <provider_id>/<model_id>`);
  }
  const options = Object.create(null);
  for (const pair of pairs) {
    const opt = pair.match(/^([A-Za-z0-9_]+)=([A-Za-z0-9._-]+)$/);
    if (!opt) throw new Error(`"${trimmed}": "${pair}" is not <key>=<value>`);
    if (opt[1] !== "effort") {
      throw new Error(`"${trimmed}": unsupported option "${opt[1]}" (Nova entries accept effort=<level>)`);
    }
    if (opt[1] in options) throw new Error(`"${trimmed}" sets "${opt[1]}" twice`);
    options[opt[1]] = opt[2];
  }
  return {
    providerId: match[1],
    modelId: match[2],
    effort: options.effort ?? null,
  };
}

// Model family is the first hyphen-delimited segment of the model ID's last
// path segment, with `claude-fable` treated as its own family.
export function family(modelId) {
  const id = modelId.split("/").pop();
  return /^claude-fable(?:-|$)/.test(id) ? "claude-fable" : id.split("-")[0];
}

// Distinct model families across concrete targets (inherit-parent/auto omitted).
export function panelFamilies(entries) {
  return new Set(entries.filter(Boolean).map((e) => family(e.modelId)));
}

// Parse non-blank, non-comment lines from models.md.
export function parseSheet(markdown) {
  return markdown
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .flatMap((line, i) => {
      if (line.trim() === "" || line.startsWith("#")) return [];
      const match = line.match(/^([a-z][a-z ,-]*[a-z]): (\S(?:.*\S)?)$/);
      return [{ line: i + 1, key: match?.[1], value: match?.[2] }];
    });
}

// Validate a parsed sheet against models.json roles/defaults and an optional
// `provider_capabilities` JSON catalog (`{ providers: [...] }`).
export function checkSheet(sheet, { roles, defaults, catalog = null, retired = [] }) {
  const problems = [];
  const byRole = new Map(roles.flatMap((r) => [[r.role, r], ...(r.alias ? [[r.alias, r]] : [])]));
  const seen = new Set();

  for (const { line, key, value } of sheet) {
    if (!key) {
      problems.push(
        `line ${line}: not a "<role>: <value>" line (lowercase role, one space after colon, no indent or markup)`,
      );
      continue;
    }
    if (retired.includes(key)) continue;
    const canonical = byRole.get(key)?.role ?? key;
    if (seen.has(canonical)) problems.push(`"${key}" appears twice; only one line may set it`);
    seen.add(canonical);

    if (key === "session hook") {
      if (!HOOK_VALUES.includes(value)) problems.push(`session hook: "${value}" is not on or off`);
      continue;
    }
    if (key === "default effort") {
      problems.push("default effort: Nova entries carry effort=<level> inline; delete this line");
      continue;
    }

    const role = byRole.get(key);
    if (!role) {
      problems.push(`"${key}" is not a pstack role`);
      continue;
    }

    const texts = value.split(",");
    const isList = Array.isArray(defaults[role.tier]);
    if (!isList && texts.length > 1) problems.push(`${key}: takes one entry, not a list`);

    const entries = [];
    for (const text of texts) {
      try {
        entries.push(parseEntry(text));
      } catch (err) {
        problems.push(`${key}: ${err.message}`);
      }
    }

    const runnable = [];
    for (const entry of entries.filter(Boolean)) {
      const found = checkTarget(entry, catalog);
      problems.push(...found.map((p) => `${key}: ${p}`));
      if (!found.length) runnable.push(entry);
    }

    const concreteTexts = texts.map((t) => t.trim()).filter((t) => !INHERIT.includes(t));
    if (new Set(concreteTexts).size < concreteTexts.length) {
      problems.push(`${key}: lists the same target twice`);
    }

    if (isList) {
      const families = panelFamilies(runnable);
      if (families.size < 2) {
        problems.push(
          `${key}: a panel needs at least two model families among its targets (inherit-parent does not count), got ${[...families].join(", ") || "none"}`,
        );
      }
    }
  }

  for (const role of roles.filter((r) => !seen.has(r.role))) {
    for (const rawEntry of [defaults[role.tier]].flat()) {
      const parsed = parseEntry(rawEntry);
      if (!parsed) continue;
      problems.push(
        ...checkTarget(parsed, catalog).map((p) => `${role.role} (no line, tier default): ${p}`),
      );
    }
  }

  return problems;
}

export function checkTarget({ providerId, modelId, effort }, catalog) {
  if (!catalog) return [];
  const providers = Array.isArray(catalog.providers) ? catalog.providers : [];
  const at = `${providerId}/${modelId}`;
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return [`${at}: provider "${providerId}" not found in provider_capabilities`];
  if (provider.available === false) return [`${at}: provider "${providerId}" is not available`];
  if (provider.authenticated === false) return [`${at}: provider "${providerId}" is not authenticated`];

  const models = Array.isArray(provider.models) ? provider.models : [];
  const listed = models.find((m) => m.id === modelId);
  if (!listed) return [`${at}: provider "${providerId}" does not list model "${modelId}"`];

  if (effort) {
    const levels = provider.capabilities?.effortLevels ?? [];
    if (listed.supportsEffort === false) {
      return [`${at}: model "${modelId}" does not support effort`];
    }
    if (levels.length > 0 && !levels.includes(effort)) {
      return [`${at}: effort=${effort} is not in supported effortLevels (${levels.join(", ")})`];
    }
  }
  return [];
}

const invoked = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : null;
if (invoked === fileURLToPath(import.meta.url)) {
  const [sheetPath, catalogPath] = process.argv.slice(2);
  if (!sheetPath) {
    console.error("usage: nova-sheet.mjs <sheet.md> [catalog.json]");
    process.exit(2);
  }
  const { roles, tiers, retired } = JSON.parse(readFileSync(new URL("../../../models.json", import.meta.url), "utf8"));
  const catalog = catalogPath ? JSON.parse(readFileSync(catalogPath, "utf8")) : null;
  const problems = checkSheet(parseSheet(readFileSync(sheetPath, "utf8")), {
    roles,
    defaults: tiers,
    catalog,
    retired,
  });
  for (const problem of problems) console.log(problem);
  if (problems.length) process.exit(1);
  console.log("ok: every role line parses and matches Glitched Nova capabilities");
}
