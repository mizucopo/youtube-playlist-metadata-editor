// @vitest-environment jsdom

import { beforeEach, expect, it } from "vitest";
import {
  defaultTemplate,
  forgetPlaylist,
  lastPlaylistId,
  missingPlaylists,
  readTemplate,
  rememberPlaylist,
  saveTemplate,
} from "../../src/lib/playlist-settings.js";

beforeEach(() => localStorage.clear());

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
