#!/usr/bin/env node
// Deterministic upstream compiler and 3-way merge sync for nova-pstack.
//
// Usage:
//   bun tools/sync.mjs --check [--clone <dir>]
//   bun tools/sync.mjs --bootstrap [--dry-run] [--clone <dir>] [<component> [<sha>]]
//   bun tools/sync.mjs [--dry-run] [--clone <dir>] [<component> [<sha>]]
//   bun tools/sync.mjs <new-sha> [--dry-run] [--clone <dir>]
//
// Adapted from chhoumann/t3-pstack (MIT) for Glitched Nova (`pack/`).

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { deriveNova, loadModels } from "./derive-nova.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIPPED_DIRS = new Set([".git", "node_modules"]);
const RULE_FIELDS = new Set(["pattern", "regex", "files", "replacement", "rationale"]);
const FORK_FIELDS = ["kind", "why", "since", "upstream"];
const FORK_KINDS = new Set(["port-feature", "policy"]);
const UPSTREAM_LINK = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(pull|issues)\/\d+$/;
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|lock)$/;
const FORK_OUTCOMES = new Set(["forked", "mode-only", "merged", "conflicted"]);
const NO_COMMON_ANCESTOR = Buffer.alloc(0);

export function walk(dir) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  return entries.flatMap((entry) => {
    if (SKIPPED_DIRS.has(entry.name)) return [];
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

export function parseRule(rule, i) {
  const fail = (message) => {
    throw new Error(`substitutions[${i}]: ${message}`);
  };
  const unknown = Object.keys(rule).filter((field) => !RULE_FIELDS.has(field));
  if (unknown.length) fail(`unknown field ${unknown.map((f) => `"${f}"`).join(", ")}`);
  const { pattern, regex, files, replacement, rationale } = rule;
  const source = pattern ?? regex;
  if ((pattern == null) === (regex == null) || typeof source !== "string" || !source) {
    fail("needs exactly one of a non-empty pattern or regex");
  }
  if (typeof replacement !== "string") fail("needs a replacement string");
  if (typeof rationale !== "string" || !rationale) fail("needs a rationale");
  if (files != null && typeof files !== "string") fail("files must be a regex source string");
  return {
    key: pattern ?? (files ? `${regex} in ${files}` : regex),
    match: pattern ?? new RegExp(regex, "g"),
    files: files ? new RegExp(files) : null,
    replacement,
  };
}

export function parseSubstitutions({ substitutions, denylist }) {
  const rules = substitutions.map(parseRule);
  substitutions.forEach((later, j) => {
    const earlier = substitutions.slice(0, j).findIndex((r) => r.pattern && later.pattern?.includes(r.pattern));
    if (earlier !== -1) {
      throw new Error(
        `substitutions[${j}] "${later.pattern}" contains substitutions[${earlier}] "${substitutions[earlier].pattern}", ` +
          "which runs first and consumes it; move it above",
      );
    }
  });
  return { substitutions: rules, denylist };
}

export function parseForks(registry, components) {
  return Object.fromEntries(
    Object.entries(registry).map(([component, entries]) => {
      const spec = components[component];
      if (!spec) throw new Error(`forks.json: unknown component "${component}"`);
      const prefix = `${spec.localPath}/`;
      const forks = new Map();
      for (const [path, entry] of Object.entries(entries)) {
        const fail = (message) => {
          throw new Error(`forks.json ${component} "${path}": ${message}`);
        };
        if (!path.startsWith(prefix)) fail(`not under ${spec.localPath}`);
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) fail("must be an object");
        const unknown = Object.keys(entry).filter((field) => !FORK_FIELDS.includes(field));
        if (unknown.length) fail(`unknown field ${unknown.map((f) => `"${f}"`).join(", ")}`);
        const missing = FORK_FIELDS.filter((field) => entry[field] == null);
        if (missing.length) fail(`missing field ${missing.map((f) => `"${f}"`).join(", ")}`);
        if (!FORK_KINDS.has(entry.kind)) fail(`unknown kind "${entry.kind}"; use port-feature or policy`);
        if (typeof entry.why !== "string" || !entry.why.trim()) fail("why must be a sentence");
        if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(entry.since)) fail(`since "${entry.since}" is not a version`);
        if (entry.upstream !== "not-proposed" && !UPSTREAM_LINK.test(entry.upstream)) {
          fail(`upstream "${entry.upstream}" is neither not-proposed nor a GitHub pull or issue URL`);
        }
        forks.set(path.slice(prefix.length), entry);
      }
      return [component, forks];
    }),
  );
}

