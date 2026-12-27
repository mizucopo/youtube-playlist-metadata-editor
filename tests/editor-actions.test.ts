// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { installDialogMethods } from "./dialog.js";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: () => vi.fn() }));

installDialogMethods();
const ipc = vi.mocked(invoke);
const original = { title: "動画1", description: "本文1" };
const latest = { title: "Studioのタイトル", description: "Studioの概要欄" };
const refreshed = { metadata: latest, privacy: "private", live: "upcoming" };
const templateAction = "この動画にテンプレートを反映";
const refreshAction = "YouTubeから最新情報を取得";
const field = (id: string) =>
  document.querySelector<HTMLInputElement | HTMLTextAreaElement>("#" + id)!;
const sections = (index: number) =>
  Array.from(row(index).querySelectorAll("textarea"), (el) => el.value);
const description = (index: number) => sections(index).filter(Boolean).join("\n");
const row = (index: number) => document.querySelectorAll("#playlist-items article")[index]!;
const icon = (index: number, label: string) =>
  row(index).querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const apply = () => row(0).querySelector<HTMLButtonElement>(".item-actions button:last-child")!;
const generate = () => document.querySelector<HTMLButtonElement>("#generate-button")!.click();
const choose = (index: number) =>
  document.querySelectorAll<HTMLButtonElement>("#playlist-options button")[index]!.click();
const template = () => [field("template-header").value, field("template-footer").value];
const defaults = ["前の動画：{{PREV}}\n次の動画：{{NEXT}}", ""];
const dialog = () => document.querySelector<HTMLDialogElement>("dialog.gui-confirm[open]");

function edit(id: string, value: string) {
  field(id).value = value;
  field(id).dispatchEvent(new Event("input"));
}

function selectFinalVideo(value: string) {
  const select = document.querySelector<HTMLSelectElement>("#final-video")!;
  select.value = value;
  select.dispatchEvent(new Event("change"));
}

function expectCurrentPlaylist(id: string) {
  const current = document.querySelectorAll('#playlist-options button[aria-current="true"]');
  expect(current).toHaveLength(1);
  expect(current[0]!.textContent).toContain(id);
}

function checkDialog(title: string, action: string) {
  const modal = dialog()!;
  expect(modal.querySelector("h2")?.textContent).toBe(title);
  const [cancel, confirm] = modal.querySelectorAll("button");
  expect(cancel?.textContent).toBe("キャンセル");
  expect(document.activeElement).toBe(cancel);
  expect(confirm?.textContent).toBe(action);
}

async function respond(action: "cancel" | "Esc" | "confirm") {
  const modal = dialog()!;
  if (action === "Esc") {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    modal.querySelector("button")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  } else {
    modal.querySelectorAll("button")[action === "cancel" ? 0 : 1]!.click();
  }
  await nextTurn();
}

function playlist(id: string) {
  return {
    id,
    items: ["a", "b", "c", null].map((videoId, i) => ({
      entryId: String(i),
      videoId,
      privacy: "public",
      live: "video",
      unavailableReason: videoId ? null : "取得不可",
      metadata: { title: `動画${i + 1}`, description: `本文${i + 1}` },
    })),
  };
}

async function startEditor(channelId = "test", firstPlaylist = "list") {
  window.dispatchEvent(new Event("pagehide"));
  vi.resetModules();
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  ipc
    .mockReset()
    .mockResolvedValueOnce({ status: "connected", channel: { id: channelId, title: "テスト" } })
    .mockResolvedValueOnce([
      { id: "list", title: "リスト" },
      { id: "other", title: "リスト" },
    ])
    .mockResolvedValueOnce(playlist(firstPlaylist));
  await import("../src/main.js");
  await nextTurn();
}

beforeEach(async () => {
  localStorage.clear();
  await startEditor();
  choose(0);
  await nextTurn();
  ipc.mockClear();
});

it("restores each same-name playlist's own template without generating or applying drafts", async () => {
  edit("template-header", "冒頭 {{次の動画}}");
  edit("template-footer", "末尾");
  ipc.mockResolvedValueOnce(playlist("other"));
  choose(1);
  await nextTurn();
  expect(template()).toEqual(defaults);
  edit("template-header", "");
  edit("draft-body-0", "未適用");

  await startEditor("test", "other");
  expect(ipc.mock.calls).toEqual([
    ["restore_google"],
    ["list_owned_playlists"],
    ["load_playlist", { playlistId: "other" }],
  ]);
  expect(template()).toEqual(["", ""]);
  expect(description(0)).toBe(original.description);

  ipc.mockResolvedValueOnce(playlist("list"));
  choose(0);
  await nextTurn();
  expect(template()).toEqual(["冒頭 {{NEXT}}", "末尾"]);
  await startEditor();
  expect(ipc).toHaveBeenLastCalledWith("load_playlist", { playlistId: "list" });
  expect(template()).toEqual(["冒頭 {{NEXT}}", "末尾"]);
  expect(description(0)).toBe(original.description);
  expect(apply().disabled).toBe(true);
  generate();
  expect(description(0)).toBe("冒頭 https://youtu.be/b\n本文1\n末尾");
});

