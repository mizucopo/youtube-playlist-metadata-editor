// @vitest-environment jsdom

import { beforeEach, expect, it, vi } from "vitest";
import {
  defaultTemplate,
  forgetPlaylist,
  lastPlaylistId,
  migrateFinalVideos,
  missingPlaylists,
  readFinalVideo,
  readTemplate,
  rememberPlaylist,
  sameTemplate,
  saveFinalVideo,
  saveTemplate,
} from "../../src/lib/playlist-settings.js";

beforeEach(() => localStorage.clear());

it("treats legacy templates as having URL-only formats without changing saved text", () => {
  const legacy = { header: "{{前の動画}}\n{{NEXT}}", footer: "末尾" };
  localStorage.setItem("description-template:channel:A", JSON.stringify(legacy));
  const restored = readTemplate("channel", "A");
  expect(restored).toEqual(legacy);
  expect(
    sameTemplate(restored, { ...legacy, previousFormat: "{{URL}}", nextFormat: "{{URL}}" }),
  ).toBe(true);
  expect(sameTemplate(restored, { ...legacy, previousFormat: "" })).toBe(false);
  expect(sameTemplate(restored, { ...legacy, nextFormat: "次 {{URL}}" })).toBe(false);
  saveTemplate("channel", "A", { ...legacy, previousFormat: "{{URL}}", nextFormat: "{{URL}}" });
  expect(readTemplate("channel", "A")).toEqual(legacy);
});

it("stores formats independently by playlist and clears the record when both return to defaults", () => {
  const first = { ...defaultTemplate, previousFormat: "前の動画\n\n{{URL}}\n", nextFormat: "" };
  const second = { ...defaultTemplate, nextFormat: "次の動画 {{URL}}" };
  saveTemplate("channel", "A", first);
  saveTemplate("channel", "B", second);
  expect(readTemplate("channel", "A")).toEqual(first);
  expect(readTemplate("channel", "B")).toEqual(second);
  expect(readTemplate("other", "A")).toEqual(defaultTemplate);
  saveTemplate("channel", "A", {
    ...defaultTemplate,
    previousFormat: "{{URL}}",
    nextFormat: "{{URL}}",
  });
  expect(missingPlaylists("channel", new Set())).toEqual(["B"]);
});

it.each(["previousFormat", "nextFormat"])("rejects malformed %s settings", (key) => {
  localStorage.setItem(
    "description-template:channel:A",
    JSON.stringify({ ...defaultTemplate, [key]: 123 }),
  );
  expect(() => readTemplate("channel", "A")).toThrow("形式が正しくありません");
});

it("stores only one non-default template, including an intentionally empty header", () => {
  expect(readTemplate("channel", "A")).toEqual(defaultTemplate);
  saveTemplate("channel", "A", defaultTemplate);
  expect(localStorage.length).toBe(0);
  saveTemplate("channel", "A", { header: "冒頭", footer: "末尾" });
  saveTemplate("channel", "A", { header: "", footer: "" });
  expect(readTemplate("channel", "A")).toEqual({ header: "", footer: "" });
  expect(localStorage.length).toBe(1);
  saveTemplate("channel", "A", { ...defaultTemplate });
  expect(localStorage.length).toBe(0);
});

it("keeps final videos independent of the template, playlist and channel", () => {
  saveFinalVideo("channel", "A", "first");
  saveFinalVideo("channel", "B", "second");
  saveFinalVideo("channel:other", "A", "third");
  saveTemplate("channel", "A", defaultTemplate);
  expect(readFinalVideo("channel", "A")).toBe("first");
  expect(missingPlaylists("channel", new Set(["A"]))).toEqual(["B"]);
  forgetPlaylist("channel", "B");
  expect(readFinalVideo("channel", "B")).toBeNull();
  saveFinalVideo("channel", "A", null);
  expect(readFinalVideo("channel", "A")).toBeNull();
  expect(missingPlaylists("channel", new Set())).toEqual([]);
  expect(readFinalVideo("channel:other", "A")).toBe("third");
});

