import { posix as path } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { ExecutionEnv, FileInfo } from "@earendil-works/pi-durable/env";

import type { CheckoutResources } from "./resource-snapshot.ts";

const maxSnapshotBytes = 4 * 1024 * 1024;
const maxContextBytes = 256 * 1024;
const maxFileBytes = 32 * 1024;
const maxEntries = 100_000;
const skillDirs = [".pi/skills", ".agents/skills"];
const excludedEntries = new Set([".git", "node_modules"]);

function checkInside(root: string, candidate: string) {
  if (candidate !== root && !candidate.startsWith(root + "/")) throw new Error("Path outside the task checkout");
}

async function checkedPath(env: ExecutionEnv, root: string, name: string, context: Context, allowMissing = false) {
  const absolute = getOrThrow(await env.absolutePath(name, context));
  checkInside(root, absolute);
  let existing = absolute;
  for (;;) {
    const canonical = await env.canonicalPath(existing, context);
    if (canonical.ok) {
      checkInside(root, canonical.value);
      return path.join(canonical.value, path.relative(existing, absolute));
    }
    if (!allowMissing || canonical.error.code !== "not_found" || existing === root) throw canonical.error;
    const info = await env.fileInfo(existing, context);
    if (info.ok || info.error.code !== "not_found") throw new Error("Cannot resolve checkout path");
    existing = path.dirname(existing);
  }
}

