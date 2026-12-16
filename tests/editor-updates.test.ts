// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { rememberPlaylist, saveTemplate } from "../src/lib/playlist-settings.js";
import { startUpdater } from "../src/lib/updater.js";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  vi.mocked(startUpdater).mockReturnValue(vi.fn());
});

it("shows the running version without a playlist when Google is offline", async () => {
  vi.mocked(getVersion).mockResolvedValueOnce("4.5.6-beta.1");
  vi.mocked(invoke).mockRejectedValueOnce(new Error("offline"));
  await import("../src/main.js");

  const version = document.querySelector("#app-version");
  expect(version?.textContent).toBe("バージョン 4.5.6-beta.1");
  expect(version?.closest("[hidden]")).toBeNull();
  expect(document.querySelector("#account-retry")?.hasAttribute("hidden")).toBe(false);
});

it("keeps Google connection available if the version cannot be read", async () => {
  vi.mocked(getVersion).mockRejectedValueOnce(new Error("unavailable"));
  vi.mocked(invoke).mockResolvedValueOnce({ status: "disconnected" });
  await import("../src/main.js");

  expect(document.querySelector("#app-version")?.textContent).toBe("");
  expect(document.querySelector<HTMLButtonElement>("#account-button")?.disabled).toBe(false);
});

it.each(["manual", "restored"])(
  "protects loading and new edits on a %s selection",
  async (mode) => {
    if (mode === "restored") {
      rememberPlaylist("test", "list");
      saveTemplate("test", "list", { header: "保存したヘッダー", footer: "" });
    }
    vi.mocked(getVersion).mockResolvedValueOnce("4.5.6");
    const states: boolean[] = [];
    vi.mocked(startUpdater).mockImplementation((busy) => () => {
      states.push(busy());
    });
    let finishLoading!: () => void;
    const loading = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    vi.mocked(invoke)
      .mockResolvedValueOnce({ status: "connected", channel: { id: "test", title: "テスト" } })
      .mockResolvedValueOnce([{ id: "list", title: "リスト" }])
      .mockImplementationOnce(async () => {
        await loading;
        return {
          id: "list",
          items: [
            {
              entryId: "entry",
              videoId: "video",
              metadata: { title: "タイトル", description: "概要欄" },
              privacy: "public",
              live: "video",
              unavailableReason: null,
            },
          ],
        };
      });
    await import("../src/main.js");
    if (mode === "manual")
      document.querySelector<HTMLButtonElement>("#playlist-options button")!.click();
    expect(invoke).toHaveBeenLastCalledWith("load_playlist", { playlistId: "list" });
    expect(states.at(-1)).toBe(true);
    expect(document.querySelector<HTMLTextAreaElement>("#template-header")!.value).toContain(
      "{{PREV}}",
    );
    finishLoading();
    await vi.waitFor(() => expect(states.at(-1)).toBe(false));
    if (mode === "restored")
      expect(document.querySelector<HTMLTextAreaElement>("#template-header")!.value).toBe(
        "保存したヘッダー",
      );
    expect(document.querySelector("#app-version")?.textContent).toBe("バージョン 4.5.6");
    for (const selector of [
      "#draft-title-0",
      "#draft-description-0",
      "#template-header",
      "#template-footer",
    ]) {
      const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
      const original = field.value;
      field.value = "未保存";
      field.dispatchEvent(new Event("input"));
      expect(states.at(-1)).toBe(true);
      field.value = original;
      field.dispatchEvent(new Event("input"));
      expect(states.at(-1)).toBe(false);
    }
    expect(startUpdater).toHaveBeenCalledOnce();
  },
);