it("keeps selections and templates separate across channels with the same name", async () => {
  edit("template-header", "元のチャンネル");
  await startEditor("another-channel");
  expect(ipc.mock.calls).toEqual([["restore_google"], ["list_owned_playlists"]]);
  choose(0);
  await nextTurn();
  expect(template()).toEqual(defaults);
  edit("template-header", "別のチャンネル");
  await startEditor();
  expect(template()).toEqual(["元のチャンネル", ""]);
});

it("restores the final video per playlist and regenerates links when cleared", async () => {
  selectFinalVideo("b");
  ipc.mockResolvedValueOnce(playlist("other"));
  choose(1);
  await nextTurn();
  expect(document.querySelector("#new-item article")).not.toBeNull();
  selectFinalVideo("a");
  ipc.mockResolvedValueOnce(playlist("list"));
  choose(0);
  await nextTurn();
  await startEditor();
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("b");
  expect(document.querySelector("#new-item article")).toBeNull();
  expect(description(1)).toBe("本文2");
  generate();
  expect(description(1)).toBe("前の動画：https://youtu.be/a\n本文2");
  selectFinalVideo("");
  expect(row(1).textContent).toContain("再作成");
  expect(document.querySelector("#new-item article")).not.toBeNull();
  generate();
  expect(description(1)).toBe("前の動画：https://youtu.be/a\n次の動画：https://youtu.be/c\n本文2");
  await startEditor();
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("");
});

it("uses a failed final video edit for drafts and restores the last successful save", async () => {
  selectFinalVideo("a");
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  selectFinalVideo("b");
  write.mockRestore();
  expect(document.querySelector("#notice")?.textContent).toContain("最終回の設定を保存できません");
  generate();
  expect(description(1)).toBe("前の動画：https://youtu.be/a\n本文2");
  await startEditor();
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("a");
});

it("keeps the owned final video usable if migration runs out of space, until explicitly cleared", async () => {
  localStorage.setItem("final-video:list", "b");
  const set = Storage.prototype.setItem;
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    if (value === "b") throw new DOMException("full", "QuotaExceededError");
    set.call(localStorage, key, value);
  });
  await startEditor();
  write.mockRestore();
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("b");
  expect(document.querySelector("#notice")?.textContent).toContain("移行できません");
  expect(localStorage.getItem("final-video:list")).toBe("b");
  selectFinalVideo("");
  await startEditor();
  expect(document.querySelector<HTMLSelectElement>("#final-video")!.value).toBe("");
});

it("warns on a failed save and protects edits until a later input succeeds", async () => {
  edit("template-header", "A");
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  edit("template-footer", "未保存");
  write.mockRestore();
  const warning = document.querySelector<HTMLElement>("#template-error")!;
  expect(warning.hidden).toBe(false);
  expect(warning.textContent).toContain("保存できませんでした");
  choose(1);
  checkDialog("プレイリストを切り替える", "切り替える");
  await respond("Esc");
  expect(template()).toEqual(["A", "未保存"]);
  edit("template-footer", "再編集");
  expect(warning.hidden).toBe(true);
  await startEditor();
  expect(template()).toEqual(["A", "再編集"]);
});

it("can edit B after remembering the switch fails without overwriting A", async () => {
  edit("template-header", "A");
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new Error("full");
  });
  ipc.mockResolvedValueOnce(playlist("other"));
  choose(1);
  await nextTurn();
  write.mockRestore();
  expect(document.querySelector("#notice")?.textContent).toContain("保存できませんでした");
  edit("template-header", "B");
  await startEditor();
  expect(template()).toEqual(["A", ""]);
  ipc.mockResolvedValueOnce(playlist("other"));
  choose(1);
  await nextTurn();
  expect(template()).toEqual(["B", ""]);
});

