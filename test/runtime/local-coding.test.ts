import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { contentText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CheckoutResourcesDoc } from "../../src/runtime/resource-snapshot.ts";
import { configuredModels, DEFAULT_MODEL, listModels, modelUsage, openCodingSession } from "../../src/runtime/session.ts";
import type { MutationCall, MutationOutcome } from "../../src/runtime/session.ts";
import { localWorkspace } from "../../src/workspaces/local.ts";

let host: string;
let checkout: string;
const close: (() => Promise<void>)[] = [];
async function file(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}
function skill(description: string, content: string) {
  return `---\nname: verify\ndescription: ${description}\n---\n${content}`;
}
beforeEach(async () => {
  host = await realpath(await mkdtemp(join(tmpdir(), "pi-runtime-")));
  checkout = join(host, "checkout");
  await mkdir(checkout);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  while (close.length) await close.pop()!();
  await rm(host, { recursive: true, force: true });
});
function script() {
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "coding" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, model: { provider: "fixture", modelId: "coding" } };
}
const tool = (name: string, args: Record<string, string | number | {oldText:string;newText:string}[]>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

it("uses checkout rules and skills for a real edit, tests and Git diff, and retains them across compaction and reopen", async () => {
  vi.stubEnv("HOME", host);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(host, ".pi/agent"));
  await file(join(host, "AGENTS.md"), "HOST INSTRUCTIONS");
  await file(join(host, ".pi/agent/skills/verify/SKILL.md"), skill("HOST CATALOG", "HOST BODY"));
  await file(join(checkout, "AGENTS.md"), "CHECKOUT RULE");
  await file(join(checkout, "src/AGENTS.md"), "NESTED RULE");
  await file(join(checkout, "src/value"), "old\n");
  await file(join(checkout, ".pi/skills/verify/SKILL.md"), skill("CHECKOUT CATALOG", "CHECKOUT BODY. Read guide.txt alongside this file."));
  await file(join(checkout, ".pi/skills/verify/guide.txt"), "CHECKOUT RESOURCE");
  await file(join(checkout, ".agents/skills/verify/SKILL.md"), skill("LOWER PRIORITY", "OTHER BODY"));
  await file(join(checkout, ".agents/skills/hidden/SKILL.md"), "---\nname: hidden\ndescription: HIDDEN CATALOG\ndisable-model-invocation: true\n---\nHIDDEN BODY");
  await file(join(checkout, ".agents/skills/broken/SKILL.md"), "---\nname: [\n---\nblurb");
  execFileSync("git", ["init", "-q", checkout]);
  execFileSync("git", ["-C", checkout, "add", "src/value"]);
  const { models, model, faux } = script();
  const firstPrompts: string[] = [];
  faux.setResponses([
    (messages) => {
      firstPrompts.push(JSON.stringify(messages));
      return tool("read", { path: ".pi/skills/verify/SKILL.md" });
    },
    tool("read", { path: ".pi/skills/verify/guide.txt" }),
    tool("read", { path: "src/value" }),
    tool("edit", { path: "src/value", edits: [{ oldText: "old", newText: "new" }] }),
    tool("bash", { command: "test \"$(cat src/value)\" = new && echo TEST_PASSED" }),
    tool("bash", { command: "git diff -- src/value" }),
    fauxAssistantMessage("The test passed and the diff shows new."),
    fauxAssistantMessage("Another settled input."),
    fauxAssistantMessage("Summary retaining the verified change."),
  ]);
  const storePath = join(host, "runtime-test.sqlite");
  const storage = await openNodeSqliteStorage(storePath);
  const env = await localWorkspace(checkout);
  const options = { storage, env, model, models, settings: { compaction: { enabled: false, keepRecentTokens: 1 } } };
  const { root, harness } = await openCodingSession(options);
  close.push(() => harness.close(ctx));
  const submit = await root.submit({ type: "input", content: "Update src/value and verify." }, ctx);
  expect((await submit.wait(ctx)).status).toBe("done");
  expect(firstPrompts.join()).toContain("CHECKOUT RULE");
  expect(firstPrompts.join()).toContain("NESTED RULE");
  expect(firstPrompts.join()).toContain("CHECKOUT CATALOG");
  expect(firstPrompts.join()).toContain("broken/SKILL.md");
  expect(firstPrompts.join()).not.toMatch(/HIDDEN (CATALOG|BODY)|LOWER PRIORITY|HOST (INSTRUCTIONS|CATALOG|BODY)|CHECKOUT BODY/);
  const entries = (await root.entries({}, 100, undefined, ctx)).items;
  const results = JSON.stringify(entries.filter((entry) => entry.kind === "pi.tool-result"));
  for (const marker of ["CHECKOUT BODY", "CHECKOUT RESOURCE", "TEST_PASSED", "+new", "-old"]) expect(results).toContain(marker);
  expect(await readFile(join(checkout, "src/value"), "utf8")).toBe("new\n");
  expect((await (await root.submit({ type: "input", content: "What changed?" }, ctx)).wait(ctx)).status).toBe("done");
  const compact = await harness.waitForTask(await root.compact("Remember verification.", ctx), ctx);
  expect(compact.state.outcome.status).toBe("completed");
  const history = (await root.entries({}, 100, undefined, ctx)).items;
  expect(history.some((entry) => entry.kind === "pi.compaction")).toBe(true);
  const usage = await harness.snapshot(UsageDoc, root.id, ctx);
  expect(usage?.models["fixture/coding"].totalTokens).toBeGreaterThan(0);
  expect(modelUsage(usage!, models)[0].costUsd).toBeNull();
  await close.pop()!();
  const reopened = await openCodingSession({ ...options, storage: await openNodeSqliteStorage(storePath), model: undefined });
  close.push(() => reopened.harness.close(ctx));
  expect(reopened.root.id).toBe(root.id);
  expect((await reopened.root.agent(ctx)).model).toMatchObject(model);
  expect((await reopened.root.entries({}, 100, undefined, ctx)).items).toEqual(history);
  expect(await reopened.harness.snapshot(UsageDoc, root.id, ctx)).toEqual(usage);
  expect(await listModels(models)).toMatchObject([{ ...model, isDefault: false }]);
});

