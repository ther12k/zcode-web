import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { RightPanel } from "../RightPanel";

const cwd = "/work/project";
const list = (path: string) => `/api/files/list?dir=${encodeURIComponent(path)}`;
const file = (path: string) => `/api/files/${encodeURIComponent(path)}`;
const folder = (name: string) => ({ name, dir: true });
const entry = (name: string) => ({ name, dir: false });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const client = {} as ApiClient;
const panel = (dir = cwd, refreshKey = 0, authToken = "tok-1") => <RightPanel cwd={dir} onCollapse={() => {}} client={client} refreshKey={refreshKey} authToken={authToken} />;

function mockRequests() {
  const requests = new Map<string, { resolve: (value: Response) => void; signal: AbortSignal }[]>();
  vi.stubGlobal("fetch", vi.fn((url: string, options: RequestInit) => {
    if (url.endsWith("/capability")) return Promise.resolve(Response.json({ enabled: url === "/api/files/capability" }));
    // Intentionally don't honor abort: obsolete results can still arrive.
    return new Promise<Response>((resolve) => {
      requests.set(url, [...(requests.get(url) ?? []), { resolve, signal: options.signal! }]);
    });
  }));
  return {
    requests,
    async respond(url: string, body: unknown, status = 200, index = 0) {
      await act(async () => { requests.get(url)![index].resolve(Response.json(body, { status })); });
    },
  };
}

beforeEach(() => localStorage.setItem("zcode-right-tab", "code"));
afterEach(() => {
  cleanup();
  localStorage.removeItem("zcode-right-tab");
  vi.unstubAllGlobals();
});

async function start() {
  const api = mockRequests();
  const view = render(panel());
  await screen.findByText("Loading directory…");
  return { ...api, ...view };
}