it("preserves the selection, drafts and both templates on Esc and a failed switch", async () => {
  ipc.mockResolvedValueOnce(playlist("other")).mockResolvedValueOnce(playlist("list"));
  expectCurrentPlaylist("list");
  expect(document.querySelector("#playlist-picker")?.textContent).not.toContain("選択中");
  choose(1);
  await nextTurn();
  expectCurrentPlaylist("other");
  edit("template-header", "B");
  choose(0);
  await nextTurn();
  expectCurrentPlaylist("list");
  edit("template-header", "A");
  edit("draft-body-0", "編集中");
  ipc.mockClear();
  choose(1);
  checkDialog("プレイリストを切り替える", "切り替える");
  await respond("Esc");
  expect(ipc).not.toHaveBeenCalled();
  expectCurrentPlaylist("list");
  expect(template()).toEqual(["A", ""]);
  expect(description(0)).toBe("編集中");

  ipc.mockRejectedValueOnce("取得エラー");
  choose(1);
  await respond("confirm");
  expect(document.querySelector("#notice")?.textContent).toContain("取得エラー");
  expectCurrentPlaylist("list");
  expect(template()).toEqual(["A", ""]);
  expect(description(0)).toBe("編集中");
  edit("template-footer", "続き");
  await startEditor();
  expect(ipc).toHaveBeenLastCalledWith("load_playlist", { playlistId: "list" });
  expect(template()).toEqual(["A", "続き"]);
  ipc.mockResolvedValueOnce(playlist("other"));
  choose(1);
  await nextTurn();
  expect(template()).toEqual(["B", ""]);
});

it("opens only the selected video and provides the five icons in order", async () => {
  expect(
    Array.from(row(1).querySelectorAll("header button"), (el) => el.getAttribute("aria-label")),
  ).toEqual([
    "動画リンクをコピー",
    "動画を開く",
    "YouTube Studioで編集",
    templateAction,
    refreshAction,
  ]);
  expect(row(3).querySelector("header button:enabled")).toBeNull();
  icon(0, "動画を開く").click();
  await nextTurn();
  icon(1, "YouTube Studioで編集").click();
  await nextTurn();
  expect(ipc.mock.calls).toEqual([
    ["open_video", { videoId: "a", studio: false }],
    ["open_video", { videoId: "b", studio: true }],
  ]);
});

it("converts legacy variables and reuses the original body for a single row", async () => {
  edit("template-header", "冒頭 {{次の動画}}");
  edit("template-footer", "末尾\n{{前の動画}}");
  expect(field("template-footer").value).toBe("末尾\n{{PREV}}");
  edit("draft-title-1", "タイトルのみ");
  icon(1, templateAction).click();
  icon(1, templateAction).click();
  expect(description(1)).toBe("冒頭 https://youtu.be/c\n本文2\n末尾\nhttps://youtu.be/a");
  edit("draft-body-1", "追記");
  icon(1, templateAction).click();
  checkDialog("概要欄の下書きを上書きしますか？", "テンプレートを反映");
  await respond("Esc");
  expect(sections(1)).toEqual(["冒頭 https://youtu.be/c", "追記", "末尾\nhttps://youtu.be/a"]);
  icon(1, templateAction).click();
  await respond("confirm");
  expect(field("draft-title-1").value).toBe("タイトルのみ");
  expect(description(1)).toContain("本文2");
  expect(description(0)).toBe("本文1");
  expect(description(2)).toBe("本文3");
  expect(ipc).not.toHaveBeenCalled();
});

it.each(["Esc", "cancel"] as const)(
  "plans all drafts before replacing manual descriptions, including %s",
  async (action) => {
    edit("template-header", "先頭");
    edit("draft-title-0", "タイトルのみ");
    edit("draft-body-1", "手編集");
    edit("draft-body-2", "先頭\n本文3");
    generate();
    checkDialog("下書きを上書きしますか？", "上書きして作成");
    expect(dialog()?.textContent).toMatch(/1\s*件/u);
    await respond(action);
    expect([0, 1, 2].map(description)).toEqual(["本文1", "手編集", "先頭\n本文3"]);
    generate();
    await respond("confirm");
    expect([0, 1, 2].map(description)).toEqual(["先頭\n本文1", "先頭\n本文2", "先頭\n本文3"]);
    expect(field("draft-title-0").value).toBe("タイトルのみ");
    edit("template-header", "新しい先頭");
    generate();
    expect(dialog()).toBeNull();
    expect(description(1)).toBe("新しい先頭\n本文2");
    expect(ipc).not.toHaveBeenCalled();
  },
);

