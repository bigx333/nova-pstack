#!/usr/bin/env node
// Package `pack/` into a deterministic POSIX ustar `.tar.gz` bundle,
// `dist/manifest.json` (matching Glitched Nova's protocol.PstackManifest),
// and `dist/checksums.txt`.
//
// Usage:
//   bun tools/build-release.mjs [--repo owner/repo] [--min-nova 0.0.1]

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACK_DIR = join(REPO_ROOT, "pack");
const DIST_DIR = join(REPO_ROOT, "dist");

const MAX_ARCHIVE_FILES = 2000;
const MAX_ARCHIVE_ENTRIES = 4000;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const SKIPPED = new Set([".git", "node_modules", ".DS_Store"]);

function argValue(args, flag, fallback) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

function splitUstarPath(relPath) {
  const buf = Buffer.from(relPath, "utf8");
  if (buf.length <= 100) return { prefix: "", name: relPath };
  const idx = relPath.lastIndexOf("/", 155);
  if (idx === -1) throw new Error(`tar entry path too long for ustar: ${relPath}`);
  const prefix = relPath.slice(0, idx);
  const name = relPath.slice(idx + 1);
  if (Buffer.byteLength(prefix, "utf8") > 155 || Buffer.byteLength(name, "utf8") > 100) {
    throw new Error(`tar entry path exceeds ustar limits: ${relPath}`);
  }
  return { prefix, name };
}

function createUstarHeader(relPath, size, mode) {
  if (relPath.startsWith("/") || relPath.includes("..") || relPath.includes("\\")) {
    throw new Error(`unsafe tar entry path: ${relPath}`);
  }
  const { prefix, name } = splitUstarPath(relPath);
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii"); // uid
  header.write("0000000\0", 116, 8, "ascii"); // gid
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii"); // deterministic mtime = 0
  header.fill(0x20, 148, 156); // checksum placeholder
  header.write("0", 156, 1, "ascii"); // regular file (TypeReg)
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

function buildDeterministicTarGz(entries) {
  const chunks = [];
  for (const { path: relPath, data, mode } of entries) {
    chunks.push(createUstarHeader(relPath, data.length, mode));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // two 512-byte EOF blocks
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function collectFilesStrict(srcDir, archivePrefix, entries, budget) {
  const list = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of list) {
    if (SKIPPED.has(item.name)) continue;
    const full = join(srcDir, item.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) throw new Error(`refusing to package symlink: ${full}`);
    if (!st.isDirectory() && !st.isFile()) throw new Error(`refusing to package special file: ${full}`);

    budget.entries += 1;
    if (budget.entries > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`bundle exceeds ${MAX_ARCHIVE_ENTRIES} entries`);
    }

    const rel = archivePrefix ? `${archivePrefix}/${item.name}` : item.name;
    if (st.isDirectory()) {
      collectFilesStrict(full, rel, entries, budget);
      continue;
    }

    const data = readFileSync(full);
    budget.files += 1;
    budget.bytes += data.length;
    if (budget.files > MAX_ARCHIVE_FILES) {
      throw new Error(`bundle exceeds ${MAX_ARCHIVE_FILES} files`);
    }
    if (budget.bytes > MAX_ARCHIVE_BYTES) {
      throw new Error(`bundle exceeds ${MAX_ARCHIVE_BYTES} uncompressed bytes`);
    }
    const mode = st.mode & 0o100 ? 0o755 : 0o644;
    entries.push({ path: rel.replace(/\\/g, "/"), data, mode });
  }
}

function countValidSkills(skillsDir) {
  let count = 0;
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const st = lstatSync(join(skillsDir, entry.name, "SKILL.md"), { throwIfNoEntry: false });
    if (st?.isFile()) count += 1;
  }
  return count;
}

function main() {
  const args = process.argv.slice(2);
  const version = readFileSync(join(REPO_ROOT, "VERSION"), "utf8").trim();
  const repoSlug = argValue(args, "--repo", process.env.NOVA_PSTACK_REPO || "bigx333/nova-pstack");
  const minNovaVersion = argValue(args, "--min-nova", "0.0.1");
  const upstream = JSON.parse(readFileSync(join(REPO_ROOT, "tools/upstream.json"), "utf8"));
  const upstreamSha = upstream.components.pstack.sha;
  const publishedAt = process.env.RELEASE_PUBLISHED_AT || new Date().toISOString();

  const tarballName = `nova-pstack-v${version}.tar.gz`;
  const tarballUrl = `https://github.com/${repoSlug}/releases/download/v${version}/${tarballName}`;

  const entries = [];
  const budget = { files: 0, entries: 0, bytes: 0 };

  for (const file of ["session-start.md", "models.json"]) {
    const full = join(PACK_DIR, file);
    const st = lstatSync(full);
    if (!st.isFile()) throw new Error(`missing required pack/${file}`);
    const data = readFileSync(full);
    budget.files += 1;
    budget.entries += 1;
    budget.bytes += data.length;
    entries.push({ path: file, data, mode: 0o644 });
  }

  collectFilesStrict(join(PACK_DIR, "agents"), "agents", entries, budget);
  collectFilesStrict(join(PACK_DIR, "skills"), "skills", entries, budget);

  const skillCount = countValidSkills(join(PACK_DIR, "skills"));
  if (skillCount === 0) throw new Error("pack/skills/ contains zero valid skills");

  const embeddedManifest = {
    version,
    upstreamSha,
    minNovaVersion,
    publishedAt,
    tarballUrl,
    skillCount,
  };
  const embeddedBytes = Buffer.from(JSON.stringify(embeddedManifest, null, 2) + "\n", "utf8");
  budget.files += 1;
  budget.entries += 1;
  budget.bytes += embeddedBytes.length;
  entries.push({ path: "manifest.json", data: embeddedBytes, mode: 0o644 });

  entries.sort((a, b) => a.path.localeCompare(b.path));

  mkdirSync(DIST_DIR, { recursive: true });
  const tarballPath = join(DIST_DIR, tarballName);
  const gzBytes = buildDeterministicTarGz(entries);
  writeFileSync(tarballPath, gzBytes);

  const sha256 = createHash("sha256").update(gzBytes).digest("hex");

  const releaseManifest = {
    version,
    upstreamSha,
    minNovaVersion,
    publishedAt,
    tarballUrl,
    sha256,
    skillCount,
  };

  writeFileSync(join(DIST_DIR, "manifest.json"), JSON.stringify(releaseManifest, null, 2) + "\n");
  writeFileSync(join(DIST_DIR, "checksums.txt"), `${sha256}  ${tarballName}\n`);

  const gzSize = statSync(tarballPath).size;
  console.log(`built: dist/${tarballName} (${gzSize} bytes compressed, ${budget.bytes} bytes uncompressed)`);
  console.log(`files: ${budget.files} files, ${skillCount} skills`);
  console.log(`sha256: ${sha256}`);
  console.log(`manifest: ${relative(REPO_ROOT, join(DIST_DIR, "manifest.json"))}`);
  console.log(`checksums: ${relative(REPO_ROOT, join(DIST_DIR, "checksums.txt"))}`);
}

main();
