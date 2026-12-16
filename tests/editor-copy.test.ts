// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: () => vi.fn() }));

const ipc = vi.mocked(invoke);
const linkButton = 'button[aria-label="動画リンクをコピー"]';
const descriptionButton = 'button[aria-label="概要欄をコピー"]';

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  ipc
    .mockReset()
    .mockResolvedValue(undefined)
    .mockResolvedValueOnce({ status: "connected", channel: { id: "test", title: "テスト" } })
    .mockResolvedValueOnce([{ id: "list", title: "リスト" }])
    .mockResolvedValueOnce({
      id: "list",
      items: ["first_ID-01", "secondID-02", null].map((videoId, index) => ({
        entryId: String(index),
        videoId,
        metadata: { title: "タイトル", description: "概要欄" },
        privacy: "public",
        live: "video",
        unavailableReason: videoId ? null : "ID なし",
      })),
    });
  await import("../src/main.js");
  document.querySelector<HTMLButtonElement>("#playlist-options button")!.click();
  await nextTurn();
  ipc.mockClear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("copies only the selected video URL and leaves metadata and edit status alone", async () => {
  const rows = document.querySelectorAll("#playlist-items article");
  const first = rows[0]!.querySelector<HTMLButtonElement>(linkButton)!;
  const second = rows[1]!.querySelector<HTMLButtonElement>(linkButton)!;
  expect(rows[2]!.querySelector(linkButton)).toBeNull();
  const draft = rows[1]!.querySelector("textarea")!;
  draft.value = "未保存の下書き";
  draft.dispatchEvent(new Event("input"));
  first.focus();
  expect(document.activeElement).toBe(first);
  first.click();
  await nextTurn();
  expect(first.classList.contains("copied")).toBe(true);
  expect(second.classList.contains("copied")).toBe(false);
  expect(second.querySelector(".copy-tooltip")?.textContent).toBe("動画リンクをコピー");
  second.click();
  await nextTurn();
  expect(first.classList.contains("copied")).toBe(false);
  expect(first.querySelector(".copy-tooltip")?.textContent).toBe("動画リンクをコピー");
  expect(second.classList.contains("copied")).toBe(true);
  expect(ipc.mock.calls).toEqual([
    ["copy_text", { text: "https://youtu.be/first_ID-01" }],
    ["copy_text", { text: "https://youtu.be/secondID-02" }],
  ]);
  expect(rows[0]!.querySelector("input")?.value).toBe("タイトル");
  expect(rows[0]!.querySelector("textarea")?.value).toBe("概要欄");
  expect(rows[0]!.querySelector(".item-state")?.textContent).toBe("変更なし");
  expect(draft.value).toBe("未保存の下書き");
  expect(rows[1]!.querySelector(".item-state")?.textContent).toBe("未適用");
});

it("ignores a late success after copying another row failed", async () => {
  const buttons = document.querySelectorAll<HTMLButtonElement>(linkButton);
  let finishFirst!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  ipc.mockReturnValueOnce(pending).mockRejectedValueOnce(new Error("clipboard unavailable"));
  buttons[0]!.click();
  buttons[1]!.click();
  await nextTurn();
  finishFirst();
  await nextTurn();
  expect(document.querySelector(".copied")).toBeNull();
  expect(buttons[0]!.querySelector(".copy-tooltip")?.textContent).toBe("動画リンクをコピー");
  expect(buttons[1]!.querySelector(".copy-tooltip")?.textContent).toBe(
    "リンクをコピーできませんでした",
  );
});

it.each([
  [linkButton, "動画リンクをコピー", "リンク"],
  [descriptionButton, "概要欄をコピー", "概要欄"],
])(
  "restores %s after success and never shows a check for failure",
  async (selector, label, target) => {
    const button = document.querySelector<HTMLButtonElement>(selector)!;
    const tooltip = () => button.querySelector(".copy-tooltip")?.textContent;
    expect(tooltip()).toBe(label);
    button.click();
    await nextTurn();
    expect(button.classList.contains("copied")).toBe(true);
    expect(tooltip()).toBe(`${target}をコピーしました`);
    vi.advanceTimersByTime(2000);
    expect(button.classList.contains("copied")).toBe(false);
    expect(tooltip()).toBe(label);

    ipc.mockRejectedValueOnce(new Error("clipboard unavailable"));
    button.click();
    await nextTurn();
    expect(button.classList.contains("copied")).toBe(false);
    expect(tooltip()).toBe(`${target}をコピーできませんでした`);
    vi.advanceTimersByTime(2000);
    expect(tooltip()).toBe(label);
  },
);

it("copies the full generated description and blocks copies with warnings or no content", () => {
  const copy = () => document.querySelector<HTMLButtonElement>(descriptionButton)!;
  const text = "前の動画：https://youtu.be/secondID-02\n次の動画：********";
  expect(document.querySelector("#new-item .original")?.textContent).toBe(text);
  copy().click();
  expect(ipc).toHaveBeenCalledWith("copy_text", { text });

  const field = document.querySelector<HTMLInputElement>('#template-rows input[type="text"]')!;
  field.value = "見出しのない行";
  field.dispatchEvent(new Event("input"));
  expect(document.querySelector("#new-item .block-message")).not.toBeNull();
  expect(copy().disabled).toBe(true);
  copy().click();
  for (const check of document.querySelectorAll<HTMLInputElement>(
    '#template-rows input[type="checkbox"]',
  )) {
    check.click();
  }
  expect(document.querySelector("#new-item .original")?.textContent).toBe("（空欄）");
  expect(copy().disabled).toBe(true);
  copy().click();
  expect(ipc).toHaveBeenCalledOnce();
});