it("keeps the header and footer selectable and read-only, updating them only on request", () => {
  for (const id of ["template-header", "template-footer", "draft-body-0"]) {
    expect(field(id).readOnly).toBe(false);
    expect(field(id).matches(":enabled")).toBe(true);
  }
  edit("template-header", "冒頭");
  edit("template-footer", "末尾");
  expect(sections(0)).toEqual(["", "本文1", ""]);
  expect(apply().disabled).toBe(true);
  icon(0, templateAction).click();
  expect(sections(0)).toEqual(["冒頭", "本文1", "末尾"]);
  for (const key of ["header", "footer"]) {
    const section = field(`draft-${key}-0`);
    expect(section.readOnly).toBe(true);
    expect(section.matches(":enabled")).toBe(true);
    expect(section.labels?.[0]?.textContent).toContain("読み取り専用");
    section.focus();
    expect(document.activeElement).toBe(section);
    section.select();
    expect([section.selectionStart, section.selectionEnd]).toEqual([0, section.value.length]);
  }
  expect(field("draft-body-0").labels?.[0]?.textContent).toBe("ボディ");
  edit("template-header", "新しい冒頭");
  edit("template-footer", "新しい末尾");
  expect(sections(0)).toEqual(["冒頭", "本文1", "末尾"]);
  icon(0, templateAction).click();
  expect(sections(0)).toEqual(["新しい冒頭", "本文1", "新しい末尾"]);
  expect(sections(1)).toEqual(["", "本文2", ""]);
  expect(ipc).not.toHaveBeenCalled();
});

it("blocks an oversized UTF-8 description until it is corrected", () => {
  edit("template-header", "あ".repeat(1665));
  generate();
  expect(row(0).textContent).toContain("5,000");
  expect(apply().disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>("#apply-all-button")!.disabled).toBe(true);
  edit("draft-body-0", "あa");
  expect(apply().disabled).toBe(false);
});

it("refreshes one video once, keeping other drafts and recomputing links", async () => {
  edit("draft-body-1", "他の動画");
  ipc.mockResolvedValueOnce(refreshed);
  const refresh = icon(0, refreshAction);
  refresh.click();
  refresh.click();
  await nextTurn();
  expect(dialog()).toBeNull();
  expect(ipc.mock.calls).toEqual([["refresh_video", { videoId: "a" }]]);
  expect(description(0)).toBe(latest.description);
  expect(field("draft-title-0").value).toBe(latest.title);
  expect(row(0).textContent).toContain("非公開");
  expect(row(0).textContent).toContain("配信予定");
  expect(description(1)).toBe("他の動画");
  icon(1, templateAction).click();
  await respond("confirm");
  expect(description(1)).not.toContain("youtu.be/a");
});

it.each(["Esc", "cancel"] as const)(
  "keeps drafts on %s or a read error, replacing them only after confirmation",
  async (action) => {
    edit("draft-title-0", "手編集");
    ipc.mockResolvedValue(refreshed);
    icon(0, refreshAction).click();
    await nextTurn();
    checkDialog("下書きを置き換えますか？", "置き換えて更新");
    await respond(action);
    expect(field("draft-title-0").value).toBe("手編集");
    expect(description(0)).toBe(original.description);
    ipc.mockRejectedValueOnce(new Error("取得エラー"));
    icon(0, refreshAction).click();
    await nextTurn();
    expect(document.body.textContent).toContain("取得エラー");
    expect(field("draft-title-0").value).toBe("手編集");
    expect(row(0).querySelector("h3")?.textContent).toBe(original.title);
    icon(0, refreshAction).click();
    await nextTurn();
    await respond("confirm");
    expect(field("draft-title-0").value).toBe(latest.title);
    expect(description(0)).toBe(latest.description);
    expect(apply().disabled).toBe(true);
    expect(ipc.mock.calls.every(([command]) => command === "refresh_video")).toBe(true);
  },
);

it("saves immediately on an unchanged baseline and leaves a failed read retryable", async () => {
  edit("draft-body-0", "下書き");
  const draft = { ...original, description: "下書き" };
  ipc.mockRejectedValueOnce("取得失敗").mockResolvedValueOnce({ kind: "saved", metadata: draft });
  apply().click();
  await nextTurn();
  expect(ipc).toHaveBeenCalledExactlyOnceWith("apply_video", {
    videoId: "a",
    expected: original,
    draft,
    individual: true,
  });
  expect(row(0).textContent).toContain("取得失敗");
  expect(description(0)).toBe("下書き");
  apply().click();
  await nextTurn();
  expect(dialog()).toBeNull();
  expect(row(0).querySelector(".item-state")?.textContent).toBe("保存済み");
});

it.each(["Esc", "cancel"] as const)(
  "keeps the draft and baseline on conflict dismissal via %s",
  async (action) => {
    edit("draft-title-0", "下書き");
    ipc.mockResolvedValueOnce({ kind: "conflict", metadata: latest });
    apply().click();
    await nextTurn();
    checkDialog("YouTube側で変更があります", "上書きして適用");
    expect(dialog()?.textContent).toContain(latest.title);
    expect(dialog()?.textContent).toContain(latest.description);
    expect(dialog()?.textContent).toContain("下書き");
    await respond(action);
    expect(field("draft-title-0").value).toBe("下書き");
    expect(row(0).querySelector("h3")?.textContent).toBe(original.title);
    expect(ipc).toHaveBeenCalledOnce();
    expect(apply().disabled).toBe(false);
  },
);

