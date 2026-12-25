import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, ProjectShellInfo } from "../../api/client";

// xterm needs a real layout engine; the drawer logic under test does not.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80; rows = 24; textarea = null;
    pasted: string[] = []; dataHandler: ((d: string) => void) | null = null;
    constructor() { ((globalThis as any).__terms ??= []).push(this); }
    loadAddon() {} open() {} focus() {} write() {} dispose() {}
    onData(cb: (d: string) => void) { this.dataHandler = cb; return { dispose() {} }; }
    attachCustomKeyEventHandler() {}
    getSelection() { return ""; }
    paste(text: string) { this.pasted.push(text); }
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
  const kills: ReturnType<typeof deferred>[] = [];
  const restarts: ReturnType<typeof deferred>[] = [];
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
    killShell: vi.fn(() => { const d = deferred(); kills.push(d); return d.promise; }),
    restartShell: vi.fn((id: string) => { const d = deferred(); restarts.push(d); return d.promise; }),
    shellTicket: vi.fn(async () => "ticket"),
    shellInput: vi.fn(async () => ({})),
    shellResize: vi.fn(async () => ({})),
  };
  return { client: client as unknown as ApiClient, raw: client, lists, creates, kills, restarts };
}

const drawer = (client: ApiClient, cwd: string, open = true, key?: string) => (
  <ProjectShellDrawer key={key} open={open} cwd={cwd} client={client} onClose={() => {}} onNotify={() => {}} />
);
const listOk = (cwd: string, shells: ProjectShellInfo[]) => ({ cwd, shells, capability: cap });

vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
vi.stubGlobal("EventSource", class {
  onmessage: ((m: { data: string }) => void) | null = null; onerror: unknown = null;
  constructor() { ((globalThis as any).__sources ??= []).push(this); }
  close() {}
});