// Check at the file operation, after the upstream tool has selected among spelling variants.
export function checkedToolEnvironment(env: ExecutionEnv, root: string): ExecutionEnv {
  return new Proxy(env, {
    get(target, key) {
      if (key === "openBinaryReader") return async (name: string, options: { noFollow?: boolean } | undefined, ctx: Context) =>
        target.openBinaryReader(await checkedPath(target, root, name, ctx), { ...options, noFollow: true }, ctx);
      if (key === "readTextFile") return async (name: string, ctx: Context) =>
        target.readTextFile(await checkedPath(target, root, name, ctx), ctx);
      if (key === "writeFile") return async (name: string, bytes: string | Uint8Array, ctx: Context) =>
        target.writeFile(await checkedPath(target, root, name, ctx, true), bytes, ctx);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function captureResources(env: ExecutionEnv, root: string, context: Context): Promise<CheckoutResources> {
  const skills: CheckoutResources["skills"] = [];
  const seenSkills = new Set<string>();
  const files = new Map<string, Buffer>();
  let snapshotBytes = 0;
  const instructions: string[] = [];
  const diagnostics: string[] = [];
  let entries = 0;
  let manifests = 0;
  let bytesRead = 0;
  async function resourcePath(name: string) {
    const canonical = await checkedPath(env, root, name, context);
    const segments = path.relative(root, canonical).split("/");
    return segments.some((segment) => excludedEntries.has(segment)) ? undefined : canonical;
  }
  async function list(canonical: string) {
    const reader = getOrThrow(await env.openDirReader(canonical, context));
    const result: FileInfo[] = [];
    try {
      for (;;) {
        const page = getOrThrow(await reader.next(256, context));
        entries += page.entries.length;
        if (entries > maxEntries) throw new Error("Checkout context discovery exceeded its directory entry limit");
        result.push(...page.entries);
        if (page.done) break;
      }
    } finally { await reader.close(context); }
    return result.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }
  async function captureFile(name: string, canonical: string, instruction = false) {
    const relative = path.relative(root, name);
    const saved = files.get(relative);
    if (saved) return saved;
    const reader = getOrThrow(await env.openBinaryReader(canonical, { noFollow: true }, context));
    try {
      const before = getOrThrow(await reader.info(context));
      if (instruction) {
        if (before.size > maxFileBytes) throw new Error("Instruction file exceeds 32 KiB");
        countPromptBytes(before.size);
      }
      snapshotBytes += before.size + Buffer.byteLength(relative);
      if (snapshotBytes > maxSnapshotBytes) throw new Error("Checkout resource snapshot exceeds 4 MiB");
      const bytes = Buffer.from(getOrThrow(await reader.read(0, before.size, context)));
      const after = getOrThrow(await reader.info(context));
      if (bytes.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        throw new Error(`Resource changed during capture: ${relative}`);
      }
      if (instruction) new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      files.set(relative, bytes);
      return bytes;
    } finally { await reader.close(context); }
  }
  function countPromptBytes(length: number) {
    bytesRead += length;
    if (bytesRead > maxContextBytes) throw new Error("Checkout instructions and skill metadata exceed 256 KiB");
  }
  async function readHeader(canonical: string) {
    const reader = getOrThrow(await env.openBinaryReader(canonical, { noFollow: true }, context));
    try {
      const { size } = getOrThrow(await reader.info(context));
      const decoder = new TextDecoder();
      let header = "";
      const limit = Math.min(size, maxFileBytes);
      for (let offset = 0; offset < limit; offset += 512) {
        const length = Math.min(512, limit - offset);
        countPromptBytes(length);
        header += decoder.decode(getOrThrow(await reader.read(offset, length, context)), { stream: true });
        if (!header.startsWith("---")) break;
        const end = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(header);
        if (end && (end[0].endsWith("\n") || offset + 512 >= size)) {
          return header.slice(0, end.index + end[0].length);
        }
      }
      return "";
    } finally { await reader.close(context); }
  }

  // A shell command can edit any subtree, so supply scoped rules before even its first call.
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    const canonical = await resourcePath(dir);
    if (!canonical) continue;
    const children = await list(canonical);
    if (children.some((item) => item.name === "AGENTS.md")) {
      const name = path.join(dir, "AGENTS.md");
      const target = await resourcePath(name);
      if (target) {
        await captureFile(name, target, true);
        instructions.push(path.relative(root, name));
      }
    }
    for (const child of children.reverse()) {
      if (child.kind === "directory" && !excludedEntries.has(child.name)) {
        pending.push(path.join(dir, child.name));
      }
    }
  }

  for (const relativeDir of skillDirs) {
    const dir = path.join(root, relativeDir);
    const info = await env.fileInfo(dir, context);
    if (!info.ok && info.error.code === "not_found") continue;
    getOrThrow(info);
    const pendingSkills = [dir];
    while (pendingSkills.length) {
      const current = pendingSkills.pop()!;
      const canonical = await resourcePath(current);
      if (!canonical) continue;
      const children = await list(canonical);
      const manifest = children.find((item) => item.name === "SKILL.md");
      const manifestTarget = manifest && await resourcePath(path.join(current, manifest.name));
      const candidates = manifest && manifestTarget ? [manifest] : children.filter((item) => current === dir && item.kind === "file" && !item.name.startsWith(".") && item.name.endsWith(".md"));
      for (const entry of candidates) {
        const filePath = path.join(current, entry.name);
        const target = manifestTarget ?? await resourcePath(filePath);
        if (!target) continue;
        if (++manifests > 512) throw new Error("Checkout has more than 512 skill manifests");
        const content = await readHeader(target);
        try {
          const { frontmatter } = parseFrontmatter(content);
          const { name, description } = frontmatter;
          const hidden = frontmatter["disable-model-invocation"];
          if (typeof name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 ||
              typeof description !== "string" || !description.trim() || description.length > 1024 ||
              (hidden !== undefined && typeof hidden !== "boolean")) throw new Error();
          if (seenSkills.has(name)) continue;
          seenSkills.add(name);
          if (hidden) continue;
          skills.push({ name, description, path: path.relative(root, filePath) });
        } catch {
          diagnostics.push(`Invalid skill metadata in ${path.relative(root, filePath)}`);
          continue;
        }
        const manifest = new TextDecoder().decode(await captureFile(filePath, target));
        if (!manifest.startsWith(content) || (!content.endsWith("\n") && content.length !== manifest.length)) {
          throw new Error(`Skill metadata changed during capture: ${path.relative(root, filePath)}`);
        }
      }
      if (!manifestTarget) {
        for (const child of children.reverse()) {
          if (child.kind === "directory" && !child.name.startsWith(".") && !excludedEntries.has(child.name)) {
            pendingSkills.push(path.join(current, child.name));
          }
        }
      }
    }
  }
  // A companion can be referenced indirectly by another companion. Capture the selected directory as a unit.
  const skillRoots = new Set(skills.map((skill) => path.dirname(skill.path)));
  const visited = new Set<string>();
  async function captureDirectory(dir: string, canonical: string, ancestors: Set<string>) {
    if (visited.has(dir)) return;
    if (ancestors.has(canonical)) throw new Error(`Cyclic directory link in skill: ${path.relative(root, dir)}`);
    visited.add(dir);
    ancestors.add(canonical);
    for (const entry of await list(canonical)) {
      if (excludedEntries.has(entry.name)) continue;
      const name = path.join(dir, entry.name);
      const target = await resourcePath(name);
      if (!target) continue;
      const kind = entry.kind === "symlink" ? getOrThrow(await env.fileInfo(target, context)).kind : entry.kind;
      if (kind === "directory") await captureDirectory(name, target, ancestors);
      else await captureFile(name, target);
    }
    ancestors.delete(canonical);
  }
  for (const relative of skillRoots) {
    const dir = path.join(root, relative);
    const canonical = await resourcePath(dir);
    if (canonical) await captureDirectory(dir, canonical, new Set());
  }
  return { instructions, skills, diagnostics, files: Array.from(files, ([path, bytes]) => ({ path, base64: bytes.toString("base64") })) };
}