async function writeResources(version: "v1" | "v2") {
  const skillDir = join(checkout, ".pi/skills/verify");
  const manifest = skill(`description-${version}`, `body-${version}. Read guide.txt alongside this file.`);
  await file(join(checkout, "AGENTS.md"), `instruction-${version}`);
  await file(join(skillDir, "SKILL.md"), manifest);
  await file(join(skillDir, "guide.txt"), `companion-${version}`);
  return manifest;
}

async function readTaskResources(
  { root }: Awaited<ReturnType<typeof openCodingSession>>, faux: ReturnType<typeof script>["faux"], ...otherPaths: string[]
) {
  let prompt = "";
  let advertisedSkill = "";
  let results: string[] = [];
  faux.setResponses([
    ({ messages }) => {
      prompt = getCurrentSystemPrompt(messages);
      advertisedSkill = prompt.match(/<location>([^<]+)<\/location>/)?.[1] ?? "";
      return advertisedSkill ? tool("read", { path: advertisedSkill }) : fauxAssistantMessage("No skill advertised.");
    },
    () => tool("read", { path: join(dirname(advertisedSkill), "guide.txt") }),
    ...otherPaths.map((path) => tool("read", { path })),
    ({ messages }) => {
      results = messages.flatMap((msg) =>
        msg.role === "toolResult" && msg.toolName === "read" && !msg.isError ? [contentText(msg.content)] : []);
      return fauxAssistantMessage("Finished reading.");
    },
  ]);
  const input = await root.submit({ type: "input", content: "Read the verify skill and its guide." }, ctx);
  expect((await input.wait(ctx)).status).toBe("done");
  expect(advertisedSkill).not.toBe("");
  return { prompt, advertisedSkill, results };
}