it("keeps all description sections after HTTP 400 and asks again before overwriting", async () => {
  edit("template-header", "冒頭");
  edit("template-footer", "末尾");
  icon(0, templateAction).click();
  edit("draft-body-0", "変更した本文");
  const conflict = { kind: "conflict", metadata: latest };
  ipc
    .mockResolvedValueOnce(conflict)
    .mockRejectedValueOnce("YouTube API がリクエストを処理できませんでした。 (HTTP 400)")
    .mockResolvedValueOnce(conflict);

  apply().click();
  await nextTurn();
  await respond("confirm");
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(row(0).textContent).toContain("HTTP 400");
  expect(sections(0)).toEqual(["冒頭", "変更した本文", "末尾"]);
  expect(field("draft-title-0").value).toBe(original.title);
  expect(document.querySelector("#pending-count")?.textContent).toBe("未適用 1 件");
  expect(apply().disabled).toBe(false);

  apply().click();
  await nextTurn();
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: original,
    draft: { ...original, description: "冒頭\n変更した本文\n末尾" },
  });
  checkDialog("YouTube側で変更があります", "上書きして適用");
  await respond("Esc");
  expect(ipc).toHaveBeenCalledTimes(3);
  expect(sections(0)).toEqual(["冒頭", "変更した本文", "末尾"]);
});

it("requires fresh consent on a second change and preserves the remote-only title", async () => {
  edit("draft-body-0", "編集中");
  const again = { ...latest, title: "再変更" };
  ipc
    .mockResolvedValueOnce({ kind: "conflict", metadata: latest })
    .mockResolvedValueOnce({ kind: "conflict", metadata: again })
    .mockResolvedValueOnce({ kind: "saved", metadata: { ...again, description: "編集中" } });
  apply().click();
  await nextTurn();
  await respond("confirm");
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: latest,
    draft: { ...latest, description: "編集中" },
  });
  checkDialog("YouTube側で変更があります", "上書きして適用");
  expect(dialog()?.textContent).toContain(again.title);
  expect(dialog()?.textContent).toContain("編集中");
  await respond("confirm");
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: again,
    draft: { ...again, description: "編集中" },
  });
  expect(field("draft-title-0").value).toBe(again.title);
});

it("preserves remote-only descriptions on individual overwrite, keeping batch conflicts inline", async () => {
  edit("draft-title-0", "下書き");
  ipc
    .mockResolvedValueOnce({ kind: "conflict", metadata: latest })
    .mockResolvedValueOnce({ kind: "saved", metadata: { ...latest, title: "下書き" } });
  apply().click();
  await nextTurn();
  await respond("confirm");
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: latest,
    draft: { ...latest, title: "下書き" },
  });
  edit("draft-title-0", "一括");
  ipc.mockResolvedValueOnce({ kind: "conflict", metadata: original });
  document.querySelector<HTMLButtonElement>("#apply-all-button")!.click();
  await respond("confirm");
  expect(dialog()).toBeNull();
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    expected: { ...latest, title: "下書き" },
    draft: { ...latest, title: "一括" },
  });
  expect(row(0).textContent).toContain("最新の内容を基準にする");
});

it("keeps a generated link visible but prevents publishing it after the target becomes private", async () => {
  icon(1, templateAction).click();
  const nextRow = row(1);
  const saveNext = nextRow.querySelector<HTMLButtonElement>(".item-actions button:last-child")!;
  expect(description(1)).toContain("youtu.be/a");
  expect(saveNext.disabled).toBe(false);
  ipc.mockResolvedValueOnce(refreshed);
  icon(0, refreshAction).click();
  await nextTurn();
  expect(row(1)).toBe(nextRow);
  expect(description(1)).toContain("youtu.be/a");
  expect(saveNext.disabled).toBe(true);
  icon(1, templateAction).click();
  expect(dialog()).toBeNull();
  expect(description(1)).not.toContain("youtu.be/a");
  expect(saveNext.disabled).toBe(false);
});

it("does not ask to discard a draft when every local edit is already on YouTube", async () => {
  edit("draft-title-0", latest.title);
  ipc.mockResolvedValueOnce(refreshed);
  icon(0, refreshAction).click();
  await nextTurn();
  expect(dialog()).toBeNull();
  expect(description(0)).toBe(latest.description);
  expect(apply().disabled).toBe(true);
});

