import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, ProjectShellInfo } from "../../api/client";

// xterm needs a real layout engine; the drawer logic under test does not.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80; rows = 24; textarea = null;
    loadAddon() {} open() {} focus() {} write() {} dispose() {}
    onData() { return { dispose() {} }; }
    attachCustomKeyEventHandler() {}
    getSelection() { return ""; }
    paste() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

import { ProjectShellDrawer } from "../ProjectShell";

const shell = (id: string, cwd: string): ProjectShellInfo => ({
  id, cwd, title: id, shell: "bash", status: "running", pid: 1,
  cols: 80, rows: 24, createdAt: 0, lastActivityAt: 0, exitCode: null, exitReason: null,
});
const cap = { available: true, idleMs: 0, maxPerProject: 4 };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeClient() {
  const lists = new Map<string, ReturnType<typeof deferred>[]>();
  const creates: ReturnType<typeof deferred>[] = [];
  const client = {
    shells: vi.fn((cwd: string) => {
      const d = deferred();
      lists.set(cwd, [...(lists.get(cwd) ?? []), d]);
      return d.promise;
    }),
    createShell: vi.fn(() => {
      const d = deferred();
      creates.push(d);
      return d.promise;
    }),
    killShell: vi.fn(async () => ({})),
    restartShell: vi.fn(async (id: string) => ({ shell: shell(id, "/a") })),
    shellTicket: vi.fn(async () => "ticket"),
    shellInput: vi.fn(async () => ({})),
    shellResize: vi.fn(async () => ({})),
  };
  return { client: client as unknown as ApiClient, raw: client, lists, creates };
}

const drawer = (client: ApiClient, cwd: string, open = true) => (
  <ProjectShellDrawer open={open} cwd={cwd} client={client} onClose={() => {}} onNotify={() => {}} />
);
const listOk = (cwd: string, shells: ProjectShellInfo[]) => ({ cwd, shells, capability: cap });

vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
vi.stubGlobal("EventSource", class { close() {} });

afterEach(() => { cleanup(); });

describe("ProjectShellDrawer project fencing", () => {
  it("A→B failed refresh never exposes A's shells under B", async () => {
    const { client, lists } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    expect(screen.getByText(/a1/)).toBeTruthy();

    view.rerender(drawer(client, "/b"));
    expect(screen.queryByText(/a1/)).toBeNull(); // hidden while B loads
    await act(async () => lists.get("/b")![0].reject(new Error("boom")));
    expect(screen.getByRole("alert").textContent).toContain("boom");
    expect(screen.queryByText(/a1/)).toBeNull(); // not relabelled as B's
  });

  it("closing before empty-list resolution issues no auto-create", async () => {
    const { client, raw, lists } = makeClient();
    const view = render(drawer(client, "/a"));
    view.rerender(drawer(client, "/a", false));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [])));
    expect(raw.createShell).not.toHaveBeenCalled();
  });

  it("auto-create and manual create both survive, either order", async () => {
    const { client, lists, creates } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [])));
    // auto-create pending (creates[0]); empty state offers manual create
    fireEvent.click(screen.getByRole("button", { name: "New shell" }));
    expect(creates).toHaveLength(2);
    // manual resolves first, then auto: neither may discard the other
    await act(async () => creates[1].resolve({ shell: shell("manual1", "/a") }));
    await act(async () => creates[0].resolve({ shell: shell("auto1", "/a") }));
    expect(screen.getByText(/manual1/)).toBeTruthy();
    expect(screen.getByText(/auto1/)).toBeTruthy();
  });

  it("A→B→A delayed manual create cannot mix B shells into A", async () => {
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("New shell tab")); // creates[0] pending for A
    view.rerender(drawer(client, "/b"));
    await act(async () => lists.get("/b")![0].resolve(listOk("/b", [shell("b1", "/b")])));
    expect(screen.getByText(/b1/)).toBeTruthy();
    view.rerender(drawer(client, "/a")); // A refresh pending again
    await act(async () => creates[0].resolve({ shell: shell("a2", "/a") }));
    // stale-generation result dropped: B's shell not shown under A, a2 not merged
    expect(screen.queryByText(/b1/)).toBeNull();
    expect(screen.queryByText(/a2/)).toBeNull();
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    expect(screen.getByText(/a2/)).toBeTruthy();
  });
});