it("only migrates owned legacy IDs and never revives an overridden final video", () => {
  localStorage.setItem("final-video:A", "vid_1-a");
  localStorage.setItem("final-video:B", "old");
  localStorage.setItem("final-video:C", "unverified");
  localStorage.setItem("final-video:D", "not an ID");
  localStorage.setItem("final-video:another:A", "unknown");
  saveFinalVideo("channel", "B", "current");
  const owned = new Set(["A", "B", "D"]);
  migrateFinalVideos("channel", owned);
  expect(readFinalVideo("channel", "A")).toBe("vid_1-a");
  expect(localStorage.getItem("final-video:A")).toBeNull();
  expect(readFinalVideo("channel", "B")).toBe("current");
  saveFinalVideo("channel", "B", null);
  migrateFinalVideos("channel", owned);
  expect(readFinalVideo("channel", "B")).toBeNull();
  expect(readFinalVideo("channel", "C")).toBeNull();
  expect(readFinalVideo("channel", "D")).toBeNull();
  expect(localStorage.getItem("final-video:C")).toBe("unverified");
  expect(localStorage.getItem("final-video:D")).toBe("not an ID");
  expect(localStorage.getItem("final-video:another:A")).toBe("unknown");
  expect(missingPlaylists("channel", owned)).toEqual([]);
});

it("leaves the legacy value available for retry when migration fails", () => {
  localStorage.setItem("final-video:A", "video");
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect(() => migrateFinalVideos("channel", new Set(["A"]))).toThrow("full");
  write.mockRestore();
  expect(localStorage.getItem("final-video:A")).toBe("video");
  migrateFinalVideos("channel", new Set(["A"]));
  expect(readFinalVideo("channel", "A")).toBe("video");
});

it("keeps malformed keys out of deletion checks so they cannot block valid IDs", () => {
  const unknown = "playlist-final-video:channel:unknown:old";
  localStorage.setItem(unknown, "untouched");
  saveFinalVideo("channel", "A", "video");
  expect(missingPlaylists("channel", new Set())).toEqual(["A"]);
  expect(localStorage.getItem(unknown)).toBe("untouched");
});

it("retires an unmigrated value only after its owner successfully saves a replacement", () => {
  const owned = new Set(["A"]);
  localStorage.setItem("final-video:A", "old");
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect(() => saveFinalVideo("channel", "A", "new", owned)).toThrow("full");
  write.mockRestore();
  expect(localStorage.getItem("final-video:A")).toBe("old");
  saveFinalVideo("channel", "A", "new", owned);
  expect(readFinalVideo("channel", "A")).toBe("new");
  migrateFinalVideos("other", owned);
  expect(readFinalVideo("other", "A")).toBeNull();
});

it("limits cleanup to this channel and keeps a newer selection and unowned legacy data", () => {
  const custom = { header: "冒頭", footer: "末尾" };
  localStorage.setItem("final-video:A", "video");
  saveTemplate("channel", "A", custom);
  saveTemplate("channel", "B", custom);
  saveTemplate("other", "A", custom);
  saveTemplate("other", "C", custom);
  rememberPlaylist("channel", "A");
  rememberPlaylist("other", "A");
  expect(missingPlaylists("channel", new Set(["B"]))).toEqual(["A"]);
  rememberPlaylist("channel", "B");
  forgetPlaylist("channel", "A");
  expect(lastPlaylistId("channel")).toBe("B");
  expect(lastPlaylistId("other")).toBe("A");
  expect(readTemplate("channel", "A")).toEqual(defaultTemplate);
  expect(readTemplate("channel", "B")).toEqual(custom);
  expect(readTemplate("other", "A")).toEqual(custom);
  expect(localStorage.getItem("final-video:A")).toBe("video");
  expect(localStorage.length).toBe(6);
});

it("checks the last playlist even when it has no custom template", () => {
  rememberPlaylist("channel", "A");
  expect(missingPlaylists("channel", new Set())).toEqual(["A"]);
  forgetPlaylist("channel", "A");
  expect(lastPlaylistId("channel")).toBeNull();
});
