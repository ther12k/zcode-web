// ZWUI-105 (#63): per-project interactive shell in web like desktop.
// Real PTY per project: pwd/ls, tabs, refresh persistence (scrollback
// replay + same live shell), project isolation, mobile key bar.
// Distinct from the read-only agent terminal drawer.
import { test, expect, type Page } from "@playwright/test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";

const TOKEN = "e2e-token";
const BASE = `http://127.0.0.1:${process.env.E2E_PORT ?? "3472"}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const wsRoot = join(root, ".e2e-ws");
const projB = join(wsRoot, "shell-proj-b");
const SID_A = "sess_zwui105_shell_a_000000000000000000000";
const SID_B = "sess_zwui105_shell_b_000000000000000000000";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function seed() {
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(wsRoot, "shell-e2e-marker.txt"), "marker\n");
  const { DatabaseSync } = await import("node:sqlite");
  const dbDir = join(root, ".e2e-home", "cli", "db");
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
  db.exec("PRAGMA busy_timeout = 8000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS session_target (id TEXT PRIMARY KEY, session_id TEXT, objective TEXT, status TEXT, tokens_used INTEGER, time_used_seconds INTEGER, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE IF NOT EXISTS model_usage (session_id TEXT, provider_id TEXT, model_id TEXT, variant TEXT, mode TEXT, started_at INTEGER);
    CREATE TABLE IF NOT EXISTS session_task_link (parent_session_id TEXT, child_session_id TEXT, label TEXT, agent_type TEXT, model TEXT, status TEXT, phase TEXT, time_updated INTEGER);
  `);
  const now = Date.now();
  for (const [sid, title, dir, tag] of [[SID_A, "Shell probe A", wsRoot, "a"], [SID_B, "Shell probe B", projB, "b"]] as const) {
    db.exec(`DELETE FROM part WHERE session_id = '${sid}'`);
    db.exec(`DELETE FROM message WHERE session_id = '${sid}'`);
    db.exec(`DELETE FROM session WHERE id = '${sid}'`);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run(sid, title, dir, 1, now);
    db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)")
      .run(`msg_105_${tag}`, sid, JSON.stringify({ role: "assistant", time: { created: now - 60_000, completed: now - 55_000 } }), 0);
    db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)")
      .run(`part_105_${tag}`, `msg_105_${tag}`, sid, JSON.stringify({ type: "text", text: "seed turn" }), 0);
  }
  db.close();
}

async function cleanupShells() {
  for (const cwd of [wsRoot, projB]) {
    const r = await fetch(`${BASE}/api/shells?cwd=${encodeURIComponent(cwd)}`, { headers: auth });
    if (!r.ok) continue;
    const { shells } = await r.json();
    for (const s of shells) await fetch(`${BASE}/api/shells/${s.id}`, { method: "DELETE", headers: auth });
  }
}

async function open(page: Page, sid: string, dir: string) {
  await page.goto("/");
  await page.evaluate((t) => localStorage.setItem("zcode-web-token", t), TOKEN);
  await page.goto("/w/" + encodeURIComponent(dir) + "/s/" + sid);
  await expect(page.getByLabel("Message Zcode")).toBeVisible({ timeout: 10_000 });
}

async function openShell(page: Page) {
  const drawer = page.locator(".project-shell");
  // after reload the drawer may already be open (per-project pref) while
  // its lazy chunk is still loading — wait before toggling, or the menu
  // click would close it
  const alreadyOpen = await drawer.waitFor({ state: "visible", timeout: 3_000 }).then(() => true).catch(() => false);
  if (!alreadyOpen) {
    await page.getByRole("button", { name: /^View/ }).click();
    await page.getByRole("menuitemcheckbox", { name: /Project shell/ }).click();
  }
  await expect(drawer).toBeVisible({ timeout: 10_000 });
  await expect(page.getByLabel("Shell terminal input")).toBeAttached({ timeout: 10_000 });
  return drawer;
}

async function typeInShell(page: Page, text: string) {
  await page.locator(".project-shell-term").click();
  await page.keyboard.type(text, { delay: 10 });
}

const termText = (page: Page) => page.locator(".project-shell .xterm-rows").innerText();

test.describe("ZWUI-105 desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("pwd/ls in project, tab, refresh persistence, project isolation", async ({ page }) => {
    await seed();
    await cleanupShells();
    try {
      await open(page, SID_A, wsRoot);
      await openShell(page);
      await expect(page.locator(".project-shell")).toContainText("your shell");
      await typeInShell(page, "pwd\n");
      await expect.poll(() => termText(page), { timeout: 10_000 }).toContain(wsRoot);
      await typeInShell(page, "ls shell-e2e-marker.txt\n");
      await expect.poll(() => termText(page), { timeout: 10_000 }).toContain("shell-e2e-marker.txt");
      await page.screenshot({ path: "/tmp/zwui105-desktop-shell.png" });

      // second tab is a second live shell in the same project
      await page.getByLabel("New shell tab").click();
      await expect(page.locator(".project-shell-tab")).toHaveCount(2, { timeout: 10_000 });
      await typeInShell(page, "echo tab-two-$((6*7))\n");
      await expect.poll(() => termText(page), { timeout: 10_000 }).toContain("tab-two-42");

      // refresh: drawer reopens (per-project pref), same shells reattach,
      // scrollback replays without re-running
      await page.reload();
      await expect(page.getByLabel("Message Zcode")).toBeVisible({ timeout: 10_000 });
      await openShell(page);
      await expect(page.locator(".project-shell-tab")).toHaveCount(2, { timeout: 10_000 });
      await expect.poll(() => termText(page), { timeout: 10_000 }).toContain("shell-e2e-marker.txt");

      // close asks first; cancelling keeps the shell
      await page.getByLabel("Close shell tab 2").click();
      await expect(page.getByRole("alertdialog")).toContainText("Running processes");
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(page.locator(".project-shell-tab")).toHaveCount(2);

      // project isolation: project B gets its own shell in its own cwd
      await open(page, SID_B, projB);
      await openShell(page);
      await expect(page.locator(".project-shell-tab")).toHaveCount(1, { timeout: 10_000 });
      await typeInShell(page, "pwd\n");
      await expect.poll(() => termText(page), { timeout: 10_000 }).toContain(projB);
      await page.screenshot({ path: "/tmp/zwui105-desktop-isolation.png" });
    } finally {
      await cleanupShells();
    }
  });
});

test.describe("ZWUI-105 mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("shell opens, key bar visible, pwd runs", async ({ page }) => {
    await seed();
    await cleanupShells();
    try {
      await open(page, SID_A, wsRoot);
      await openShell(page);
      await expect(page.locator(".project-shell-keys")).toBeVisible({ timeout: 10_000 });
      await expect(page.getByLabel("Ctrl-C (interrupt)")).toBeVisible();
      await typeInShell(page, "pwd\n");
      await expect.poll(() => termText(page), { timeout: 10_000 }).toContain(wsRoot);
      await page.screenshot({ path: "/tmp/zwui105-mobile-shell.png" });
    } finally {
      await cleanupShells();
    }
  });
});
