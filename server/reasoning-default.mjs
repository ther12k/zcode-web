// Default reasoning level when a send carries no explicit choice.
//
// Rizky 2026-12-21: gpt-6.2-sol sessions must default to "max" — the
// registry requires a level on first send, and API senders that omit it
// previously fell back to the registry default ("high") or failed.
// An explicit user/API choice always wins over this default; other
// models keep the previous behavior (registry default, else
// high/enabled, else the first declared level).
export function isSolModel(modelId) {
  return String(modelId ?? "").toLowerCase() === "gpt-6.2-sol";
}
export function defaultReasoningLevel(modelId, levels, registryDefault = null) {
  const values = Array.isArray(levels) ? levels.map(String).filter(Boolean) : [];
  if (!values.length) return registryDefault || null;
  if (isSolModel(modelId) && values.includes("max")) return "max";
  if (registryDefault && values.includes(registryDefault)) return registryDefault;
  return values.find((l) => ["high", "enabled"].includes(l)) || values[0];
}