export function applySubstitutions(text, rules, rel = "") {
  const counts = new Map();
  let out = text;
  for (const rule of rules) {
    if (rule.files && !rule.files.test(rel)) continue;
    let n = 0;
    out = out.replaceAll(rule.match, () => {
      n++;
      return rule.replacement;
    });
    if (n) counts.set(rule.key, (counts.get(rule.key) ?? 0) + n);
  }
  return { text: out, counts };
}

export function denylistHits(path, text, denylist) {
  const hits = [];
  text.split("\n").forEach((line, i) => {
    for (const { token, regex, hint } of denylist) {
      if (token ? line.includes(token) : new RegExp(regex).test(line)) {
        hits.push(`${path}:${i + 1}: "${token ?? regex}" — ${hint}`);
      }
    }
  });
  return hits;
}

const isBinary = (rel, raw) => BINARY.test(rel) || raw.includes(0) || !Buffer.from(raw.toString("utf8")).equals(raw);

export function mergeFile(ours, base, theirs) {
  const scratch = mkdtempSync(join(tmpdir(), "nova-pstack-merge-"));
  try {
    for (const [name, buffer] of Object.entries({ ours, base, theirs })) {
      writeFileSync(join(scratch, name), buffer);
    }
    const labels = ["-L", "local", "-L", "base", "-L", "upstream"];
    const args = [
      "merge-file",
      "-p",
      "--no-diff3",
      ...labels,
      join(scratch, "ours"),
      join(scratch, "base"),
      join(scratch, "theirs"),
    ];
    try {
      const merged = execFileSync("git", args, { stdio: ["ignore", "pipe", "inherit"] });
      return { clean: true, buffer: merged };
    } catch (error) {
      if (!(error.status >= 1 && error.status <= 127)) throw error;
      if (!error.stdout?.includes("<<<<<<< local")) {
        throw new Error(`git merge-file reported conflicts (exit ${error.status}) but printed no markers`, { cause: error });
      }
      return { clean: false, hunks: error.status, buffer: error.stdout };
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function changedLines(base, kept) {
  const scratch = mkdtempSync(join(tmpdir(), "nova-pstack-diff-"));
  try {
    writeFileSync(join(scratch, "kept"), kept);
    const args = ["diff", "--no-index", "--numstat", "--text", "-", join(scratch, "kept")];
    const diff = spawnSync("git", args, { input: base, encoding: "utf8" });
    if (diff.status !== 1 || !diff.stdout) throw new Error(`git diff --no-index failed: ${diff.stderr}`);
    const [added, removed] = diff.stdout.split("\t").map(Number);
    return added + removed;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function isExcluded(rel, exclude) {
  return exclude.some((entry) => {
    const prefix = entry.replace(/\/$/, "");
    return rel === prefix || rel.startsWith(`${prefix}/`);
  });
}

const gitMode = (mode) => (mode & 0o100 ? 0o755 : 0o644);
const dirsAbove = (rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
const same = (a, b) => Boolean(a?.bytes && b?.bytes?.equals(a.bytes) && a.mode === b.mode);
const lstatIn = (dir, name) => lstatSync(join(dir, name), { throwIfNoEntry: false });

const lazyFile = (mode, load) => {
  let loaded;
  return {
    mode,
    get bytes() { return (loaded ??= load()).bytes; },
    get counts() { return (loaded ??= load()).counts; },
    get binary() { return (loaded ??= load()).binary; },
  };
};

export function classify({ old = null, new: next = null, local = null }) {
  if (next?.symlink || local?.symlink) return { kind: "symlink" };
  if (!next) {
    if (!local) return null;
    return same(old, local) ? { kind: "deleted" } : { kind: "removed-upstream", kept: local.bytes };
  }
  const writing = (kind, bytes = next.bytes, mode = next.mode) => ({ kind, write: { bytes, mode }, counts: next.counts });
  if (!local) return writing("added");
  if (same(local, next)) return { kind: "unchanged", kept: local.bytes };
  if (same(local, old)) return writing("updated");
  if (same(old, next)) {
    if (local.bytes.equals(old.bytes)) return { kind: "mode-only", kept: local.bytes };
    return { kind: "forked", kept: local.bytes, changed: changedLines(old.bytes, local.bytes) };
  }
  if (next.binary || local.binary) return { kind: "binary-conflict" };
  const merged = mergeFile(local.bytes, old?.bytes ?? NO_COMMON_ANCESTOR, next.bytes);
  const mode = next.mode === old?.mode ? local.mode : next.mode;
  if (merged.clean) {
    const kind = same({ bytes: merged.buffer, mode }, next) ? "updated" : "merged";
    return writing(kind, merged.buffer, mode);
  }
  return { ...writing("conflicted", merged.buffer, mode), hunks: merged.hunks };
}

export function syncComponent({
  oldDir,
  newDir,
  localDir,
  rules,
  denylist = [],
  exclude = [],
  carriedElsewhere = [],
  derive = (_, t) => t,
  forks = null,
  atPin = false,
  dryRun = false,
  lookUp = lstatIn,
}) {
  const report = {
    written: [],
    deleted: [],
    forked: [],
    portOnly: [],
    conflicts: [],
    binaryConflicts: [],
    collisions: [],
    undeclared: [],
    stale: [],
    unchanged: 0,
    excluded: 0,
    counts: new Map(),
    hits: [],
  };
  const portForm = (rel, raw) => {
    if (isBinary(rel, raw)) return { bytes: raw, counts: new Map(), binary: true };
    const sub = applySubstitutions(raw.toString("utf8"), rules, rel);
    return { bytes: Buffer.from(derive(rel, sub.text)), counts: sub.counts };
  };
  const listed = (dir) => new Set(walk(dir).map((file) => relative(dir, file)));
  const [oldPaths, newPaths, localPaths] = [listed(oldDir), listed(newDir), listed(localDir)];

  const upstream = (dir, paths, rel) => {
    if (!paths.has(rel)) return null;
    const file = join(dir, rel);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return { symlink: true };
    return lazyFile(gitMode(stat.mode), () => portForm(rel, readFileSync(file)));
  };
  const portCopy = (rel) => {
    if (!localPaths.has(rel)) return null;
    const file = join(localDir, rel);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return { symlink: true };
    return lazyFile(gitMode(stat.mode), () => {
      const bytes = readFileSync(file);
      return { bytes, binary: isBinary(rel, bytes) };
    });
  };
  const elsewhere = new Set(carriedElsewhere);
  const upstreamDirs = new Set([...oldPaths, ...newPaths].filter((rel) => !isExcluded(rel, exclude)).flatMap(dirsAbove));
  const isLink = (rel) => localPaths.has(rel) && lstatSync(join(localDir, rel)).isSymbolicLink();

  const outcomeOf = (rel) => {
    if (isExcluded(rel, exclude)) return newPaths.has(rel) ? { kind: "excluded" } : null;
    if (dirsAbove(rel).some(isLink)) return null;
    if (!oldPaths.has(rel) && !newPaths.has(rel)) {
      if (upstreamDirs.has(rel) && isLink(rel)) return { kind: "symlink" };
      return elsewhere.has(rel) ? null : { kind: "port-only" };
    }
    try {
      return classify({ old: upstream(oldDir, oldPaths, rel), new: upstream(newDir, newPaths, rel), local: portCopy(rel) });
    } catch (error) {
      throw new Error(`${rel}: ${error.message}`, { cause: error });
    }
  };
  const outcomes = [...new Set([...newPaths, ...oldPaths, ...localPaths])].flatMap((rel) => {
    const outcome = outcomeOf(rel);
    return outcome ? [{ rel, ...outcome }] : [];
  });

  const blockerOf = (rel) => {
    if (!existsSync(localDir)) return null;
    const parts = rel.split("/");
    let dir = localDir;
    for (const [i, part] of parts.entries()) {
      const pathTo = (name) => [...parts.slice(0, i), name].join("/");
      const entries = readdirSync(dir, { withFileTypes: true });
      const entry = entries.find(({ name }) => name === part);
      if (!entry) {
        const found = lookUp(dir, part);
        if (!found) return null;
        const twin = entries.find(({ name }) => lstatSync(join(dir, name)).ino === found.ino);
        return [pathTo(twin?.name ?? part), `same entry as upstream's ${pathTo(part)} on this filesystem`];
      }
      const last = i === parts.length - 1;
      if (last && entry.isDirectory()) return [pathTo(part), "a directory where upstream has a file"];
      if (!last && !entry.isDirectory()) return [pathTo(part), "a file where upstream has a directory"];
      dir = join(dir, part);
    }
    return null;
  };
  const collisions = new Map();
  for (const { rel, write } of outcomes) {
    const blocker = write && blockerOf(rel);
    if (blocker) collisions.set(...blocker);
  }
  report.collisions = [...collisions].map(([rel, reason]) => ({ rel, reason })).sort((a, b) => a.rel.localeCompare(b.rel));

  for (const { rel, kind, write, kept, counts, changed, hunks } of outcomes) {
    const scanned = write?.bytes ?? kept;
    if (scanned && !isBinary(rel, scanned)) report.hits.push(...denylistHits(rel, scanned.toString("utf8"), denylist));
    if (write) {
      report.written.push({ kind, rel });
      counts.forEach((n, p) => report.counts.set(p, (report.counts.get(p) ?? 0) + n));
    }
    if (kind === "unchanged") report.unchanged++;
    else if (kind === "excluded") report.excluded++;
    else if (kind === "forked") report.forked.push({ rel, changed });
    else if (kind === "mode-only") report.forked.push({ rel, changed: 0, modeOnly: true });
    else if (kind === "conflicted") report.conflicts.push({ rel, reason: "conflict", hunks });
    else if (kind === "symlink" || kind === "removed-upstream") report.conflicts.push({ rel, reason: kind });
    else if (kind === "binary-conflict") report.binaryConflicts.push(rel);
    else if (kind === "deleted") report.deleted.push(rel);
    else if (kind === "port-only") report.portOnly.push(rel);
    else if (!["added", "updated", "merged"].includes(kind)) throw new Error(`${rel}: no report entry for ${kind}`);
  }
  report.forked.sort((a, b) => b.changed - a.changed);
  if (forks) {
    const outcomeOfPath = new Map(outcomes.map(({ rel, kind }) => [rel, kind]));
    report.undeclared = outcomes.filter(({ rel, kind }) => FORK_OUTCOMES.has(kind) && !forks.has(rel)).map(({ rel }) => rel);
    for (const rel of forks.keys()) {
      const kind = outcomeOfPath.get(rel);
      if (FORK_OUTCOMES.has(kind)) continue;
      const reason = localPaths.has(rel) ? `is no longer forked${kind ? ` (${kind})` : ""}` : "no longer exists";
      report.stale.push({ rel, reason });
    }
  }

  if (
    report.hits.length ||
    report.binaryConflicts.length ||
    report.collisions.length ||
    report.undeclared.length ||
    (atPin && (report.stale.length || report.written.length)) ||
    dryRun
  ) {
    return report;
  }

  for (const { rel, kind, write } of outcomes) {
    const localFile = join(localDir, rel);
    if (write) {
      mkdirSync(dirname(localFile), { recursive: true });
      const held = lstatSync(localFile, { throwIfNoEntry: false });
      writeFileSync(localFile, write.bytes, { mode: write.mode });
      if (held && gitMode(held.mode) !== write.mode) {
        const bits = held.mode & 0o777;
        chmodSync(localFile, write.mode === 0o755 ? bits | ((bits & 0o444) >> 2) : bits & ~0o111);
      }
    } else if (kind === "deleted") {
      unlinkSync(localFile);
    }
  }
  return report;
}

export function unusedRules(rules, trees) {
  const used = new Set();
  for (const { dir, exclude = [] } of trees) {
    for (const file of walk(dir)) {
      const rel = relative(dir, file);
      if (isExcluded(rel, exclude) || lstatSync(file).isSymbolicLink()) continue;
      const raw = readFileSync(file);
      if (isBinary(rel, raw)) continue;
      for (const key of applySubstitutions(raw.toString("utf8"), rules, rel).counts.keys()) used.add(key);
    }
  }
  return rules.filter((rule) => !used.has(rule.key)).map((rule) => rule.key);
}

export function bootstrapComponent({
  newDir,
  localDir,
  rules,
  denylist = [],
  exclude = [],
  derive = (_, t) => t,
  forks = new Map(),
  dryRun = false,
}) {
  const report = { written: [], kept: [], symlinks: [], hits: [] };
  const writes = [];
  for (const file of walk(newDir)) {
    const rel = relative(newDir, file);
    if (isExcluded(rel, exclude)) continue;
    const link = dirsAbove(rel).find((dir) => lstatIn(localDir, dir)?.isSymbolicLink());
    if (link) {
      if (!report.symlinks.includes(link)) report.symlinks.push(link);
      continue;
    }
    const local = lstatSync(join(localDir, rel), { throwIfNoEntry: false });
    if (lstatSync(file).isSymbolicLink() || local?.isSymbolicLink()) {
      report.symlinks.push(rel);
      continue;
    }
    if (forks.has(rel) && local) {
      report.kept.push(rel);
      const bytes = readFileSync(join(localDir, rel));
      if (!isBinary(rel, bytes)) report.hits.push(...denylistHits(rel, bytes.toString("utf8"), denylist));
      continue;
    }
    const raw = readFileSync(file);
    const binary = isBinary(rel, raw);
    const bytes = binary ? raw : Buffer.from(derive(rel, applySubstitutions(raw.toString("utf8"), rules, rel).text));
    if (!binary) report.hits.push(...denylistHits(rel, bytes.toString("utf8"), denylist));
    writes.push({ rel, bytes, mode: gitMode(lstatSync(file).mode) });
    report.written.push(rel);
  }
  if (dryRun || report.hits.length || report.symlinks.length) return report;
  for (const { rel, bytes, mode } of writes) {
    const localFile = join(localDir, rel);
    mkdirSync(dirname(localFile), { recursive: true });
    writeFileSync(localFile, bytes);
    chmodSync(localFile, mode);
  }
  return report;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function pathsOtherComponentsCarry(clone, components, component) {
  const { localPath } = components[component];
  return Object.entries(components)
    .filter(([name]) => name !== component)
    .flatMap(([, other]) =>
      git(["-C", clone, "ls-tree", "-r", "-z", "--name-only", other.sha, "--", other.upstreamPath])
        .split("\0")
        .filter(Boolean)
        .map((path) => relative(other.upstreamPath, path))
        .filter((rel) => !isExcluded(rel, other.exclude ?? []))
        .map((rel) => relative(localPath, join(other.localPath, rel)))
        .filter((rel) => !rel.startsWith("../")),
    );
}

function parseCliArgs(rawArgs, componentNames) {
  const args = [...rawArgs];
  let localClone = null;
  const cloneAt = args.indexOf("--clone");
  if (cloneAt !== -1) {
    localClone = args[cloneAt + 1] ?? null;
    args.splice(cloneAt, 2);
  }
  const check = args.includes("--check");
  const dryRun = check || args.includes("--dry-run");
  const bootstrap = args.includes("--bootstrap");
  const positional = args.filter((a) => !["--check", "--dry-run", "--bootstrap"].includes(a));

  let targets = componentNames;
  let requestedSha = null;

  if (positional.length === 1) {
    if (componentNames.includes(positional[0])) {
      targets = [positional[0]];
    } else if (/^[0-9a-f]{7,40}$/.test(positional[0])) {
      requestedSha = positional[0];
    } else {
      throw new Error(`unexpected argument: ${JSON.stringify(positional[0])}`);
    }
  } else if (positional.length === 2) {
    if (!componentNames.includes(positional[0])) {
      throw new Error(`unknown component: ${JSON.stringify(positional[0])}`);
    }
    if (!/^[0-9a-f]{7,40}$/.test(positional[1])) {
      throw new Error(`invalid SHA: ${JSON.stringify(positional[1])}`);
    }
    targets = [positional[0]];
    requestedSha = positional[1];
  } else if (positional.length > 2) {
    throw new Error(`unexpected arguments: ${positional.join(" ")}`);
  }

  return { check, dryRun, bootstrap, localClone, targets, requestedSha };
}

function main() {
  const upstreamPath = join(REPO_ROOT, "tools/upstream.json");
  const upstream = JSON.parse(readFileSync(upstreamPath, "utf8"));
  const componentNames = Object.keys(upstream.components);

  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2), componentNames);
  } catch (err) {
    console.error(err.message);
    console.error(
      `usage: bun tools/sync.mjs [--check] [--dry-run] [--bootstrap] [--clone <dir>] [<${componentNames.join("|")}>] [<sha>]`,
    );
    process.exit(2);
  }

  const { check, dryRun, bootstrap, localClone, targets, requestedSha } = opts;
  const { substitutions, denylist } = parseSubstitutions(
    JSON.parse(readFileSync(join(REPO_ROOT, "tools/substitutions.json"), "utf8")),
  );
  const allForks = parseForks(
    JSON.parse(readFileSync(join(REPO_ROOT, "tools/forks.json"), "utf8")),
    upstream.components,
  );
  const models = loadModels(REPO_ROOT);

  const scratch = mkdtempSync(join(tmpdir(), "nova-pstack-sync-"));
  try {
    const cloneDir = join(scratch, "clone");
    console.log(`cloning ${localClone ?? upstream.remote} ...`);
    git(["clone", ...(localClone ? ["--shared"] : ["--filter=blob:none"]), localClone ?? upstream.remote, cloneDir]);

    const headSha = git(["-C", cloneDir, "rev-parse", "HEAD"]).trim();
    const checkedOut = new Map();
    const checkoutAt = (sha, tag) => {
      const key = `${sha}:${tag}`;
      if (checkedOut.has(key)) return checkedOut.get(key);
      const dest = join(scratch, `wt-${tag}-${sha.slice(0, 8)}`);
      git(["-C", cloneDir, "worktree", "add", "--detach", dest, sha]);
      checkedOut.set(key, dest);
      return dest;
    };

    const resolveTargetSha = (name) => {
      if (requestedSha) return requestedSha;
      if (check || bootstrap) return upstream.components[name].sha;
      return headSha;
    };

    // Dead-rule check spans all components at their effective SHAs.
    const allTrees = componentNames.map((name) => {
      const spec = upstream.components[name];
      const sha = targets.includes(name) ? resolveTargetSha(name) : spec.sha;
      const root = checkoutAt(sha, `tree-${name}`);
      return { dir: join(root, spec.upstreamPath), exclude: spec.exclude ?? [] };
    });

    const unused = unusedRules(substitutions, allTrees);
    if (unused.length) {
      console.error("\nFAIL: substitutions that match nothing upstream; update or delete each:");
      for (const key of unused) console.error(`  ${JSON.stringify(key).slice(0, 160)}`);
      process.exitCode = 1;
    }

    let anyFailed = unused.length > 0;
    let pinsUpdated = false;

    for (const component of targets) {
      const spec = upstream.components[component];
      const targetSha = resolveTargetSha(component);
      const newRoot = checkoutAt(targetSha, `new-${component}`);
      const newDir = join(newRoot, spec.upstreamPath);
      const forks = allForks[component] ?? new Map();
      const derive = (rel, text) => deriveNova(join(spec.localPath, rel), text, models);

      console.log(`\n=== ${component} (${spec.sha.slice(0, 10)} -> ${targetSha.slice(0, 10)}) ===`);

      if (bootstrap) {
        const report = bootstrapComponent({
          newDir,
          localDir: join(REPO_ROOT, spec.localPath),
          rules: substitutions,
          denylist,
          exclude: spec.exclude ?? [],
          derive,
          forks,
          dryRun: dryRun || anyFailed,
        });
        console.log(
          `${dryRun ? "dry run; " : ""}bootstrap: ${report.written.length} derived, ${report.kept.length} forks kept`,
        );
        for (const rel of report.kept) console.log(`  fork kept: ${spec.localPath}/${rel}`);
        for (const rel of report.symlinks) console.error(`FAIL: symlink at ${spec.localPath}/${rel}`);
        if (report.hits.length) {
          console.error("FAIL: denylist hits in derived files:");
          for (const h of report.hits) console.error(`  ${spec.localPath}/${h}`);
        }
        if (report.hits.length || report.symlinks.length) {
          anyFailed = true;
          process.exitCode = 1;
          continue;
        }
        if (!dryRun && !anyFailed && spec.sha !== targetSha) {
          upstream.components[component].sha = targetSha;
          pinsUpdated = true;
        }
        continue;
      }

      const oldRoot = checkoutAt(spec.sha, `old-${component}`);
      const oldDir = join(oldRoot, spec.upstreamPath);
      const atPin = git(["-C", oldDir, "rev-parse", "HEAD"]) === git(["-C", newDir, "rev-parse", "HEAD"]);

      const report = syncComponent({
        oldDir,
        newDir,
        localDir: join(REPO_ROOT, spec.localPath),
        rules: substitutions,
        denylist,
        exclude: spec.exclude ?? [],
        carriedElsewhere: pathsOtherComponentsCarry(cloneDir, upstream.components, component),
        derive,
        forks,
        atPin,
        dryRun: dryRun || anyFailed,
      });

      console.log(
        `${dryRun ? "dry run; " : ""}unchanged: ${report.unchanged}, written: ${report.written.length}, forked: ${report.forked.length}, excluded: ${report.excluded}`,
      );
      for (const { kind, rel } of report.written) console.log(`  ${kind}: ${spec.localPath}/${rel}`);
      for (const rel of report.deleted) console.log(`  deleted: ${spec.localPath}/${rel}`);
      if (report.forked.length) {
        for (const { rel, changed, modeOnly } of report.forked) {
          const kind = forks.get(rel)?.kind ?? "undeclared";
          console.log(`  fork (${kind}, ${modeOnly ? "mode" : `${changed} lines`}): ${spec.localPath}/${rel}`);
        }
      }
      if (report.conflicts.length) {
        console.log(`  conflicts: ${report.conflicts.length}`);
        for (const c of report.conflicts) console.log(`    ${spec.localPath}/${c.rel} (${c.reason})`);
      }

      if (report.binaryConflicts.length) {
        console.error("FAIL: binary conflicts:");
        for (const rel of report.binaryConflicts) console.error(`  ${spec.localPath}/${rel}`);
      }
      if (report.collisions.length) {
        console.error("FAIL: path collisions:");
        for (const { rel, reason } of report.collisions) console.error(`  ${spec.localPath}/${rel} (${reason})`);
      }
      if (report.hits.length) {
        console.error("FAIL: denylist hits:");
        for (const h of report.hits) console.error(`  ${spec.localPath}/${h}`);
      }
      if (atPin && report.stale.length) {
        console.error(`FAIL: stale forks.json entries under ${component}:`);
        for (const { rel, reason } of report.stale) console.error(`  ${spec.localPath}/${rel} ${reason}`);
      }
      if (atPin && report.written.length) {
        console.error(`FAIL: drift at pinned SHA under ${component}:`);
        for (const { rel } of report.written) console.error(`  ${spec.localPath}/${rel}`);
      }
      if (report.undeclared.length) {
        console.error(`FAIL: undeclared forks under ${component}:`);
        for (const rel of report.undeclared) console.error(`  ${spec.localPath}/${rel}`);
      }

      const compFailed =
        report.binaryConflicts.length ||
        report.collisions.length ||
        report.hits.length ||
        report.undeclared.length ||
        (atPin && (report.stale.length || report.written.length));

      if (compFailed) {
        anyFailed = true;
        process.exitCode = 1;
      } else if (!dryRun && !anyFailed && spec.sha !== targetSha) {
        upstream.components[component].sha = targetSha;
        pinsUpdated = true;
      }
    }

    if (pinsUpdated && !dryRun && !anyFailed) {
      writeFileSync(upstreamPath, JSON.stringify(upstream, null, 2) + "\n");
      console.log("\nupdated tools/upstream.json pins");
    } else if (check && !anyFailed) {
      console.log("\nok: all components match pinned upstream SHAs with zero drift, dead rules, or denylist hits");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
