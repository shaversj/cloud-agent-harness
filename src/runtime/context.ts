import { posix as path } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import { formatSkillsForPrompt, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { ExecutionEnv, FileInfo } from "@earendil-works/pi-durable/env";

const maxContextBytes = 256 * 1024;
const maxFileBytes = 32 * 1024;
const maxEntries = 100_000;
const skillDirs = [".pi/skills", ".agents/skills"];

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

export async function discoverContext(env: ExecutionEnv, context: Context) {
  const root = getOrThrow(await env.canonicalPath(env.cwd, context));
  const skills = new Map<string, Skill>();
  const instructions: string[] = [];
  const diagnostics: string[] = [];
  let entries = 0;
  let manifests = 0;
  let bytesRead = 0;
  async function list(dir: string) {
    const reader = getOrThrow(await env.openDirReader(await checkedPath(env, root, dir, context), context));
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
  async function read(name: string, metadataOnly = false) {
    const canonical = await checkedPath(env, root, name, context);
    const reader = getOrThrow(await env.openBinaryReader(canonical, { noFollow: true }, context));
    try {
      const { size } = getOrThrow(await reader.info(context));
      if (!metadataOnly && size > maxFileBytes) throw new Error("Instruction file exceeds 32 KiB");
      async function chunk(offset: number, length: number) {
        bytesRead += length;
        if (bytesRead > maxContextBytes) throw new Error("Checkout instructions and skill metadata exceed 256 KiB");
        return getOrThrow(await reader.read(offset, length, context));
      }
      if (!metadataOnly) return new TextDecoder("utf-8", { fatal: true }).decode(await chunk(0, size));

      // Fetch just the manifest header. The read tool fetches the selected body in the task environment.
      const decoder = new TextDecoder();
      let header = "";
      const limit = Math.min(size, maxFileBytes);
      for (let offset = 0; offset < limit; offset += 512) {
        header += decoder.decode(await chunk(offset, Math.min(512, limit - offset)), { stream: true });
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
    const children = await list(dir);
    if (children.some((item) => item.name === "AGENTS.md")) {
      const name = path.join(dir, "AGENTS.md");
      instructions.push(`Rules for ${path.relative(root, dir) || "."} and its descendants (from ${path.relative(root, name)})\n${await read(name)}`);
    }
    for (const child of children.reverse()) {
      if (child.kind === "directory" && child.name !== ".git" && child.name !== "node_modules") {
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
      const children = await list(current);
      const manifest = children.find((item) => item.name === "SKILL.md");
      const candidates = manifest ? [manifest] : children.filter((item) => current === dir && item.kind === "file" && !item.name.startsWith(".") && item.name.endsWith(".md"));
      for (const entry of candidates) {
        const filePath = path.join(current, entry.name);
        if (++manifests > 512) throw new Error("Checkout has more than 512 skill manifests");
        const content = await read(filePath, true);
        try {
          const { frontmatter } = parseFrontmatter(content);
          const { name, description } = frontmatter;
          const hidden = frontmatter["disable-model-invocation"];
          if (typeof name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 ||
              typeof description !== "string" || !description.trim() || description.length > 1024 ||
              (hidden !== undefined && typeof hidden !== "boolean")) throw new Error();
          if (skills.has(name)) continue;
          skills.set(name, {
            name, description, filePath, baseDir: current, disableModelInvocation: hidden === true,
            sourceInfo: { path: filePath, source: "checkout", scope: "project", origin: "top-level" },
          });
        } catch {
          diagnostics.push(`Invalid skill metadata in ${path.relative(root, filePath)}`);
        }
      }
      if (!manifest) {
        for (const child of children.reverse()) {
          if (child.kind === "directory" && !child.name.startsWith(".") && child.name !== "node_modules") {
            pendingSkills.push(path.join(current, child.name));
          }
        }
      }
    }
  }
  return { root, instructions: instructions.join("\n\n"), skills: formatSkillsForPrompt([...skills.values()]), diagnostics };
}
