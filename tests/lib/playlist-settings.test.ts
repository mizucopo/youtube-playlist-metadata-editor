// @vitest-environment jsdom

import { beforeEach, expect, it } from "vitest";
import {
  defaultTemplate,
  forgetPlaylist,
  lastPlaylistId,
  missingPlaylists,
  readTemplate,
  rememberPlaylist,
  sameTemplate,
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

it("limits cleanup to this channel and keeps a newer selection and the existing final setting", () => {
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