it("keeps the original resources and uncommitted code when a persisted session resumes", async () => {
  const originalManifest = await writeResources("v1");
  const codePath = join(checkout, "src/value.ts");
  await file(codePath, "export const value = 1;\n");
  execFileSync("git", ["init", "-q", checkout]);
  execFileSync("git", ["-C", checkout, "add", "src/value.ts"]);

  const { faux, models, model } = script();
  const storePath = join(host, "resources.sqlite");
  const open = async () => openCodingSession({
    storage: await openNodeSqliteStorage(storePath), env: await localWorkspace(checkout), models, model,
  });
  const first = await open();
  close.push(() => first.harness.close(ctx));
  let initialPrompt = "";
  faux.setResponses([
    ({ messages }) => {
      initialPrompt = getCurrentSystemPrompt(messages);
      return tool("edit", { path: "src/value.ts", edits: [{ oldText: "value = 1", newText: "value = 2" }] });
    },
    fauxAssistantMessage("Edited the source file."),
  ]);
  const edit = await first.root.submit({ type: "input", content: "Change the value to two." }, ctx);
  expect((await edit.wait(ctx)).status).toBe("done");
  expect(initialPrompt).toContain("instruction-v1");
  expect(initialPrompt).toContain("description-v1");
  expect(await readFile(codePath, "utf8")).toBe("export const value = 2;\n");

  const editedManifest = await writeResources("v2");
  await close.pop()!();
  const resumed = await open();
  close.push(() => resumed.harness.close(ctx));
  expect(resumed.root.id).toBe(first.root.id);
  const { prompt, results } = await readTaskResources(resumed, faux, "src/value.ts");
  expect(await readFile(join(checkout, "AGENTS.md"), "utf8")).toBe("instruction-v2");
  expect(await readFile(join(checkout, ".pi/skills/verify/SKILL.md"), "utf8")).toBe(editedManifest);
  expect(await readFile(join(checkout, ".pi/skills/verify/guide.txt"), "utf8")).toBe("companion-v2");
  expect(await readFile(codePath, "utf8")).toBe("export const value = 2;\n");
  expect(execFileSync("git", ["-C", checkout, "diff", "--name-only", "--", "src/value.ts"], { encoding: "utf8" }).trim())
    .toBe("src/value.ts");
  expect.soft(new Set(prompt.match(/(?:instruction|description)-v[12]/g)), "first resumed system prompt")
    .toEqual(new Set(["instruction-v1", "description-v1"]));
  expect(results).toEqual([originalManifest, "companion-v1", "export const value = 2;\n"]);
});

it.each(["original", "relocated"])("keeps each task's resources when reopening the %s checkout", async (location) => {
  const { faux, models, model } = script();
  const open = async (task: string) => {
    const session = await openCodingSession({
      storage: await openNodeSqliteStorage(join(host, task + ".sqlite")), env: await localWorkspace(checkout), models, model,
    });
    close.push(() => session.harness.close(ctx));
    return session;
  };
  const original = await writeResources("v1");
  await open("first");
  await close.pop()!();

  const updated = await writeResources("v2");
  const second = await readTaskResources(await open("second"), faux);
  expect(second.prompt).toContain("instruction-v2");
  expect(second.prompt).toContain("description-v2");
  expect(second.prompt).not.toMatch(/(?:instruction|description)-v1/);
  expect(second.results).toEqual([updated, "companion-v2"]);
  await close.pop()!();

  if (location === "relocated") {
    const moved = join(host, "moved");
    await rename(checkout, moved);
    checkout = moved;
    await rm(join(checkout, ".pi/skills"), { recursive: true });
  }
  const first = await readTaskResources(await open("first"), faux);
  expect(first.advertisedSkill).toBe(join(checkout, ".pi/skills/verify/SKILL.md"));
  expect(first.prompt).toContain("instruction-v1");
  expect(first.prompt).toContain("description-v1");
  expect(first.prompt).not.toMatch(/(?:instruction|description)-v2/);
  expect(first.results).toEqual([original, "companion-v1"]);
  if (location === "original") {
    expect(await readFile(join(checkout, ".pi/skills/verify/guide.txt"), "utf8")).toBe("companion-v2");
  }
});

it("adopts a baseline once when reopening a conversation created before resource pinning", async () => {
  const { faux, models, model } = script();
  const storePath = join(host, "legacy.sqlite");
  const legacy = await Harness.open(await openNodeSqliteStorage(storePath), { registry: createRegistry(), models }, ctx);
  await legacy.root(ctx, { agent: { model } });
  await legacy.close(ctx);

  const open = async () => openCodingSession({ storage: await openNodeSqliteStorage(storePath), env: await localWorkspace(checkout), models });
  const baseline = await writeResources("v1");
  const migrated = await open();
  await migrated.harness.close(ctx);
  await writeResources("v2");
  const resumed = await open();
  close.push(() => resumed.harness.close(ctx));
  const { prompt, results } = await readTaskResources(resumed, faux);
  expect(prompt).toContain("predates resource pinning");
  expect(prompt).toContain("description-v1");
  expect(results).toEqual([baseline, "companion-v1"]);
});

