const permissionAliases = new Map([
  ["plan", "plan"],
  ["ask", "build"],
  ["build", "build"],
  ["edit", "edit"],
  ["full-access", "yolo"],
  ["allow-all", "yolo"],
  ["yolo", "yolo"],
]);

export function canonicalPermissionMode(value) {
  return permissionAliases.get(value) ?? null;
}

export function modeFields(mode) {
  return { mode, permissionMode: mode === "yolo" ? "full-access" : mode };
}

// `mode` is the engine field; only `permissionMode` accepts display aliases.
// Resolve once before hashing the submission or editing a queued job.
export function parseModeFields(body, modes, { defaultToPlan = false } = {}) {
  const badMode = (error) => ({ error: {
    error,
    code: "BAD_MODE",
    modes,
    permissionModes: [...permissionAliases.keys()].filter((name) => modes.includes(permissionAliases.get(name))),
  } });
  const { mode, permissionMode } = body;
  const canonical = canonicalPermissionMode(permissionMode);
  if (mode !== undefined && (canonicalPermissionMode(mode) !== mode || !modes.includes(mode))) {
    return badMode("Unsupported mode");
  }
  if (permissionMode !== undefined && (!canonical || !modes.includes(canonical))) {
    return badMode("Unsupported permissionMode");
  }
  if (mode !== undefined && canonical && mode !== canonical) {
    return badMode("mode and permissionMode conflict");
  }
  if (mode !== undefined || canonical) return { mode: mode ?? canonical };
  if (!defaultToPlan) return {};
  return modes.includes("plan") ? { mode: "plan" } : badMode("mode or permissionMode is required (plan is not allowed)");
}
