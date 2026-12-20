// Dot R2 P3: ChatPanel same-cwd session switch A -> B with delayed/failed
// session loads — session A's todos (chip + expanded list) must never leak
// into session B, however the loads interleave.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPanel } from "../ChatPanel";
import type { ApiClient, SessionDetail, TodoItem } from "../../api/client";

const CWD = "/work/proj";

function detail(sessionId: string, todos: TodoItem[]): SessionDetail {
  return {
    session: { id: sessionId, title: sessionId, directory: CWD, subagents: [] },
    transcript: [],
    total: 0,
    hasMore: false,
    todos,
  } as unknown as SessionDetail;
}

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Mock client whose full session loads (limit>1) are test-controlled;
 *  the limit=1 subagent probe resolves immediately with no subagents. */
function mockClient() {
  const loads = new Map<string, Deferred<SessionDetail>[]>();
  const client = {
    models: vi.fn(async () => ({ models: [] })),
    commands: vi.fn(async () => ({ commands: [] })),
    sessionQueue: vi.fn(async () => ({ queue: [], failedQueue: [] })),
    session: vi.fn((id: string, limit = 5) => {
      if (limit === 1) return Promise.resolve(detail(id, []));
      const d = deferred<SessionDetail>();
      loads.set(id, [...(loads.get(id) ?? []), d]);
      return d.promise;
    }),
  };
  return { client: client as unknown as ApiClient, loads };
}

function panel(client: ApiClient, sessionId: string, onNotify = vi.fn()) {
  return (
    <ChatPanel
      client={client}
      cwd={CWD}
      sessionId={sessionId}
      modes={["default"]}
      defaultMode="default"
      onNotify={onNotify}
    />
  );
}

const todosA: TodoItem[] = [{ content: "alpha-task", status: "in_progress", priority: "high" }];
const todosB: TodoItem[] = [{ content: "bravo-task", status: "pending", priority: "low" }];

beforeEach(() => {
  // git-status poll: clean tree, chip stays hidden
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ entries: [], stats: null }), { status: 200 })));
  // jsdom gaps ChatPanel touches on mount
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ChatPanel same-cwd session switch (Dot R2 P3)", () => {
  it("delayed A load never leaks into B; B todos show, expanded state resets", async () => {
    const { client, loads } = mockClient();
    const { rerender } = render(panel(client, "sess-a"));
    // A's full load is still in flight when the user switches to B (same cwd)
    rerender(panel(client, "sess-b"));
    expect(screen.queryByText("alpha-task")).toBeNull();

    // B resolves first and its chip renders
    await act(async () => { loads.get("sess-b")![0].resolve(detail("sess-b", todosB)); });
    expect(screen.getByText("Pending 0/1")).toBeTruthy();

    // A's delayed response lands afterwards — it must not overwrite B
    await act(async () => { loads.get("sess-a")![0].resolve(detail("sess-a", todosA)); });
    expect(screen.queryByText("alpha-task")).toBeNull();
    expect(screen.queryByText("In progress 0/1")).toBeNull();
    expect(screen.getByText("Pending 0/1")).toBeTruthy();

    // expanding shows B's list only
    fireEvent.click(screen.getByText("Pending 0/1"));
    expect(screen.getByText("bravo-task")).toBeTruthy();
    expect(screen.queryByText("alpha-task")).toBeNull();
  });

  it("switch after A rendered: chip clears immediately, failed B load shows no A todos", async () => {
    const { client, loads } = mockClient();
    const onNotify = vi.fn();
    const { rerender } = render(panel(client, "sess-a", onNotify));
    await act(async () => { loads.get("sess-a")![0].resolve(detail("sess-a", todosA)); });
    fireEvent.click(screen.getByText("In progress 0/1"));
    expect(screen.getByText("alpha-task")).toBeTruthy();

    // switch to B (same cwd): A's chip + expanded list clear before B loads
    rerender(panel(client, "sess-b", onNotify));
    expect(screen.queryByText("alpha-task")).toBeNull();
    expect(screen.queryByText("In progress 0/1")).toBeNull();

    // B's load fails: still nothing from A, error is surfaced
    await act(async () => { loads.get("sess-b")![0].reject(new Error("boom")); });
    expect(screen.queryByText("alpha-task")).toBeNull();
    expect(screen.queryByText("In progress 0/1")).toBeNull();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("boom"), "error");
  });
});