it("checkpoints a failed shell command before the next call and fences the session on checkpoint failure", async () => {
  const { faux, models, model } = script();
  const events: string[] = [];
  const outcomes: MutationOutcome[] = [];
  const seen = new Set<string>();
  const mutations = {
    async before(call: MutationCall) { events.push("before " + call.tool); seen.add(call.operationId); },
    async after(call: MutationCall, outcome: MutationOutcome) {
      expect(seen.has(call.operationId)).toBe(true);
      events.push("after " + call.tool);
      outcomes.push(outcome);
      if (call.tool === "write") throw new Error("checkpoint unavailable");
    },
  };
  faux.setResponses([
    tool("bash", { command: "echo partial > partial.txt; exit 13" }),
    tool("write", { path: "pending.txt", content: "pending" }),
    tool("write", { path: "later.txt", content: "forbidden" }),
    fauxAssistantMessage("finished"),
  ]);
  const session = await openCodingSession({ storage: new MemoryStorage(), env: await localWorkspace(checkout), model, models, mutations });
  close.push(() => session.harness.close(ctx));
  await (await session.root.submit({ type: "input", content: "Test boundary" }, ctx)).wait(ctx);
  expect(events).toEqual(["before bash","after bash","before write","after write"]);
  expect(outcomes[0]).toMatchObject({ failed: true, exitCode: 13 });
  expect(outcomes[1]).toMatchObject({ failed: false });
  expect(await readFile(join(checkout, "partial.txt"), "utf8")).toBe("partial\n");
  await expect(readFile(join(checkout, "later.txt"))).rejects.toThrow();
  expect(JSON.stringify((await session.root.entries({}, 100, undefined, ctx)).items)).toContain("checkpoint unavailable");
});

it("rejects escaped and dangling symlinks, strips host secrets from shell, and reports unavailable models", async () => {
  await file(join(host, "outside"), "EXTERNAL BODY");
  await symlink(join(host, "outside"), join(checkout, "escape"));
  await symlink(join(host, "would-be-created"), join(checkout, "dangling"));
  const { faux, models, model } = script();
  const opts = { storage: new MemoryStorage(), env: await localWorkspace(checkout), models, model };
  await expect(openCodingSession({ ...opts, storage: new MemoryStorage(), model: DEFAULT_MODEL })).rejects.toThrow(/minimax\/MiniMax-M3/);
  const session = await openCodingSession(opts);
  close.push(() => session.harness.close(ctx));
  faux.setResponses([
    tool("read", { path: "escape" }), tool("write", { path: "dangling", content: "escaped" }),
    tool("bash", { command: 'test -z "$RUNTIME_FIXTURE_SECRET" && echo CLEAN_ENV' }), fauxAssistantMessage("done"),
  ]);
  process.env.RUNTIME_FIXTURE_SECRET = "fixture-only";
  try {
    await (await session.root.submit({ type: "input", content: "Test paths" }, ctx)).wait(ctx);
  } finally { delete process.env.RUNTIME_FIXTURE_SECRET; }
  const entries = (await session.root.entries({}, 100, undefined, ctx)).items.filter((entry) => entry.kind === "pi.tool-result");
  expect(JSON.stringify(entries)).not.toContain("EXTERNAL BODY");
  expect(JSON.stringify(entries)).toContain("CLEAN_ENV");
  expect(entries.filter((entry) => entry.model?.some((message) => message.role === "toolResult" && message.isError))).toHaveLength(2);
  await expect(readFile(join(host,"would-be-created"))).rejects.toThrow();
});