it("lets the user keep a manually corrected draft after cancelling regeneration", async () => {
  generate();
  edit("draft-body-0", "手動で修正した本文");
  edit("template-header", "新しいヘッダー");
  generate();
  await respond("cancel");
  expect(sections(0)).toEqual(["次の動画：https://youtu.be/b", "手動で修正した本文", ""]);
  expect(apply().disabled).toBe(true);
  const keep = row(0).querySelector<HTMLButtonElement>(".block-message button");
  expect(keep?.textContent).toBe("手入力した下書きを使う");
  keep!.click();
  expect(sections(0)).toEqual(["次の動画：https://youtu.be/b", "手動で修正した本文", ""]);
  expect(apply().disabled).toBe(false);
  icon(0, templateAction).click();
  checkDialog("概要欄の下書きを上書きしますか？", "テンプレートを反映");
  await respond("cancel");
  expect(ipc).not.toHaveBeenCalled();
});

it("replaces the exact saved template when a link becomes private without stripping Studio edits", async () => {
  edit("template-header", "シリーズ\n次回はこちら {{NEXT}}");
  edit("template-footer", "また見てね {{NEXT}}");
  icon(0, templateAction).click();
  const saved = { ...original, description: description(0) };
  expect(saved.description).toContain("youtu.be/b");
  ipc
    .mockResolvedValueOnce({ kind: "saved", metadata: saved })
    .mockResolvedValueOnce({ ...refreshed, metadata: saved, privacy: "public", live: "video" })
    .mockResolvedValueOnce(refreshed)
    .mockResolvedValueOnce({ ...refreshed, metadata: latest });
  apply().click();
  await nextTurn();
  icon(0, refreshAction).click();
  await nextTurn();
  icon(1, refreshAction).click();
  await nextTurn();
  icon(0, templateAction).click();
  icon(0, templateAction).click();
  expect(dialog()).toBeNull();
  expect(description(0)).toBe("シリーズ\n次回はこちら ********\n本文1\nまた見てね ********");
  icon(0, refreshAction).click();
  await nextTurn();
  await respond("confirm");
  icon(0, templateAction).click();
  expect(description(0)).toContain(latest.description);
  expect(description(0)).not.toContain(original.description);
});

it("blocks an existing draft when refresh makes a duplicate's position ambiguous without changing text", async () => {
  ipc.mockResolvedValueOnce({
    id: "list",
    items: ["a", "b", "a"].map((videoId, index) => ({
      entryId: String(index),
      videoId,
      privacy: videoId === "b" ? "private" : "public",
      live: "video",
      unavailableReason: null,
      metadata: original,
    })),
  });
  document.querySelector<HTMLButtonElement>("#playlist-options button")!.click();
  await nextTurn();
  edit("template-header", "前の動画：{{PREV}}\nシリーズ");
  icon(0, templateAction).click();
  expect(description(0)).toBe("シリーズ\n本文1");
  expect(apply().disabled).toBe(false);
  ipc.mockResolvedValueOnce({ metadata: latest, privacy: "public", live: "video" });
  icon(1, refreshAction).click();
  await nextTurn();
  expect(apply().disabled).toBe(true);
  icon(0, templateAction).click();
  expect(row(0).textContent).toContain("同じ動画が複数");
});

it("restores only complete edge sections without editing the description on load", async () => {
  edit("template-header", "冒頭\n{{NEXT}}");
  edit("template-nextFormat", "次\n{{URL}}");
  edit("template-footer", "提供\nクレジット");
  const loaded = playlist("list");
  const source =
    "冒頭\r\n次\nhttps://youtu.be/b\r\n\r\n本文\n前の動画：https://youtu.be/z\n提供\rクレジット";
  loaded.items[0]!.metadata.description = source;
  const unknown = "冒頭\n次\nhttps://youtu.be/c?x=1\n提供\nクレジット追記";
  loaded.items[1]!.metadata.description = unknown;
  ipc.mockResolvedValueOnce(loaded);
  choose(0);
  await nextTurn();
  expect(sections(0)).toEqual([
    "冒頭\n次\nhttps://youtu.be/b",
    "\n本文\n前の動画：https://youtu.be/z",
    "提供\nクレジット",
  ]);
  expect(sections(1)).toEqual(["", unknown, ""]);
  expect(row(0).querySelector(".original.description")?.textContent).toBe(source);
  for (const index of [0, 1]) {
    expect(field(`draft-header-${index}`).readOnly).toBe(true);
    expect(field(`draft-body-${index}`).readOnly).toBe(false);
    expect(field(`draft-footer-${index}`).readOnly).toBe(true);
    expect(row(index).querySelector<HTMLDetailsElement>(".diff-details")!.hidden).toBe(true);
  }
  expect(document.querySelector("#pending-count")?.textContent).toBe("未適用 0 件");
  apply().click();
  expect(ipc.mock.calls).toEqual([["load_playlist", { playlistId: "list" }]]);
  const body = field("draft-body-0").value;
  edit("draft-body-0", "別の本文");
  edit("draft-body-0", body);
  expect(apply().disabled).toBe(true);
  edit("draft-body-0", body.replace("本文", "新しい本文"));
  const draft = { ...original, description: source.replace("本文", "新しい本文") };
  ipc.mockResolvedValueOnce({ kind: "saved", metadata: draft });
  apply().click();
  await nextTurn();
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: { ...original, description: source },
    draft,
  });
});

