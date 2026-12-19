import type { ModelInfo } from "../api/client";

export type ModelGroup = {
  key: string;
  provider: string;
  providerName: string;
  models: ModelInfo[];
};

/**
 * Make model searches forgiving: `glm 5.3`, `glm-5.3`, and `glm53` all
 * become the same compact query. Provider and model names are generally
 * ASCII, but keep Unicode letters/numbers usable too.
 */
export function normalizeModelSearch(value: string): string {
  return value
    .normalize("NFKD")
    .toLocaleLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function modelLabel(model: ModelInfo): string {
  return String(model.displayName || model.model || model.ref).trim() || model.ref;
}

// Provider ids are usually short slugs ("zai-apikey"), but some configs key
// providers by UUID. Those ids add noise, not context, in the picker's
// secondary lines — elide them to their readable tail.
export function compactProviderId(provider: string): string {
  // Generic config ids ("new-provider", "new-provider-4") are noise; the
  // human providerName next to it already says e.g. "9router".
  if (/^new-provider(-\d+)?$/.test(provider)) return "";
  if (provider.length <= 14) return provider;
  return provider.slice(0, 6) + "…";
}

/** Compact `provider/model` for row context; a noisy provider id collapses to `…/model`. */
export function compactModelRef(ref: string): string {
  const slash = ref.indexOf("/");
  if (slash < 0) return ref;
  const provider = ref.slice(0, slash);
  if (/^new-provider(-\d+)?$/.test(provider)) return ref.slice(slash + 1);
  if (provider.length > 14) return "…/" + ref.slice(slash + 1);
  return ref;
}

function searchableModelText(model: ModelInfo): string {
  return [modelLabel(model), model.model, model.providerName, model.provider, model.ref]
    .map(normalizeModelSearch)
    .join(" ");
}

export function modelMatches(model: ModelInfo, query: string): boolean {
  const needle = normalizeModelSearch(query);
  return !needle || searchableModelText(model).includes(needle);
}

export function filterModels(models: ModelInfo[], query: string): ModelInfo[] {
  return models.filter((model) => modelMatches(model, query));
}

function compareModels(a: ModelInfo, b: ModelInfo): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  const byName = modelLabel(a).localeCompare(modelLabel(b), undefined, { sensitivity: "base" });
  return byName || a.ref.localeCompare(b.ref, undefined, { sensitivity: "base" });
}

/** Group by provider id, not server adjacency, so config order cannot split a provider. */
export function groupModels(models: ModelInfo[]): ModelGroup[] {
  const byProvider = new Map<string, ModelGroup>();
  for (const model of models) {
    const key = model.provider || model.providerName || "unknown";
    const existing = byProvider.get(key);
    if (existing) {
      existing.models.push(model);
    } else {
      byProvider.set(key, {
        key,
        provider: model.provider || key,
        providerName: model.providerName || model.provider || key,
        models: [model],
      });
    }
  }

  const groups = [...byProvider.values()];
  for (const group of groups) group.models.sort(compareModels);
  groups.sort((a, b) => {
    const aDefault = a.models.some((model) => model.isDefault);
    const bDefault = b.models.some((model) => model.isDefault);
    if (aDefault !== bDefault) return aDefault ? -1 : 1;
    const byName = a.providerName.localeCompare(b.providerName, undefined, { sensitivity: "base" });
    return byName || a.provider.localeCompare(b.provider, undefined, { sensitivity: "base" });
  });
  return groups;
}

/** Resolve recent refs in their stored order, silently pruning unavailable refs. */
export function recentModels(models: ModelInfo[], recentRefs: string[]): ModelInfo[] {
  const byRef = new Map(models.map((model) => [model.ref, model]));
  const seen = new Set<string>();
  const result: ModelInfo[] = [];
  for (const ref of recentRefs) {
    if (seen.has(ref)) continue;
    const model = byRef.get(ref);
    if (!model) continue;
    seen.add(ref);
    result.push(model);
  }
  return result;
}

export type ModelFamily = { id: string; label: string; color: string };

/** Model-family identity for picker icons: matched on the model id first
 *  (a gateway can serve many families), provider only as a hint. */
export function modelFamily(model: ModelInfo): ModelFamily {
  const id = (model.model || model.displayName || "").toLowerCase();
  const provider = `${model.provider || ""} ${model.providerName || ""}`.toLowerCase();
  const has = (...words: string[]) => words.some((w) => id.includes(w));
  if (has("gemini", "gemma")) return { id: "gemini", label: "Gemini", color: "#4285f4" };
  if (has("claude")) return { id: "claude", label: "Claude", color: "#d97757" };
  if (has("gpt", "chatgpt", "codex") || /(^|[^a-z])o[134]([^a-z]|$)/.test(id)) return { id: "gpt", label: "GPT", color: "#10a37f" };
  if (has("glm", "chatglm", "codegeex", "charglm", "emohaa")) return { id: "glm", label: "GLM", color: "#3859ff" };
  if (has("grok")) return { id: "grok", label: "Grok", color: "#111111" };
  if (has("deepseek")) return { id: "deepseek", label: "DeepSeek", color: "#4d6bfe" };
  if (has("qwen", "qwq")) return { id: "qwen", label: "Qwen", color: "#6c3ce9" };
  if (has("kimi", "moonshot")) return { id: "kimi", label: "Kimi", color: "#16161a" };
  if (has("llama")) return { id: "llama", label: "Llama", color: "#0082fb" };
  if (has("mistral", "mixtral", "codestral")) return { id: "mistral", label: "Mistral", color: "#ff7000" };
  if (has("arena", "coding-router")) return { id: "arena", label: "Arena", color: "#b45309" };
  if (provider.includes("arena")) return { id: "arena", label: "Arena", color: "#b45309" };
  if (provider.includes("zai") || provider.includes("z.ai")) return { id: "glm", label: "GLM", color: "#3859ff" };
  return { id: "generic", label: "Model", color: "#737d70" };
}
