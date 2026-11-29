import { posix as path } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import { defineDoc } from "@earendil-works/pi-durable";
import { err, FileError, LineScanner, ok } from "@earendil-works/pi-durable/env";
import type { BinaryReader, ExecutionEnv } from "@earendil-works/pi-durable/env";

export type CheckoutResources = {
  instructions: string[];
  skills: { name: string; description: string; path: string }[];
  files: { path: string; base64: string }[];
  diagnostics: string[];
};

export const CheckoutResourcesDoc = defineDoc<CheckoutResources>({
  kind: "harness.checkout-resources", version: 1, scope: "conversation", history: "latest", fork: "current",
  initial: () => ({ instructions: [], skills: [], files: [], diagnostics: [] }),
  checkpointWhen: () => false,
});

function resourceReader(name: string, bytes: Buffer): BinaryReader {
  return {
    async info() { return ok({ path: name, name: path.basename(name), kind: "file", size: bytes.length, mtimeMs: 0 }); },
    async read(offset, length) { return ok(bytes.subarray(offset, offset + length)); },
    async scanLines({ startLine, endLine }) {
      const scanner = new LineScanner(startLine, endLine);
      scanner.push(bytes);
      return ok(scanner.finish());
    },
    async close() {},
  };
}

export function checkoutResourceView(resources: CheckoutResources, root: string, env: ExecutionEnv) {
  const files = new Map(resources.files.map((file) => [path.join(root, file.path), Buffer.from(file.base64, "base64")]));
  const skills = resources.skills.map(({ name, description, path: relative }) => {
    const filePath = path.join(root, relative);
    return { name, description, filePath, baseDir: path.dirname(filePath), disableModelInvocation: false,
      sourceInfo: { path: filePath, source: "checkout", scope: "project", origin: "top-level" } as const };
  });
  const skillDirs = new Set(skills.map((skill) => skill.baseDir));
  function isInSavedSkill(name: string) {
    // A file added to a skill later must not leak into its original resource set.
    for (let dir = path.dirname(name); dir !== root && dir !== "/"; dir = path.dirname(dir)) {
      if (skillDirs.has(dir)) return true;
    }
    return false;
  }
  // Pi's read tool resolves its spelling variants before opening a binary reader.
  const readEnv = new Proxy(env, {
    get(target, key) {
      if (key === "exists") return async (name: string, ctx: Context) => {
        const absolute = path.resolve(root, name);
        if (files.has(absolute)) return ok(true);
        if (isInSavedSkill(absolute)) return ok(false);
        return target.exists(name, ctx);
      };
      if (key === "openBinaryReader") return async (name: string, options: { noFollow?: boolean } | undefined, ctx: Context) => {
        const absolute = path.resolve(root, name);
        const bytes = files.get(absolute);
        if (bytes) return ok(resourceReader(absolute, bytes));
        if (isInSavedSkill(absolute)) return err(new FileError("not_found", `No such file in the task's saved skill: ${name}`, name));
        return target.openBinaryReader(name, options, ctx);
      };
      return Reflect.get(target, key, target);
    },
  });
  const instructions = resources.instructions.map((file) => {
    const content = files.get(path.join(root, file));
    if (!content) throw new Error(`Missing saved instruction file: ${file}`);
    return `Rules for ${path.dirname(file)} and its descendants (from ${file})\n${new TextDecoder().decode(content)}`;
  }).join("\n\n");
  return { root, instructions, skills: formatSkillsForPrompt(skills), diagnostics: resources.diagnostics, readEnv };
}
