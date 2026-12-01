import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, defineExtension, Harness, ROOT_CONVERSATION_ID, section, wrapTool } from "@earendil-works/pi-durable";
import type { Conversation, HarnessSettings, ModelRef, Report, Storage, ToolRegistration, UsageState } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { CodingTools } from "@earendil-works/pi-durable/tools";

import { captureResources, checkedToolEnvironment } from "./context.ts";
import { CheckoutResourcesDoc, checkoutResourceView } from "./resource-snapshot.ts";

export const DEFAULT_MODEL: ModelRef = { provider: "minimax", modelId: "MiniMax-M3" };

export function configuredModels(): Models {
  return builtinModels();
}

export async function listModels(models: Models) {
  return (await models.getAvailable()).map(({ provider, id: modelId, name }) => ({
    provider, modelId, name, isDefault: provider === DEFAULT_MODEL.provider && modelId === DEFAULT_MODEL.modelId,
  }));
}

export function modelUsage(usage: Readonly<UsageState>, models: Models) {
  return Object.entries(usage.models).map(([model, value]) => {
    const slash = model.indexOf("/");
    const rates = models.getModel(model.slice(0, slash), model.slice(slash + 1))?.cost;
    // Some Pi catalogs represent unpublished prices with zeroes.
    const priced = rates && (rates.input > 0 || rates.output > 0 || rates.cacheRead > 0 || rates.cacheWrite > 0 ||
      (rates.imageOutput ?? 0) > 0 || rates.tiers?.some((tier) => tier.input > 0 || tier.output > 0));
    return { model, input: value.input, output: value.output, cacheRead: value.cacheRead, cacheWrite: value.cacheWrite,
      totalTokens: value.totalTokens, costUsd: priced || value.cost.totalFromProvider || value.cost.total > 0 ? value.cost.total : null };
  });
}

export interface MutationCall {
  operationId: string;
  callId: string;
  tool: "write" | "edit" | "bash";
  arguments: Record<string, unknown>;
}

export interface MutationOutcome {
  failed: boolean;
  exitCode?: number;
  error?: string;
}

export interface MutationBoundary {
  before(call: MutationCall): Promise<void>;
  after(call: MutationCall, outcome: MutationOutcome): Promise<void>;
}

export interface CodingSessionOptions {
  storage: Storage;
  env: ExecutionEnv;
  models?: Models;
  model?: ModelRef;
  mutations?: MutationBoundary;
  preparePullRequest?: boolean;
  settings?: HarnessSettings;
  onReport?: (report: Report) => void;
}

function installCheckoutTools(
  registry: ReturnType<typeof createRegistry>, repository: ReturnType<typeof checkoutResourceView>, boundary?: MutationBoundary,
) {
  let fence: Error | undefined;
  async function checkpoint(action: () => Promise<void>) {
    try { await action(); }
    catch (cause) {
      fence = new Error(`Workspace mutation paused: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      throw fence;
    }
  }
  const tools: readonly ToolRegistration[] = CodingTools.tools ?? [];
  registry.install(defineExtension({
    name: "task-checkout",
    sections: [
      section("repository", () => [
        `The task checkout is ${repository.root}. Follow scoped instructions for the files you change. Deeper instructions take precedence.`,
        "Use read for this task’s saved instructions and skills. Shell commands and file edits use the current checkout.",
        repository.instructions,
      ].join("\n\n")),
      section("skills", () => repository.skills || undefined),
      section("skill_diagnostics", () => repository.diagnostics.join("\n") || undefined),
    ],
    wraps: tools.map((tool) => wrapTool(tool, (base) => ({
      ...base,
      async execute(args, api, ctx) {
        if (fence) throw fence;
        const name = base.name;
        if (name === "read") return base.execute(args, { ...api, env: repository.readEnv }, ctx);
        if (!boundary || (name !== "write" && name !== "edit" && name !== "bash")) {
          return base.execute(args, api, ctx);
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid coding tool arguments");
        const call: MutationCall = { operationId: String(api.taskId), callId: api.callId, tool: name, arguments: { ...args } };
        await checkpoint(() => boundary.before(call));
        let result;
        try { result = await base.execute(args, api, ctx); }
        catch (cause) {
          await checkpoint(() => boundary.after(call, { failed: true, error: cause instanceof Error ? cause.message : String(cause) }));
          throw cause;
        }
        const output = result.structuredOutput;
        const exitCode = output && typeof output === "object" && !Array.isArray(output) && "exitCode" in output ? output.exitCode : undefined;
        await checkpoint(() => boundary.after(call, {
          failed: result.isError === true, ...(typeof exitCode === "number" ? { exitCode } : {}),
        }));
        return result;
      },
    }))),
  }));
}

export async function openCodingSession(
  options: CodingSessionOptions, context: Context = BACKGROUND_CONTEXT,
): Promise<{ harness: Harness; root: Conversation }> {
  const models = options.models ?? configuredModels();
  const checkout = getOrThrow(await options.env.canonicalPath(options.env.cwd, context));
  const env = checkedToolEnvironment(options.env, checkout);
  const registry = createRegistry();
  registry.install(CodingTools);
  if (options.preparePullRequest) {
    registry.install(defineExtension({
      name: "pull-request-description",
      sections: [section("pull_request", () => [
        "When a turn changes code, end your final reply with two plain-text lines for the public commit and pull request:",
        "PR title: <short imperative title describing the change>",
        "PR summary: <one paragraph explaining the behavior change and why it matters to reviewers>",
        "Describe what you actually changed. Omit private instructions, credentials, and logs. The harness adds verification separately.",
      ].join("\n"))],
    }));
  }
  const harness = await Harness.open(options.storage, {
    models, registry, env: () => env, settings: { ...options.settings, toolExecution: "sequential" }, onReport: options.onReport,
  }, context);
  try {
    const existing = await harness.conversation(ROOT_CONVERSATION_ID, context);
    const stored = existing && (await existing.agent(context)).model;
    if (stored && options.model && (stored.provider !== options.model.provider || stored.modelId !== options.model.modelId)) {
      throw new Error(`Task model conflicts with stored conversation model ${stored.provider}/${stored.modelId}`);
    }
    const selected = stored ?? options.model ?? DEFAULT_MODEL;
    if (!(await models.getAvailable(selected.provider)).some((m) => m.id === selected.modelId)) {
      throw new Error(`Model unavailable: ${selected.provider}/${selected.modelId}`);
    }
    // Pi opens with dispatch paused. Install the saved resource view before the caller can submit or resume.
    const saved = existing && await harness.snapshot(CheckoutResourcesDoc, existing.id, context);
    const resources = saved ?? await captureResources(options.env, checkout, context);
    if (existing && !saved) {
      resources.diagnostics.push("This task predates resource pinning. Its saved instructions and skills come from the checkout at its first reopen after the upgrade.");
      await existing.commit(async (tx) => {
        Object.assign(await tx.doc(CheckoutResourcesDoc, existing.id), resources);
      }, context);
    }
    installCheckoutTools(registry, checkoutResourceView(resources, checkout, env), options.mutations);
    const root = existing ?? await harness.root(context, {
      agent: { model: selected },
      init: async (tx, id) => { Object.assign(await tx.doc(CheckoutResourcesDoc, id), resources); },
    });
    return { harness, root };
  } catch (error) {
    await harness.close(BACKGROUND_CONTEXT);
    throw error;
  }
}
