// Human-readable tool-call details for the steps view. The raw JSON stays
// available behind the Braces toggle in ChatPanel; this module only decides
// what the friendly default view shows.

export type FriendlyToolRow = { label: string; value: string; depth: number };

const clean = (value: unknown): string =>
  String(value ?? "")
    .replace(/sess_[a-z0-9-]+/gi, "session")
    .replace(/agent_[a-z0-9-]+/gi, "agent")
    .trim();

function unescapePartialString(token: string): string {
  if (token.length >= 2 && token.endsWith('"')) {
    try { return JSON.parse(token) as string; } catch { /* fall through */ }
  }
  const body = token.slice(1).replace(/\\$/, "");
  try {
    return JSON.parse(`"${body}"`) as string;
  } catch {
    return body
      .replace(/\\"/g, '"')
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\\\/g, "\\");
  }
}

// History details are capped server-side, so a Skill call can arrive as
// truncated JSON. Recover the readable top-level fields instead of showing
// braces and quotes; the exact truncated text remains behind the raw toggle.
function parsePartialToolObject(raw: string): Record<string, unknown> | null {
  if (!raw.startsWith("{")) return null;
  const record: Record<string, unknown> = {};
  const field = /"([^"\\]+)"\s*:\s*("(?:\\.|[^"\\])*(?:"|$)|-?\d+(?:\.\d+)?|true|false|null)/g;
  let scanned = 0;
  for (const match of raw.matchAll(field)) {
    if (++scanned > 100) break;
    const [, key, token] = match;
    if (token.startsWith('"')) record[key] = unescapePartialString(token);
    else if (token === "true") record[key] = true;
    else if (token === "false") record[key] = false;
    else if (token === "null") record[key] = null;
    else record[key] = Number(token);
  }
  return Object.keys(record).length ? record : null;
}

export function parseToolDetail(detail?: string): unknown | null {
  const raw = detail?.trim() || "";
  if (!raw.startsWith("{") && !raw.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return parsePartialToolObject(raw);
  }
}

function textValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return clean(value);
  }
  if (Array.isArray(value)) {
    return value.map(textValue).filter(Boolean).join(", ");
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["description", "prompt", "args", "command", "name", "title", "path", "filePath", "query", "url"]) {
      const text = textValue(record[key]);
      if (text) return text;
    }
  }
  return "";
}

export function toolDetailSummary(detail?: string): string {
  const raw = detail?.trim() || "";
  const parsed = parseToolDetail(raw);
  if (parsed && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const skill = textValue(record.skill);
    const args = textValue(record.args);
    if (skill && args) return clean(`${skill} — ${args}`).slice(0, 140);
    if (skill) return skill.slice(0, 140);
    for (const key of ["description", "prompt", "command", "filePath", "path", "query", "url", "pattern", "name", "title", "args", "sessionId"]) {
      const text = textValue(record[key]);
      if (text) return text.slice(0, 140);
    }
    const first = Object.entries(record).find(([, value]) => textValue(value));
    if (first) return clean(`${humanizeToolLabel(first[0])}: ${textValue(first[1])}`).slice(0, 140);
  }
  if (Array.isArray(parsed)) return `${parsed.length} item${parsed.length === 1 ? "" : "s"}`;

  // Truncated JSON still gets a readable row instead of raw braces/quotes.
  const skill = raw.match(/"skill"\s*:\s*"([^"]+)"/)?.[1];
  const args = raw.match(/"args"\s*:\s*"((?:\\.|[^"\\])*)"/)?.[1]
    ?.replace(/\\"/g, '"')
    .replace(/\\n/g, " ");
  if (skill && args) return clean(`${skill} — ${args}`).slice(0, 140);
  const description = raw.match(/"description"\s*:\s*"([^"]+)"/)?.[1];
  return clean(description || raw.split("\n")[0] || "").slice(0, 140);
}

const LABELS: Record<string, string> = {
  args: "Arguments",
  cwd: "Working directory",
  filePath: "File path",
  sessionId: "Session",
  agentId: "Agent",
  url: "URL",
  id: "ID",
  output: "Output",
  result: "Result",
  stdout: "Output",
  stderr: "Error output",
};

export function humanizeToolLabel(key: string): string {
  if (LABELS[key]) return LABELS[key];
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

function friendlyValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return clean(value);
}

const MAX_FRIENDLY_ROWS = 200;
const MAX_FRIENDLY_DEPTH = 6;

function flatten(value: unknown, label: string, depth: number, rows: FriendlyToolRow[]) {
  if (rows.length >= MAX_FRIENDLY_ROWS) return;
  if (depth > MAX_FRIENDLY_DEPTH) {
    rows.push({ label, value: "… (truncated, see raw JSON)", depth });
    return;
  }
  if (Array.isArray(value)) {
    if (!value.length) {
      rows.push({ label, value: "No items", depth });
      return;
    }
    if (value.every((item) => item === null || typeof item !== "object")) {
      rows.push({ label, value: value.map(friendlyValue).join(", "), depth });
      return;
    }
    rows.push({ label, value: `${value.length} item${value.length === 1 ? "" : "s"}`, depth });
    value.forEach((item, index) => flatten(item, `Item ${index + 1}`, depth + 1, rows));
    return;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) {
      rows.push({ label, value: "—", depth });
      return;
    }
    if (label) rows.push({ label, value: "", depth });
    for (const [key, child] of entries) {
      flatten(child, humanizeToolLabel(key), label ? depth + 1 : depth, rows);
    }
    return;
  }
  rows.push({ label, value: friendlyValue(value), depth });
}

export function friendlyToolRows(value: unknown): FriendlyToolRow[] {
  const rows: FriendlyToolRow[] = [];
  flatten(value, "", 0, rows);
  if (rows.length >= MAX_FRIENDLY_ROWS) {
    rows.push({ label: "…", value: "Truncated — full detail behind the raw JSON toggle", depth: 0 });
  }
  return rows;
}