afterEach(() => { cleanup(); (globalThis as any).__terms = []; (globalThis as any).__sources = []; });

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
    // stale result not installed directly and B never leaks; reconcile refetches A
    expect(screen.queryByText(/b1/)).toBeNull();
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")])));
    // snapshot predates the mutation -> discarded + refetched with a2
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    expect(screen.getByText(/a2/)).toBeTruthy();
    expect(screen.queryByText(/b1/)).toBeNull();
  });

  it("manual create before stale reopen list is retained", async () => {
    const { client, lists, creates, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [])));
    await act(async () => creates[0].resolve({ shell: shell("a1", "/a") })); // auto
    // close last shell, hide, reopen: retained empty state, list pending
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    fireEvent.click(screen.getByRole("button", { name: "New shell" }));
    await act(async () => creates[1].resolve({ shell: shell("manual1", "/a") }));
    expect(screen.getByText(/manual1/)).toBeTruthy();
    // stale empty snapshot arrives: discarded + refetched, tab retained
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [])));
    expect(screen.getByText(/manual1/)).toBeTruthy();
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [shell("manual1", "/a")])));
    expect(screen.getByText(/manual1/)).toBeTruthy();
  });

  it("pending auto-create across hide/reopen becomes discoverable", async () => {
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // auto-create pending
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", []))); // still empty, auto suppressed
    await act(async () => creates[0].resolve({ shell: shell("auto1", "/a") })); // stale success -> refetch
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [shell("auto1", "/a")])));
    expect(screen.getByText(/auto1/)).toBeTruthy();
  });

  it("delayed close preserves a newer tab selection", async () => {
    const { client, lists, kills } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a"), shell("a3", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" }));
    fireEvent.click(screen.getByRole("tab", { name: /a3/ }));
    await act(async () => kills[0].resolve({}));
    expect(screen.queryByText(/a1 ·/)).toBeNull();
    expect(screen.getByRole("tab", { name: /a3/ }).getAttribute("aria-selected")).toBe("true");
  });

  it.each(["hide/reopen", "keyed remount"])("%s during pending last-tab kill does not auto-create", async (transition) => {
    const { client, raw, lists, kills } = makeClient();
    const view = render(drawer(client, "/a", true, "a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" })); // kill pending
    if (transition === "keyed remount") view.rerender(drawer(client, "/b", true, "b"));
    else view.rerender(drawer(client, "/a", false, "a"));
    view.rerender(drawer(client, "/a", true, "a"));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", []))); // backend already killed
    expect(raw.createShell).not.toHaveBeenCalled();
    await act(async () => kills[0].resolve({}));
  });

  it("failed duplicate close cannot erase committed close intent", async () => {
    const { client, raw, lists, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" })); // K1 pending
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" })); // K2 pending
    await act(async () => kills[0].resolve({})); // K1 succeeds
    await act(async () => kills[1].reject(new Error("already gone"))); // K2 fails
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    const last = lists.get("/a")!.length - 1;
    await act(async () => lists.get("/a")![last].resolve(listOk("/a", [])));
    expect(raw.createShell).not.toHaveBeenCalled();
  });

  it("second pointer cannot resize or finish the drag; height persists", async () => {
    const { client, lists } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    const resizer = screen.getByLabelText("Resize shell drawer");
    fireEvent.pointerDown(resizer, { pointerId: 1, clientY: 500 });
    fireEvent.pointerMove(window, { pointerId: 2, clientY: 100 }); // ignored
    fireEvent.pointerUp(window, { pointerId: 2, clientY: 100 }); // ignored
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 400 }); // +100 from 300
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 400 });
    expect(localStorage.getItem("zcode-shell-height")).toBe("400");
    view.unmount();
    render(drawer(client, "/a"));
    expect((screen.getByLabelText("Project shell") as HTMLElement).style.height).toBe("400px");
    localStorage.removeItem("zcode-shell-height");
  });

  it("stale kill success after reopen list reconciles away the killed tab", async () => {
    const { client, lists, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" })); // kill pending
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")]))); // pre-kill snapshot installed
    await act(async () => kills[0].resolve({})); // stale success -> reconcile refetch
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [])));
    expect(screen.queryByRole("tab", { name: /a1/ })).toBeNull();
  });

  it("A→B→A empty projects issue exactly one auto-create for A", async () => {
    const { client, raw, lists, creates } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // A auto pending
    view.rerender(drawer(client, "/b"));
    await act(async () => lists.get("/b")![0].resolve(listOk("/b", []))); // B auto pending
    view.rerender(drawer(client, "/a"));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", []))); // still empty, A auto pending
    expect(raw.createShell.mock.calls.filter((c: unknown[]) => c[0] === "/a")).toHaveLength(1);
    await act(async () => creates[0].resolve({ shell: shell("autoA", "/a") }));
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [shell("autoA", "/a")])));
    expect(screen.getByText(/autoA/)).toBeTruthy();
  });

  it("explicit last close during opening refresh is not auto-recreated", async () => {
    const { client, raw, lists, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true)); // refresh pending, retained tab visible
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")]))); // stale -> refetch
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [])));
    expect(raw.createShell).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "New shell" })).toBeTruthy();
  });

  it("failed reconciliation removes confirmed-killed shell and surfaces error", async () => {
    const { client, lists, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" }));
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")])));
    await act(async () => kills[0].resolve({}));
    await act(async () => lists.get("/a")![2].reject(new Error("net down")));
    expect(screen.queryByRole("tab", { name: /a1/ })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("net down");
  });

  it("failed auto-create does not erase explicit-close suppression", async () => {
    const { client, raw, lists, creates, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // auto pending creates[0]
    fireEvent.click(screen.getByRole("button", { name: "New shell" })); // manual creates[1]
    await act(async () => creates[1].resolve({ shell: shell("m1", "/a") }));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(screen.getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    await act(async () => creates[0].reject(new Error("auto failed")));
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [])));
    expect(raw.createShell).toHaveBeenCalledTimes(2); // no recreation on reopen
  });

  it("stale restart success remounts selected terminal (fresh stream ticket)", async () => {
    const { client, raw, lists, restarts } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    const ticketsBefore = raw.shellTicket.mock.calls.length;
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")])));
    await act(async () => restarts[0].resolve({ shell: shell("a1", "/a") }));
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [shell("a1", "/a")])));
    expect(raw.shellTicket.mock.calls.length).toBeGreaterThan(ticketsBefore + 1);
  });


  it("delayed restart preserves newer selection", async () => {
    const { client, lists, restarts } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    fireEvent.click(screen.getByRole("tab", { name: /a2/ }));
    await act(async () => restarts[0].resolve({ shell: shell("a1", "/a") }));
    expect(screen.getByRole("tab", { name: /a2/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("confirmed deletion survives superseded reconciliation + failed reopen", async () => {
    const { client, lists, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    view.rerender(drawer(client, "/a", false)); view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")])));
    await act(async () => kills[0].resolve({})); // reconcile lists[2] pending
    view.rerender(drawer(client, "/a", false));
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", []))); // superseded
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![3].reject(new Error("down")));
    expect(screen.queryByRole("tab", { name: /a1/ })).toBeNull();
  });

  it("second pointer cannot start its own resize drag", async () => {
    const { client, lists } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    const sep = screen.getByRole("separator", { name: "Resize shell drawer" });
    fireEvent.pointerDown(sep, { pointerId: 1, clientY: 500 });
    fireEvent.pointerDown(sep, { pointerId: 2, clientY: 500 });
    fireEvent.pointerMove(window, { pointerId: 2, clientY: 300 });
    fireEvent.pointerUp(window, { pointerId: 2, clientY: 300 });
    expect(localStorage.getItem("zcode-shell-height")).not.toBe("500");
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 500 });
  });

  it("overlapping restarts for same shell are serialized", async () => {
    const { client, raw, lists, restarts } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    expect(raw.restartShell).toHaveBeenCalledTimes(1);
    await act(async () => restarts[0].resolve({ shell: { ...shell("a1", "/a"), pid: 222 } }));
  });

  it("stale close repairs active selection; restart of fallback tab remounts", async () => {
    const { client, raw, lists, kills, restarts } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    view.rerender(drawer(client, "/a", false)); view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    await act(async () => kills[0].resolve({}));
    await act(async () => lists.get("/a")![2].reject(new Error("net")));
    expect(screen.getByRole("tab", { name: /a2/ }).getAttribute("aria-selected")).toBe("true");
    const tickets = raw.shellTicket.mock.calls.length;
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    await act(async () => restarts[0].resolve({ shell: shell("a2", "/a") }));
    expect(raw.shellTicket.mock.calls.length).toBeGreaterThan(tickets);
  });

  it("superseded opening failure does not override successful reconciliation", async () => {
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // auto-create pending
    view.rerender(drawer(client, "/a", false)); view.rerender(drawer(client, "/a", true));
    // lists[1] opening pending; auto-create completes stale -> reconcile lists[2]
    await act(async () => creates[0].resolve({ shell: shell("a1", "/a") }));
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [shell("a1", "/a")])));
    await act(async () => lists.get("/a")![1].reject(new Error("obsolete")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("tab", { name: /a1/ })).toBeTruthy();
  });

  it("concurrent ordinary closes keep valid selection", async () => {
    const { client, lists, kills } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a"), shell("a3", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    fireEvent.click(screen.getByRole("tab", { name: /a2/ }));
    fireEvent.click(screen.getByLabelText("Close shell tab 2"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    await act(async () => kills[1].resolve({}));
    expect(screen.getByRole("tab", { name: /a3/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("tab", { name: /a1/ })).toBeNull();
  });

  it("delayed create cannot resurrect confirmed-killed shell", async () => {
    const { client, lists, creates, kills } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // auto creates[0]
    fireEvent.click(screen.getByRole("button", { name: "New shell" })); // manual creates[1] delayed
    await act(async () => creates[0].resolve({ shell: shell("m1", "/a") }));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    await act(async () => creates[1].resolve({ shell: shell("m1", "/a") }));
    expect(screen.queryByRole("tab", { name: /m1/ })).toBeNull();
  });

  it("older successful list cannot overwrite completed restart", async () => {
    const { client, lists, restarts } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 111 }])));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    view.rerender(drawer(client, "/a", false)); view.rerender(drawer(client, "/a", true));
    // opening list lists[1] pending; restart completes stale -> reconcile lists[2]
    await act(async () => restarts[0].resolve({ shell: { ...shell("a1", "/a"), pid: 222 } }));
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 222 }])));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 111 }])));
    // list[1] superseded by mutation seq -> refetch lists[3]
    if (lists.get("/a")![3]) await act(async () => lists.get("/a")![3].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 222 }])));
    expect(screen.getByRole("tab", { name: /a1/ }).getAttribute("title")).toContain("pid 222");
  });

  it("confirmed restart survives superseded reconciliation and failed reopen", async () => {
    const { client, lists, restarts } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 111 }])));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    view.rerender(drawer(client, "/a", false)); view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 111 }])));
    await act(async () => restarts[0].resolve({ shell: { ...shell("a1", "/a"), pid: 222 } }));
    view.rerender(drawer(client, "/a", false));
    await act(async () => lists.get("/a")![2].resolve(listOk("/a", [{ ...shell("a1", "/a"), pid: 222 }])));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![3].reject(new Error("down")));
    expect(screen.getByRole("tab", { name: /a1/ }).getAttribute("title")).toContain("pid 222");
    expect(screen.getByRole("alert").textContent).toContain("down");
  });

  it("delayed auto-create does not steal explicit selection", async () => {
    const { client, lists, creates } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // auto creates[0]
    fireEvent.click(screen.getByRole("button", { name: "New shell" }));
    await act(async () => creates[1].resolve({ shell: shell("b1", "/a") }));
    await act(async () => creates[0].resolve({ shell: shell("a-auto", "/a") }));
    expect(screen.getByRole("tab", { name: /b1/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("cross-project auto-create establishes real selection; restart remounts", async () => {
    const { client, raw, lists, creates, restarts } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    view.rerender(drawer(client, "/b"));
    await act(async () => lists.get("/b")![0].resolve(listOk("/b", [])));
    await act(async () => creates[0].resolve({ shell: shell("b1", "/b") }));
    expect(screen.getByRole("tab", { name: /b1/ }).getAttribute("aria-selected")).toBe("true");
    const tickets = raw.shellTicket.mock.calls.length;
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    await act(async () => restarts[0].resolve({ shell: shell("b1", "/b") }));
    expect(raw.shellTicket.mock.calls.length).toBeGreaterThan(tickets);
  });

  it("hide/reopen stale auto-create + failed reconciliation keeps selection in sync; restart remounts", async () => {
    const { client, raw, lists, creates, restarts } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // auto-create pending
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", []))); // still empty, auto suppressed
    await act(async () => creates[0].resolve({ shell: shell("auto1", "/a") })); // stale success -> reconcile
    await act(async () => lists.get("/a")![2].reject(new Error("net down"))); // reconciliation fails
    expect(screen.getByRole("tab", { name: /auto1/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("net down");
    const tickets = raw.shellTicket.mock.calls.length;
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    await act(async () => restarts[0].resolve({ shell: shell("auto1", "/a") }));
    // visible selection must be activeIdRef too, or restart skips remount
    expect(raw.shellTicket.mock.calls.length).toBeGreaterThan(tickets);
  });

  it("A→B→A both A lists fail: confirmed A auto-creation is retained", async () => {
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", []))); // A auto-create pending
    view.rerender(drawer(client, "/b"));
    await act(async () => lists.get("/b")![0].resolve(listOk("/b", [shell("b1", "/b")]))); // B snapshot retained
    expect(screen.getByText(/b1/)).toBeTruthy();
    view.rerender(drawer(client, "/a")); // back to A, opening list pending
    await act(async () => lists.get("/a")![1].reject(new Error("a list down"))); // first A list fails
    await act(async () => creates[0].resolve({ shell: shell("autoA", "/a") })); // stale confirmed creation
    await act(async () => lists.get("/a")![2].reject(new Error("reconcile down"))); // reconciliation fails too
    expect(screen.getByRole("tab", { name: /autoA/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByText(/b1/)).toBeNull();
  });

  it("an acknowledged creation does not return after a later list omits it", async () => {
    const cwd = "/deleted-creation";
    const { client, lists, creates } = makeClient();
    const existing = shell("existing", cwd);
    const created = shell("deleted-elsewhere", cwd);
    const view = render(drawer(client, cwd));
    await act(async () => lists.get(cwd)![0].resolve(listOk(cwd, [existing])));
    fireEvent.click(screen.getByLabelText("New shell tab"));
    await act(async () => creates[0].resolve({ shell: created }));
    view.rerender(drawer(client, cwd, false)); view.rerender(drawer(client, cwd));
    await act(async () => lists.get(cwd)![1].resolve(listOk(cwd, [existing, created])));
    expect(screen.getByRole("tab", { name: /deleted-elsewhere/ })).toBeTruthy();

    view.rerender(drawer(client, cwd, false)); view.rerender(drawer(client, cwd));
    await act(async () => lists.get(cwd)![2].resolve(listOk(cwd, [existing])));
    expect(screen.queryByRole("tab", { name: /deleted-elsewhere/ })).toBeNull();
    expect(screen.getByRole("tab", { name: /existing/, selected: true })).toBeTruthy();
  });

  it("a batched kill and stale create cannot restore the killed tab even if reconciliation fails", async () => {
    const cwd = "/batched-shell-mutations";
    const { client, lists, creates, kills } = makeClient();
    const doomed = shell("doomed", cwd);
    const view = render(drawer(client, cwd));
    await act(async () => lists.get(cwd)![0].resolve(listOk(cwd, [])));
    await act(async () => creates[0].resolve({ shell: doomed }));
    fireEvent.click(screen.getByLabelText("New shell tab")); // create will be stale after reopen
    view.rerender(drawer(client, cwd, false)); view.rerender(drawer(client, cwd));
    await act(async () => lists.get(cwd)![1].reject(new Error("opening list failed")));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    await act(async () => {
      kills[0].resolve({});
      creates[1].resolve({ shell: shell("survivor", cwd) });
    });
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull();
    await act(async () => lists.get(cwd)![2].reject(new Error("reconcile failed")));
    expect(screen.getByRole("alert").textContent).toContain("reconcile failed");
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull();
    expect(screen.getByRole("tab", { name: /survivor/, selected: true })).toBeTruthy();

    // A failed list on the next instance restores only the live retained creation.
    view.rerender(drawer(client, cwd, true, cwd));
    await act(async () => lists.get(cwd)![3].reject(new Error("remount list failed")));
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull();
    expect(screen.getByRole("tab", { name: /survivor/, selected: true })).toBeTruthy();
  });

  it("keyed A→B→A remount retains a late creation when both returning A lists fail", async () => {
    const a = "/keyed-creation-a", b = "/keyed-creation-b";
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, a, true, a));
    await act(async () => lists.get(a)![0].resolve(listOk(a, []))); // A auto-create pending
    view.rerender(drawer(client, b, true, b));
    await act(async () => lists.get(b)![0].resolve(listOk(b, [shell("only-in-b", b)])));
    expect(screen.getByRole("tab", { name: /only-in-b/ })).toBeTruthy();

    view.rerender(drawer(client, a, true, a));
    await act(async () => lists.get(a)![1].reject(new Error("opening list failed")));
    expect(screen.getByRole("alert").textContent).toContain("opening list failed");
    await act(async () => creates[0].resolve({ shell: shell("late-in-a", a) }));
    await act(async () => lists.get(a)![2].reject(new Error("reconcile failed")));
    expect(screen.getByRole("tab", { name: /late-in-a/, selected: true })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /only-in-b/ })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("reconcile failed");
  });

  it("an opening list cannot drop a creation recorded during its flight by the old drawer", async () => {
    const cwd = "/keyed-creation-in-flight";
    const { client, raw, lists, creates } = makeClient();
    const view = render(drawer(client, cwd, true, "old"));
    await act(async () => lists.get(cwd)![0].resolve(listOk(cwd, []))); // old drawer auto-creates
    view.rerender(drawer(client, cwd, true, "new")); // opening list [1] pending
    await act(async () => creates[0].resolve({ shell: shell("late", cwd) })); // starts list [2]
    await act(async () => lists.get(cwd)![1].resolve(listOk(cwd, [])));
    expect(raw.createShell).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: /late/, selected: true })).toBeTruthy();

    // The reconciliation started after the create, so its omission is authoritative.
    await act(async () => lists.get(cwd)![2].resolve(listOk(cwd, [])));
    expect(screen.queryByRole("tab", { name: /late/ })).toBeNull();
  });

  it("keyed A→B→A does not duplicate an auto-create while the first POST is pending", async () => {
    const a = "/a", b = "/b";
    const { client, raw, lists, creates } = makeClient();
    const view = render(drawer(client, a, true, a));
    await act(async () => lists.get(a)![0].resolve(listOk(a, [])));
    expect(raw.createShell).toHaveBeenCalledExactlyOnceWith(a);

    view.rerender(drawer(client, b, true, b));
    await act(async () => lists.get(b)![0].resolve(listOk(b, [shell("b1", b)])));
    view.rerender(drawer(client, a, true, a));
    await act(async () => lists.get(a)![1].resolve(listOk(a, []))); // first A POST still pending
    expect(raw.createShell).toHaveBeenCalledExactlyOnceWith(a);

    const created = shell("late-a", a);
    await act(async () => creates[0].resolve({ shell: created }));
    await act(async () => lists.get(a)![2].resolve(listOk(a, [created])));
    expect(screen.getByRole("tab", { name: /late-a/, selected: true })).toBeTruthy();
  });

  it("a stale creation merges with a successful returning list queued in the same batch", async () => {
    const a = "/a", b = "/b";
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, a, true, a));
    await act(async () => lists.get(a)![0].resolve(listOk(a, []))); // old A auto-create pending
    view.rerender(drawer(client, b, true, b));
    view.rerender(drawer(client, a, true, a));
    await act(async () => {
      lists.get(a)![1].resolve(listOk(a, [shell("listed-first", a), shell("listed-second", a)]));
      creates[0].resolve({ shell: shell("late-a", a) });
    });
    expect(screen.getByRole("tab", { name: /listed-first/, selected: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /late-a/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /listed-second/ }));

    await act(async () => lists.get(a)![2].reject(new Error("reconcile failed")));
    expect(screen.getByRole("alert").textContent).toContain("reconcile failed");
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByRole("tab", { name: /listed-second/, selected: true })).toBeTruthy();
  });

  it.each(["open", "hidden"])("a kill confirmed by the old keyed drawer removes the returning pre-kill tab (%s)", async (visibility) => {
    const a = "/a", b = "/b";
    const { client, raw, lists, kills } = makeClient();
    const view = render(drawer(client, a, true, a));
    const doomed = shell("doomed", a);
    await act(async () => lists.get(a)![0].resolve(listOk(a, [doomed])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    view.rerender(drawer(client, b, true, b));
    view.rerender(drawer(client, a, true, a));
    await act(async () => lists.get(a)![1].resolve(listOk(a, [doomed])));
    expect(screen.getByRole("tab", { name: /doomed/ })).toBeTruthy();

    if (visibility === "hidden") view.rerender(drawer(client, a, false, a));
    await act(async () => kills[0].resolve({}));
    if (visibility === "hidden") view.rerender(drawer(client, a, true, a));
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull();
    await act(async () => lists.get(a)![2].reject(new Error("reconcile failed")));
    expect(screen.getByRole("alert").textContent).toContain("reconcile failed");
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull();

    view.rerender(drawer(client, b, true, b));
    view.rerender(drawer(client, a, true, a));
    await act(async () => lists.get(a)![3].resolve(listOk(a, [doomed])));
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull(); // shared kill fence
    expect(raw.createShell).not.toHaveBeenCalled(); // confirmed explicit close suppresses auto-create
  });

  it("a returning drawer's kill fences the old create response across another failed remount", async () => {
    const a = "/a", b = "/b";
    const { client, lists, creates, kills } = makeClient();
    const view = render(drawer(client, a, true, a));
    await act(async () => lists.get(a)![0].resolve(listOk(a, []))); // old A auto-create pending
    view.rerender(drawer(client, b, true, b));
    view.rerender(drawer(client, a, true, a));
    const doomed = shell("doomed", a);
    await act(async () => lists.get(a)![1].resolve(listOk(a, [doomed]))); // GET sees the shell before its POST returns
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    await act(async () => creates[0].resolve({ shell: doomed }));
    const resurfacedBeforeRemount = screen.queryByRole("tab", { name: /doomed/ });

    view.rerender(drawer(client, b, true, b));
    view.rerender(drawer(client, a, true, a));
    await act(async () => lists.get(a)!.at(-1)!.reject(new Error("remount list failed")));
    expect(screen.getByRole("alert").textContent).toContain("remount list failed");
    expect(screen.queryByRole("tab", { name: /doomed/ })).toBeNull();
    expect(resurfacedBeforeRemount).toBeNull();
  });

  it("a restart pending across keyed A→B→A refreshes the returning exited tab and stream", async () => {
    const a = "/a", b = "/b";
    const { client, raw, lists, restarts } = makeClient();
    const exited = { ...shell("a1", a), status: "exited" as const, pid: null, exitCode: 1 };
    const restarted = { ...shell("a1", a), pid: 222 };
    const view = render(drawer(client, a, true, a));
    await act(async () => lists.get(a)![0].resolve(listOk(a, [exited])));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));

    view.rerender(drawer(client, b, true, b));
    view.rerender(drawer(client, a, true, a));
    await act(async () => lists.get(a)![1].resolve(listOk(a, [exited])));
    expect(screen.getByRole("tab", { name: /a1.*exited/, selected: true })).toBeTruthy();
    const ticketsBefore = raw.shellTicket.mock.calls.length;
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    await act(async () => restarts[0].resolve({ shell: restarted }));

    expect(screen.getByRole("tab", { name: /a1/, selected: true }).getAttribute("title")).toContain("running · pid 222");
    expect(raw.shellTicket).toHaveBeenCalledTimes(ticketsBefore + 1);
    expect(raw.shellTicket).toHaveBeenLastCalledWith("a1");
    expect(raw.restartShell).toHaveBeenCalledExactlyOnceWith("a1");
    expect(lists.get(a)).toHaveLength(3);
    await act(async () => lists.get(a)![2].resolve(listOk(a, [restarted])));
  });

  it("reopening after an auto-created shell is idle-reaped auto-creates a replacement", async () => {
    const cwd = "/a";
    const { client, raw, lists, creates } = makeClient();
    const view = render(drawer(client, cwd));
    await act(async () => lists.get(cwd)![0].resolve(listOk(cwd, [])));
    const first = shell("first-auto", cwd);
    await act(async () => creates[0].resolve({ shell: first }));
    view.rerender(drawer(client, cwd, false));
    view.rerender(drawer(client, cwd));
    await act(async () => lists.get(cwd)![1].resolve(listOk(cwd, [first])));
    expect(raw.createShell).toHaveBeenCalledExactlyOnceWith(cwd);

    view.rerender(drawer(client, cwd, false));
    view.rerender(drawer(client, cwd));
    await act(async () => lists.get(cwd)![2].resolve(listOk(cwd, []))); // server reaped first
    expect(raw.createShell).toHaveBeenCalledTimes(2);
    expect(raw.createShell).toHaveBeenLastCalledWith(cwd);
    await act(async () => creates[1].resolve({ shell: shell("replacement", cwd) }));
    expect(screen.getByRole("tab", { name: /replacement/, selected: true })).toBeTruthy();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("an empty opening list does not auto-create while a manual create is pending across remount", async () => {
    const cwd = "/a";
    const { client, raw, lists, creates } = makeClient();
    const view = render(drawer(client, cwd, true, "old"));
    fireEvent.click(screen.getByLabelText("New shell tab"));
    view.rerender(drawer(client, cwd, true, "new"));
    await act(async () => {
      lists.get(cwd)![0].resolve(listOk(cwd, []));
      lists.get(cwd)![1].resolve(listOk(cwd, []));
    });
    expect(raw.createShell).toHaveBeenCalledExactlyOnceWith(cwd);

    const manual = shell("manual", cwd);
    await act(async () => creates[0].resolve({ shell: manual }));
    await act(async () => lists.get(cwd)![2].resolve(listOk(cwd, [manual])));
    expect(screen.getByRole("tab", { name: /manual/, selected: true })).toBeTruthy();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("confirmed stale manual creation survives failed reconciliation", async () => {
    const { client, lists, creates } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    fireEvent.click(screen.getByLabelText("New shell tab"));
    view.rerender(drawer(client, "/a", false)); view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", [shell("a1", "/a")])));
    await act(async () => creates[0].resolve({ shell: shell("a2", "/a") }));
    await act(async () => lists.get("/a")![2].reject(new Error("net")));
    expect(screen.getByRole("tab", { name: /a2/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /a1/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("net");
  });

  it("delayed restart response does not overwrite a newer PTY exit", async () => {
    const { client, lists, restarts } = makeClient();
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    await act(async () => {}); // stream ticket -> EventSource
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    const src = (globalThis as any).__sources.at(-1);
    await act(async () => src.onmessage({ data: JSON.stringify({ kind: "exit", exitCode: 3 }) }));
    expect(screen.getByRole("tab", { name: /a1/ }).textContent).toContain("exited");
    fireEvent.click(screen.getByRole("tab", { name: /a2/ }));
    await act(async () => restarts[0].resolve({ shell: { ...shell("a1", "/a"), pid: 222 } }));
    expect(screen.getByRole("tab", { name: /a1/ }).textContent).toContain("exited");
  });

  it("closing a non-last tab does not suppress auto-create after survivor reap", async () => {
    const { client, raw, lists, kills } = makeClient();
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    fireEvent.click(screen.getByLabelText("Close shell tab 1"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Close shell" }));
    await act(async () => kills[0].resolve({}));
    view.rerender(drawer(client, "/a", false));
    view.rerender(drawer(client, "/a", true));
    await act(async () => lists.get("/a")![1].resolve(listOk("/a", []))); // survivor idle-reaped
    expect(raw.createShell).toHaveBeenCalledTimes(1);
  });

  it("deferred clipboard paste never lands in a different shell", async () => {
    const { client, lists } = makeClient();
    const clip = deferred<string>();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: () => clip.promise } });
    render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a"), shell("a2", "/a")])));
    fireEvent.click(screen.getByLabelText("Paste into shell"));
    fireEvent.click(screen.getByRole("tab", { name: /a2/ }));
    await act(async () => clip.resolve("secret-for-a1"));
    const pasted = ((globalThis as any).__terms as any[]).flatMap((t) => t.pasted);
    expect(pasted).toEqual([]);
  });

  it("queued input batch does not dispatch after terminal disposal", async () => {
    const { client, raw, lists } = makeClient();
    const first = deferred<unknown>();
    raw.shellInput.mockImplementationOnce(() => first.promise);
    const view = render(drawer(client, "/a"));
    await act(async () => lists.get("/a")![0].resolve(listOk("/a", [shell("a1", "/a")])));
    const term = (globalThis as any).__terms.at(-1);
    const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    term.dataHandler("a"); await wait(); // first POST in flight
    term.dataHandler("b"); await wait(); // second batch queued on chain
    view.rerender(drawer(client, "/a", false)); // dispose terminal
    await act(async () => first.resolve({}));
    await wait();
    expect(raw.shellInput.mock.calls.map((c: any[]) => c[1])).toEqual(["a"]);
  });

  it("restart completion survives same-cwd client switch with failed lists", async () => {
    const a = makeClient(); const b = makeClient();
    const view = render(drawer(a.client, "/a"));
    const exited = { ...shell("a1", "/a"), status: "exited" as const, pid: null, exitCode: 1 };
    await act(async () => a.lists.get("/a")![0].resolve(listOk("/a", [exited])));
    fireEvent.click(screen.getByLabelText("Restart shell"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Restart shell" }));
    view.rerender(drawer(b.client, "/a")); // same cwd, other client
    await act(async () => b.lists.get("/a")![0].reject(new Error("b down")));
    await act(async () => a.restarts[0].resolve({ shell: { ...shell("a1", "/a"), pid: 222 } }));
    view.rerender(drawer(a.client, "/a"));
    await act(async () => a.lists.get("/a")![1].reject(new Error("a down")));
    expect(screen.getByRole("tab", { name: /a1/ }).textContent).not.toContain("exited");
  });
});