it("edits only the body, then applies one joined description after a conflict", async () => {
  edit("template-header", "{{PREV}} bbbb\n{{NEXT}}");
  edit("template-footer", "提供");
  edit("template-previousFormat", "前の動画 {{URL}}");
  edit("template-nextFormat", "次の動画\n{{URL}}");
  await startEditor();
  expect(field("template-previousFormat").value).toBe("前の動画 {{URL}}");
  expect(field("template-nextFormat").value).toBe("次の動画\n{{URL}}");
  expect(sections(0)).toEqual(["", "本文1", ""]);
  expect(
    document.querySelectorAll("#template-settings .description-sections textarea"),
  ).toHaveLength(2);
  generate();
  expect(sections(0)).toEqual(["bbbb\n次の動画\nhttps://youtu.be/b", "本文1", "提供"]);
  const other = sections(1);
  expect(other[0]).toContain("前の動画 https://youtu.be/a");
  edit("draft-body-0", "本文\n");
  expect(sections(1)).toEqual(other);
  expect(template()).toEqual(["{{PREV}} bbbb\n{{NEXT}}", "提供"]);
  icon(0, templateAction).click();
  checkDialog("概要欄の下書きを上書きしますか？", "テンプレートを反映");
  await respond("Esc");
  const draft = { ...latest, description: "bbbb\n次の動画\nhttps://youtu.be/b\n本文\n\n提供" };
  ipc
    .mockResolvedValueOnce({ kind: "conflict", metadata: latest })
    .mockResolvedValueOnce({ kind: "saved", metadata: draft });
  apply().click();
  await nextTurn();
  expect(dialog()?.textContent).toContain(draft.description);
  await respond("confirm");
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: latest,
    draft,
  });
  expect(sections(0)).toEqual(["bbbb\n次の動画\nhttps://youtu.be/b", "本文\n", "提供"]);
  expect(apply().disabled).toBe(true);
  await startEditor();
  expect(template()).toEqual(["{{PREV}} bbbb\n{{NEXT}}", "提供"]);
});

it("reformats a saved generated link without duplicating it, and marks current drafts stale", async () => {
  edit("template-header", "{{NEXT}}");
  edit("template-nextFormat", "次の動画\n{{URL}}");
  generate();
  const saved = { ...original, description: "次の動画\nhttps://youtu.be/b\n本文1" };
  ipc.mockResolvedValueOnce({ kind: "saved", metadata: saved });
  apply().click();
  await nextTurn();
  edit("template-nextFormat", "続き {{URL}}");
  expect(row(1).textContent).toContain("再作成");
  generate();
  expect(sections(0)).toEqual(["続き https://youtu.be/b", "本文1", ""]);
  expect(document.querySelector("#new-item .original")?.textContent).toBe("続き ********");
});

it("submits only the joined section values during a batch save", async () => {
  edit("template-header", "初め");
  edit("template-footer", "終わり");
  icon(0, templateAction).click();
  edit("draft-body-0", "編集後");
  const draft = { ...original, description: "初め\n編集後\n終わり" };
  ipc.mockResolvedValueOnce({ kind: "saved", metadata: draft });
  document.querySelector<HTMLButtonElement>("#apply-all-button")!.click();
  await respond("confirm");
  expect(ipc).toHaveBeenCalledExactlyOnceWith("apply_video", {
    videoId: "a",
    expected: original,
    draft,
  });
  expect(document.querySelector("#pending-count")?.textContent).toBe("未適用 0 件");
});

