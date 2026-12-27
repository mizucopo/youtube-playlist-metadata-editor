// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { installDialogMethods } from "./dialog.js";
import {
  defaultTemplate,
  lastPlaylistId,
  readFinalVideo,
  readTemplate,
  rememberPlaylist,
  saveFinalVideo,
  saveTemplate,
} from "../src/lib/playlist-settings.js";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: () => vi.fn() }));

installDialogMethods();
const ipc = vi.mocked(invoke);
const connected = { status: "connected", channel: { id: "mine", title: "チャンネル" } };
const custom = { header: "冒頭", footer: "末尾" };
const choice = { id: "A", title: "リスト" };

beforeEach(() => {
  vi.resetModules();
  ipc.mockReset();
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  localStorage.clear();
  rememberPlaylist("mine", "A");
  saveTemplate("mine", "A", custom);
  saveFinalVideo("mine", "A", "final-a");
  localStorage.setItem("final-video:unknown", "legacy");
});

function expectUnselected() {
  expect(document.querySelector('#playlist-options button[aria-current="true"]')).toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>("#template-header")!.value).toBe(
    defaultTemplate.header,
  );
  expect(lastPlaylistId("mine")).toBe("A");
  expect(readTemplate("mine", "A")).toEqual(custom);
  expect(readFinalVideo("mine", "A")).toBe("final-a");
  expect(readFinalVideo("mine", "unknown")).toBeNull();
  expect(localStorage.getItem("final-video:unknown")).toBe("legacy");
}

it.each(["disconnected", "reauthorize", "retry"])("keeps settings on %s", async (status) => {
  localStorage.setItem("saved-google-connection", "1");
  ipc.mockResolvedValueOnce({ status });
  await import("../src/main.js");
  expect(ipc.mock.calls).toEqual([["restore_google"]]);
  expectUnselected();
});

it("restores the last playlist's final video on startup even if it is no longer listed", async () => {
  saveFinalVideo("other", "A", "other-final");
  ipc
    .mockResolvedValueOnce(connected)
    .mockResolvedValueOnce([choice])
    .mockResolvedValueOnce({ id: "A", items: [] });
  await import("../src/main.js");
  await nextTurn();
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("final-a");
});

it("keeps settings without checking deletion if pagination fails", async () => {
  ipc.mockResolvedValueOnce(connected).mockRejectedValueOnce("page error");
  await import("../src/main.js");
  expect(ipc.mock.calls).toEqual([["restore_google"], ["list_owned_playlists"]]);
  expectUnselected();
  expect(document.querySelector<HTMLElement>("#playlist-retry")!.hidden).toBe(false);
});

it("waits for access and falls back to the picker if loading the previous playlist fails", async () => {
  ipc
    .mockResolvedValueOnce(connected)
    .mockResolvedValueOnce([choice])
    .mockRejectedValueOnce("offline");
  await import("../src/main.js");
  await nextTurn();
  expect(ipc).toHaveBeenLastCalledWith("load_playlist", { playlistId: "A" });
  expectUnselected();
  expect(document.querySelector<HTMLFieldSetElement>("#playlist-picker")!.disabled).toBe(false);
  ipc.mockResolvedValueOnce({ id: "A", items: [] });
  document.querySelector<HTMLButtonElement>("#playlist-options button")!.click();
  await nextTurn();
  expect(document.querySelector<HTMLTextAreaElement>("#template-header")!.value).toBe(
    custom.header,
  );
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("final-a");
});

it.each(["unknown", "offline"])(
  "keeps a missing playlist when %s and ignores filtering",
  async (status) => {
    saveTemplate("mine", "B", custom);
    saveTemplate("other", "D", custom);
    saveFinalVideo("mine", "B", "final-b");
    saveFinalVideo("other", "E", "final-e");
    ipc.mockResolvedValueOnce(connected).mockResolvedValueOnce([{ ...choice, id: "B" }]);
    if (status === "unknown") ipc.mockResolvedValueOnce(false);
    else ipc.mockRejectedValueOnce("offline");
    await import("../src/main.js");
    await nextTurn();
    const search = document.querySelector<HTMLInputElement>("#playlist-search")!;
    search.value = "一致しない名前";
    search.dispatchEvent(new Event("input"));
    expect(document.querySelector("#playlist-options button")).toBeNull();
    expectUnselected();
    expect(readTemplate("mine", "B")).toEqual(custom);
    expect(readFinalVideo("mine", "B")).toBe("final-b");
    expect(ipc.mock.calls.slice(2)).toEqual([
      ["confirm_playlist_deleted", { channelId: "mine", playlistId: "A" }],
    ]);
  },
);

it("ignores deletion checks that complete after disconnect", async () => {
  let confirm!: (deleted: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    confirm = resolve;
  });
  ipc
    .mockResolvedValueOnce(connected)
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(undefined);
  await import("../src/main.js");
  document.querySelector<HTMLButtonElement>("#account-button")!.click();
  const revoke = document.querySelector<HTMLButtonElement>(".gui-confirm .gui-danger")!;
  expect(revoke.textContent).toBe("許可を取り消す");
  revoke.click();
  await nextTurn();
  expect(ipc).toHaveBeenLastCalledWith("disconnect_google");
  confirm(true);
  await nextTurn();
  expectUnselected();
});

it("removes a confirmed deletion without clearing a newer selection", async () => {
  saveFinalVideo("mine", "B", "final-b");
  saveFinalVideo("other", "A", "other-final");
  let confirm!: (deleted: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    confirm = resolve;
  });
  ipc
    .mockResolvedValueOnce(connected)
    .mockResolvedValueOnce([{ ...choice, id: "B" }])
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ id: "B", items: [] });
  await import("../src/main.js");
  expectUnselected();
  document.querySelector<HTMLButtonElement>("#playlist-options button")!.click();
  await nextTurn();
  confirm(true);
  await nextTurn();
  expect(lastPlaylistId("mine")).toBe("B");
  expect(readTemplate("mine", "A")).toEqual(defaultTemplate);
  expect(readFinalVideo("mine", "A")).toBeNull();
  expect(readFinalVideo("other", "A")).toBe("other-final");
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("final-b");
});
