// Paths are lexical: directory segments come from the listing, and the server
// still resolves and checks containment for every request.
export function projectFilePath(cwd: string, segments: readonly string[]): string {
  return [cwd.replace(/\/+$/, ""), ...segments].join("/") || "/";
}

export function fileBreadcrumbs(cwd: string, segments: readonly string[]) {
  const root = cwd.replace(/\/+$/, "").split("/").pop() || "/";
  return [root, ...segments].map((label, depth) => ({ label, depth }));
}
