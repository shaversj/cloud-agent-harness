import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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

it("rejects oversized instructions and a skill manifest resolving outside the checkout", async () => {
  const { models, model } = script();
  const env = await localWorkspace(checkout);
  await file(join(checkout, "AGENTS.md"), "x".repeat(32769));
  await expect(openCodingSession({ storage: new MemoryStorage(), env, models, model })).rejects.toThrow(/32 KiB/);
  await file(join(checkout, "AGENTS.md"), "root rule");
  await file(join(host, "outside-skill.md"), skill("EXTERNAL METADATA", "outside"));
  await mkdir(join(checkout, ".agents/skills/verify"), { recursive: true });
  await symlink(join(host, "outside-skill.md"), join(checkout, ".agents/skills/verify/SKILL.md"));
  await expect(openCodingSession({ storage: new MemoryStorage(), env, models, model })).rejects.toThrow(/outside the task checkout/);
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