it("uses the default provider and model on first creation from the configured catalog", async () => {
  const catalog = configuredModels();
  expect(catalog.getModel("minimax", "MiniMax-M3")).toBeDefined();
  const faux = fauxProvider({ provider: "minimax", models: [{ id: "MiniMax-M3" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  expect(await listModels(models)).toMatchObject([{ ...DEFAULT_MODEL, isDefault: true }]);
  const { harness, root } = await openCodingSession({
    storage: new MemoryStorage(),
    env: await localWorkspace(checkout),
    models,
  });
  close.push(() => harness.close(ctx));
  expect((await root.agent(ctx)).model).toEqual(DEFAULT_MODEL);
});

it("skips skill companions linked into excluded directories and saves other linked companions", async () => {
  await writeResources("v1");
  const skillDir = join(checkout, ".pi/skills/verify");
  const gitFile = join(checkout, ".git/fixture.txt");
  const dependencyDir = join(checkout, "vendor/node_modules/example");
  const sharedGuide = join(checkout, "node_modules-notes/guide.txt");
  await file(gitFile, "Git fixture");
  await file(join(dependencyDir, "fixture.txt"), "Dependency fixture");
  await file(sharedGuide, "Shared guide");
  await symlink(gitFile, join(skillDir, "linked-file.txt"));
  await symlink(dependencyDir, join(skillDir, "linked-directory"));
  await symlink(sharedGuide, join(skillDir, "shared-guide.txt"));

  const { models, model } = script();
  const { harness, root } = await openCodingSession({ storage: new MemoryStorage(), env: await localWorkspace(checkout), models, model });
  close.push(() => harness.close(ctx));
  const snapshot = await harness.snapshot(CheckoutResourcesDoc, root.id, ctx);
  expect(snapshot?.files.map((file) => file.path).sort()).toEqual([
    ".pi/skills/verify/SKILL.md", ".pi/skills/verify/guide.txt", ".pi/skills/verify/shared-guide.txt", "AGENTS.md",
  ]);
});

it("rejects oversized and escaping resources before committing the conversation", async () => {
  const { faux, models, model } = script();
  const env = await localWorkspace(checkout);
  const open = async () => openCodingSession({ storage: await openNodeSqliteStorage(join(host, "retry.sqlite")), env, models, model });
  await file(join(checkout, "AGENTS.md"), "x".repeat(32769));
  await expect(open()).rejects.toThrow(/32 KiB/);

  const skillDir = join(checkout, ".pi/skills/verify");
  await writeResources("v1");
  const outside = join(host, "outside-skill.md");
  await file(outside, skill("EXTERNAL METADATA", "outside"));
  for (const name of ["SKILL.md", "guide.txt"]) {
    const target = join(skillDir, name);
    await rm(target);
    await symlink(outside, target);
    await expect(open()).rejects.toThrow(/outside the task checkout/);
    await rm(target);
    await writeResources("v1");
  }
  await truncate(join(skillDir, "guide.txt"), 4 * 1024 * 1024);
  await expect(open()).rejects.toThrow(/4 MiB/);

  const manifest = await writeResources("v2");
  const session = await open();
  close.push(() => session.harness.close(ctx));
  const { prompt, results } = await readTaskResources(session, faux);
  expect(prompt).not.toContain("predates resource pinning");
  expect(results).toEqual([manifest, "companion-v2"]);
});

it.skipIf(!process.env.MINIMAX_API_KEY)("runs MiniMax M3 with a real coding-tool result and token usage", async () => {
  await file(join(checkout, "verify.txt"), "LIVE-CHECKOUT-MARKER");
  const { harness, root } = await openCodingSession({ storage: new MemoryStorage(), env: await localWorkspace(checkout) });
  close.push(() => harness.close(ctx));
  expect((await (await root.submit({ type: "input", content: "Call the read tool on verify.txt, then quote its contents." }, ctx)).wait(ctx)).status).toBe("done");
  const entries = (await root.entries({}, 100, undefined, ctx)).items;
  expect(entries.some((entry) => entry.model?.some((msg) => msg.role === "assistant" && msg.model === DEFAULT_MODEL.modelId && msg.provider === DEFAULT_MODEL.provider))).toBe(true);
  expect(entries.some((entry) => entry.model?.some((msg) => msg.role === "toolResult" && !msg.isError && JSON.stringify(msg.content).includes("LIVE-CHECKOUT-MARKER")))).toBe(true);
  expect((await harness.snapshot(UsageDoc, root.id, ctx))?.models["minimax/MiniMax-M3"].totalTokens).toBeGreaterThan(0);
}, 120000);
