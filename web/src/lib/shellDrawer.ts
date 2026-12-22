// Pure helpers for the project-shell drawer (terminal parity slice).
// Kept out of the component so drag math and stale-project guards are
// unit-testable without mounting xterm.

export const SHELL_HEIGHT_MIN = 160;
export const SHELL_HEIGHT_DEFAULT = 300;
export const SHELL_HEIGHT_STORAGE_KEY = "zcode-shell-height";

/** Clamp a drawer height to [160, 75% of viewport]. */
export function clampShellHeight(height: number, viewportHeight: number): number {
  const max = Math.max(SHELL_HEIGHT_MIN, Math.floor(viewportHeight * 0.75));
  if (!Number.isFinite(height)) return SHELL_HEIGHT_DEFAULT;
  return Math.max(SHELL_HEIGHT_MIN, Math.min(max, Math.round(height)));
}

/** Height while dragging the top resizer: dragging up grows the drawer. */
export function shellHeightFromDrag(startY: number, startHeight: number, clientY: number, viewportHeight: number): number {
  return clampShellHeight(startHeight + (startY - clientY), viewportHeight);
}

/** Stored height, clamped to the current viewport; default when absent/bad. */
export function storedShellHeight(raw: string | null, viewportHeight: number): number {
  const parsed = Number(raw);
  return clampShellHeight(
    raw && Number.isFinite(parsed) && parsed > 0 ? parsed : SHELL_HEIGHT_DEFAULT,
    viewportHeight,
  );
}

/**
 * Reconcile a created shell into the owned list without discarding shells
 * created concurrently (auto-create vs manual) or duplicating an id. When
 * the retained list belongs to another project it is replaced, never mixed.
 */
export function mergeCreatedShell<T extends { id: string }>(
  current: T[],
  currentCwd: string | null,
  forCwd: string,
  created: T,
): T[] {
  if (currentCwd !== forCwd) return [created];
  return current.some((s) => s.id === created.id) ? current : [...current, created];
}

/**
 * A shell load/action result may only be applied to UI state when it still
 * belongs to the project currently shown. Switching projects while a load
 * is in flight must not surface (or act on) the previous project's shells.
 */
export function shouldApplyShellResult(loadCwd: string, currentCwd: string, loadGeneration: number, currentGeneration: number): boolean {
  return loadCwd === currentCwd && loadGeneration === currentGeneration;
}
