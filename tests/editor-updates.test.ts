// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { startUpdater } from "../src/lib/updater.js";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: vi.fn() }));

it("waits for playlist loading and protects unapplied edits and session templates", async () => {
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  const states: boolean[] = [];
  vi.mocked(startUpdater).mockImplementation((busy) => () => {
    states.push(busy());
  });
  vi.mocked(invoke)
    .mockResolvedValueOnce({ status: "connected", channel: { id: "test", title: "テスト" } })
    .mockResolvedValueOnce([{ id: "list", title: "リスト" }])
    .mockResolvedValueOnce({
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
    });
  await import("../src/main.js");
  const option = document.querySelector<HTMLButtonElement>("#playlist-options button")!;
  option.click();
  expect(states.at(-1)).toBe(true);
  await vi.waitFor(() => expect(states.at(-1)).toBe(false));
  for (const selector of [
    "#draft-title-0",
    "#draft-description-0",
    '#template-rows input[type="text"]',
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
});