describe("Files tab", () => {
  it("shows the entire server-ordered listing and opens a nested file with its relative path", async () => {
    const { respond } = await start();
    const files = Array.from({ length: 12 }, (_, i) => entry(`file-${i}.txt`));
    await respond(list(cwd), { entries: [folder("src #1"), ...files] });
    const rows = within(screen.getByRole("group", { name: "Directory entries" })).getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual(["src #1", ...files.map(({ name }) => name)]);

    click("Open folder: src #1");
    expect(screen.queryByText("file-11.txt")).toBeNull();
    expect(screen.getByText("Loading directory…")).toBeTruthy();
    await respond(list(`${cwd}/src #1`), { entries: [folder("lib")] });
    click("Open folder: lib");
    await respond(list(`${cwd}/src #1/lib`), { entries: [entry("100%.ts")] });
    click("100%.ts");
    expect(screen.getByText("Loading file…")).toBeTruthy();
    await respond(file(`${cwd}/src #1/lib/100%.ts`), { content: "nested source" });
    expect(screen.getByText("src #1/lib/100%.ts")).toBeTruthy();
    expect(screen.getByText("nested source")).toBeTruthy();

    const breadcrumbs = within(screen.getByRole("navigation", { name: "Project path" }));
    expect(breadcrumbs.getByText("lib").getAttribute("aria-current")).toBe("location");
    fireEvent.click(breadcrumbs.getByRole("button", { name: "src #1" }));
    expect(screen.queryByText("nested source")).toBeNull();
    await respond(list(`${cwd}/src #1`), { entries: [] }, 200, 1);
    expect(screen.getByText("This folder is empty.")).toBeTruthy();
    fireEvent.click(breadcrumbs.getByRole("button", { name: "project" }));
    await respond(list(cwd), { entries: [entry("root.txt")] }, 200, 1);
    expect(screen.getByRole("button", { name: "root.txt" })).toBeTruthy();
  });

  it("ignores obsolete list results after leaving and revisiting the same folder or refreshing", async () => {
    const { respond, rerender } = await start();
    const sub = list(`${cwd}/src`);
    await respond(list(cwd), { entries: [folder("src")] });
    click("Open folder: src");
    click("project");
    await respond(list(cwd), { entries: [folder("src")] }, 200, 1);
    click("Open folder: src");
    await respond(sub, { entries: [entry("old-visit.txt")] });
    expect(screen.getByText("Loading directory…")).toBeTruthy();
    rerender(panel(cwd, 1));
    await respond(sub, { entries: [entry("latest.txt")] }, 200, 2);
    await respond(sub, { error: "obsolete error" }, 500, 1);
    expect(screen.queryByText("old-visit.txt")).toBeNull();
    expect(screen.queryByText("obsolete error")).toBeNull();
    expect(screen.getByRole("button", { name: "latest.txt" })).toBeTruthy();
  });

  it("ignores stale reads after another file, a folder change, or a project change", async () => {
    const { requests, respond, rerender } = await start();
    await respond(list(cwd), { entries: [folder("src"), entry("a.txt"), entry("b.txt"), entry("c.txt")] });
    click("a.txt");
    click("b.txt");
    expect(requests.get(file(`${cwd}/a.txt`))![0].signal.aborted).toBe(true);
    await respond(file(`${cwd}/b.txt`), { content: "latest file" });
    await respond(file(`${cwd}/a.txt`), { error: "obsolete read error" }, 404);
    expect(screen.queryByText("obsolete read error")).toBeNull();
    expect(screen.getByText("latest file")).toBeTruthy();

    click("c.txt");
    click("Open folder: src");
    await respond(list(`${cwd}/src`), { entries: [entry("d.txt")] });
    await respond(file(`${cwd}/c.txt`), { content: "old folder payload" });
    expect(screen.queryByText("c.txt")).toBeNull();
    expect(screen.queryByText("old folder payload")).toBeNull();
    click("d.txt");
    rerender(panel(cwd, 1)); // leave both a list refresh and a read pending
    rerender(panel("/work/other", 1));
    expect(screen.queryByText("src/d.txt")).toBeNull();
    expect(screen.getByText("other").getAttribute("aria-current")).toBe("location");
    await respond(list("/work/other"), { entries: [entry("here.txt")] });
    await respond(list(`${cwd}/src`), { entries: [entry("old-project.txt")] }, 200, 1);
    await respond(file(`${cwd}/src/d.txt`), { content: "old project payload" });
    expect(screen.getByRole("button", { name: "here.txt" })).toBeTruthy();
    expect(screen.queryByText("old-project.txt")).toBeNull();
    expect(screen.queryByText("old project payload")).toBeNull();
  });

  it("refresh invalidates pending and loaded readers, preserving navigation (Astra PR71 P2)", async () => {
    const { respond, rerender } = await start();
    await respond(list(cwd), { entries: [folder("src")] });
    click("Open folder: src");
    await respond(list(`${cwd}/src`), { entries: [entry("a.txt")] });
    click("a.txt"); // read pending
    rerender(panel(cwd, 1));
    expect(screen.queryByText("src/a.txt")).toBeNull();
    await respond(list(`${cwd}/src`), { entries: [] }, 200, 1);
    await respond(file(`${cwd}/src/a.txt`), { content: "obsolete payload" });
    expect(screen.getByText("This folder is empty.")).toBeTruthy();
    expect(screen.queryByText("obsolete payload")).toBeNull();
    expect(screen.getByText("src").getAttribute("aria-current")).toBe("location");
    rerender(panel(cwd, 2));
    await respond(list(`${cwd}/src`), { entries: [entry("b.txt")] }, 200, 2);
    click("b.txt");
    await respond(file(`${cwd}/src/b.txt`), { content: "loaded payload" });
    expect(screen.getByText("loaded payload")).toBeTruthy();
    rerender(panel(cwd, 3)); // loaded reader must not survive refresh
    expect(screen.queryByText("loaded payload")).toBeNull();
    await respond(list(`${cwd}/src`), { entries: [] }, 200, 3);
    expect(screen.getByText("This folder is empty.")).toBeTruthy();
  });

  it("auth change clears pending/loaded Files state and re-probes (Dot PR71 P2)", async () => {
    const { requests, respond, rerender } = await start();
    await respond(list(cwd), { entries: [entry("a.txt")] });
    click("a.txt"); // pending read under old auth
    localStorage.setItem("zcode-web-token", "tok-2");
    rerender(panel(cwd, 0, "tok-2"));
    expect(screen.queryByText("a.txt")).toBeNull();
    await screen.findByText("Loading directory…"); // capability re-probed first
    await respond(list(cwd), { entries: [] }, 200, requests.get(list(cwd))!.length - 1);
    await respond(file(`${cwd}/a.txt`), { content: "old-auth payload" });
    expect(screen.getByText("This folder is empty.")).toBeTruthy();
    expect(screen.queryByText("old-auth payload")).toBeNull();
    localStorage.removeItem("zcode-web-token");
  });

  it("shows current request errors without misreporting an empty folder or file", async () => {
    const { respond, rerender } = await start();
    await respond(list(cwd), { error: "directory not found" }, 404);
    expect(screen.getByRole("alert").textContent).toBe("directory not found");
    expect(screen.queryByText("This folder is empty.")).toBeNull();
    rerender(panel(cwd, 1));
    await respond(list(cwd), { entries: [entry("binary"), entry("empty")] }, 200, 1);
    click("binary");
    await respond(file(`${cwd}/binary`), { error: "binary files are not served" }, 415);
    expect(screen.getByRole("alert").textContent).toBe("binary files are not served");
    click("empty");
    expect(screen.queryByRole("alert")).toBeNull();
    await respond(file(`${cwd}/empty`), { content: "" });
    expect(screen.getByText("This file is empty.")).toBeTruthy();
  });
});
