// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { rememberPlaylist, saveTemplate } from "../src/lib/playlist-settings.js";
import { startUpdater } from "../src/lib/updater.js";
import { installDialogMethods } from "./dialog.js";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: vi.fn() }));

installDialogMethods();
beforeEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.resetModules();
  vi.resetAllMocks();
  localStorage.clear();
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  vi.mocked(startUpdater).mockReturnValue(vi.fn());
});

it("allows a manual update check from the running version when Google is offline", async () => {
  const updater =
    await vi.importActual<typeof import("../src/lib/updater.js")>("../src/lib/updater.js");
  vi.mocked(startUpdater).mockImplementationOnce(updater.startUpdater);
  vi.mocked(getVersion).mockResolvedValueOnce("4.5.6-beta.1");
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "check_update") return null;
    throw new Error("offline");
  });
  await import("../src/main.js");

  const version = document.querySelector<HTMLButtonElement>(".gui-version button")!;
  expect(version.textContent).toBe("v4.5.6-beta.1");
  expect(version.getAttribute("aria-label")).toBe("新しいバージョンを確認 (v4.5.6-beta.1)");
  expect(version.closest("[hidden]")).toBeNull();
  expect(document.querySelector("#account-retry")?.hasAttribute("hidden")).toBe(false);
  expect(document.querySelector("dialog[open]")).toBeNull();
  version.click();
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("OK"));
  expect(document.querySelector(".gui-notice")?.textContent).toContain("最新版を使用しています");
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "check_update")).toHaveLength(2);
});

it.each([null, new Error("offline")])(
  "defers the manual notice while the Google credential dialog is open (%s)",
  async (result) => {
    const updater =
      await vi.importActual<typeof import("../src/lib/updater.js")>("../src/lib/updater.js");
    vi.mocked(startUpdater).mockImplementationOnce(updater.startUpdater);
    vi.mocked(getVersion).mockResolvedValueOnce("4.5.6");
    let checks = 0;
    let respond!: () => void;
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command !== "check_update") return { status: "disconnected" };
      if (++checks === 1) return null;
      return new Promise((resolve, reject) => {
        respond = () => (result instanceof Error ? reject(result) : resolve(result));
      });
    });
    await import("../src/main.js");
    await vi.waitFor(() =>
      expect(document.querySelector<HTMLButtonElement>("#account-button")?.disabled).toBe(false),
    );
    document.querySelector<HTMLButtonElement>(".gui-version button")!.click();
    document.querySelector<HTMLButtonElement>("#account-button")!.click();
    const focus = document.activeElement;
    respond();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector(".gui-notice[open]")).toBeNull();
    expect(document.activeElement).toBe(focus);
    document.querySelector<HTMLButtonElement>("#cancel-connect")!.click();
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("OK"));
    const notice = document.querySelector(".gui-notice[open]")!;
    expect(notice.textContent).toContain(
      result instanceof Error ? "バージョンを確認できませんでした" : "最新版を使用しています",
    );
    notice.querySelector("button")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(checks).toBe(2);
  },
);

it("keeps Google connection available if the version cannot be read", async () => {
  vi.mocked(getVersion).mockRejectedValueOnce(new Error("unavailable"));
  vi.mocked(invoke).mockResolvedValueOnce({ status: "disconnected" });
  await import("../src/main.js");

  expect(document.querySelector(".gui-version")).toBeNull();
  expect(startUpdater).toHaveBeenCalledOnce();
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
    expect(document.querySelector(".gui-version")?.textContent).toBe("v4.5.6");
    for (const selector of ["#draft-header-0", "#draft-footer-0"]) {
      const field = document.querySelector<HTMLTextAreaElement>(selector)!;
      expect(field.readOnly).toBe(true);
      field.value = "未保存";
      field.dispatchEvent(new Event("input"));
      expect(states.at(-1)).toBe(false);
    }
    for (const selector of [
      "#draft-title-0",
      "#draft-body-0",
      "#template-previousFormat",
      "#template-nextFormat",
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