it("reformats a header that already matched before saving a new footer", async () => {
  edit("template-header", "{{NEXT}}");
  edit("template-nextFormat", "次の動画\n{{URL}}");
  edit("template-footer", "フッター");
  const loaded = playlist("list");
  const source = "次の動画\r\nhttps://youtu.be/b\r\n本文\r\n";
  loaded.items[0]!.metadata.description = source;
  ipc.mockResolvedValueOnce(loaded);
  choose(0);
  await nextTurn();
  icon(0, templateAction).click();
  const saved = { ...original, description: source + "\r\nフッター" };
  ipc.mockResolvedValueOnce({ kind: "saved", metadata: saved });
  apply().click();
  await nextTurn();
  expect(row(0).querySelector(".item-state")?.textContent).toBe("保存済み");
  edit("template-nextFormat", "続き {{URL}}");
  icon(0, templateAction).click();
  expect(sections(0)).toEqual(["続き https://youtu.be/b", "本文\n", "フッター"]);
  const draft = { ...original, description: "続き https://youtu.be/b\r\n本文\r\n\r\nフッター" };
  ipc.mockResolvedValueOnce({ kind: "saved", metadata: draft });
  apply().click();
  await nextTurn();
  expect(ipc).toHaveBeenLastCalledWith("apply_video", {
    videoId: "a",
    individual: true,
    expected: saved,
    draft,
  });
});

it("does not discard a second candidate in the body when a dedicated header was restored", async () => {
  edit("template-header", "{{NEXT}}");
  edit("template-nextFormat", "次の動画：{{URL}}");
  const loaded = playlist("list");
  const header = "次の動画：https://youtu.be/b";
  const body = "本文\n次の動画：https://youtu.be/z";
  loaded.items[0]!.metadata.description = header + "\n" + body;
  ipc.mockResolvedValueOnce(loaded);
  choose(0);
  await nextTurn();
  icon(0, templateAction).click();
  expect(sections(0)).toEqual([header, body, ""]);
  expect(row(0).textContent).toContain("候補が複数");
  expect(apply().disabled).toBe(true);
});

it.each([false, true])(
  "keeps the body and only the new link after a Studio conflict (manual edit %s)",
  async (manual) => {
    edit("template-header", "{{NEXT}}");
    edit("template-nextFormat", "次の動画\n{{URL}}");
    icon(0, templateAction).click();
    const saved = { ...original, description: "次の動画\nhttps://youtu.be/b\n本文1" };
    ipc.mockResolvedValueOnce({ kind: "saved", metadata: saved });
    apply().click();
    await nextTurn();

    edit("template-nextFormat", "続き {{URL}}");
    icon(0, templateAction).click();
    if (manual) edit("draft-body-0", "手動の本文");
    const studio = { ...saved, description: saved.description + "\nStudioの追記" };
    ipc.mockResolvedValueOnce({ kind: "conflict", metadata: studio });
    document.querySelector<HTMLButtonElement>("#apply-all-button")!.click();
    await respond("confirm");
    const accept = row(0).querySelector<HTMLButtonElement>(".block-message button")!;
    accept.click();
    accept.click();
    const body = (manual ? "手動の本文" : "本文1") + "\nStudioの追記";
    expect(sections(0)).toEqual(["続き https://youtu.be/b", body, ""]);
    expect(apply().disabled).toBe(false);
    const draft = { ...original, description: "続き https://youtu.be/b\n" + body };
    ipc.mockResolvedValueOnce({ kind: "saved", metadata: draft });
    apply().click();
    await nextTurn();
    expect(ipc).toHaveBeenLastCalledWith("apply_video", {
      videoId: "a",
      individual: true,
      expected: studio,
      draft,
    });
  },
);

it.each(["manual", "refresh", "reload"])(
  "retains a known header across a body change via %s",
  async (mode) => {
    edit("template-header", "{{NEXT}}");
    edit("template-nextFormat", "次の動画\n{{URL}}");
    icon(0, templateAction).click();
    const body = mode === "manual" ? "手入力" : "本文1";
    if (mode === "manual") edit("draft-body-0", body);
    const saved = { ...original, description: "次の動画\nhttps://youtu.be/b\n" + body };
    ipc.mockResolvedValueOnce({ kind: "saved", metadata: saved });
    apply().click();
    await nextTurn();
    edit("template-nextFormat", "続き {{URL}}");
    const studio = { ...saved, description: saved.description + "\nStudioの追記" };
    if (mode === "refresh") {
      ipc.mockResolvedValueOnce({ metadata: studio, privacy: "public", live: "video" });
      icon(0, refreshAction).click();
    } else if (mode === "reload") {
      const loaded = playlist("list");
      loaded.items[0]!.metadata = studio;
      ipc.mockResolvedValueOnce(loaded);
      choose(0);
    }
    await nextTurn();
    icon(0, templateAction).click();
    expect(sections(0)).toEqual([
      "続き https://youtu.be/b",
      mode === "manual" ? body : body + "\nStudioの追記",
      "",
    ]);
  },
);
