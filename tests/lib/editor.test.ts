import { describe, expect, it } from "vitest";

import {
  descriptionDiff,
  generateDescription,
  playlistLinks,
  type PlaylistItem,
} from "../../src/lib/editor.js";

const linkTemplate = [
  { text: "前の動画：{{前の動画}}", selected: true },
  { text: "次の動画：{{次の動画}}", selected: true },
];

const noLinks = { previous: null, next: null, final: false };

function video(
  videoId: string,
  privacy: PlaylistItem["privacy"] = "public",
  live: PlaylistItem["live"] = "video",
): PlaylistItem {
  return {
    entryId: `entry-${videoId}`,
    videoId,
    metadata: { title: videoId, description: "" },
    privacy,
    live,
    unavailableReason: null,
  };
}

describe("playlist links", () => {
  it("skips unlisted items in both directions and when generating the new entry", () => {
    const items = [video("01"), video("02", "unlisted"), video("03"), video("04", "unlisted")];
    expect(generateDescription("", linkTemplate, playlistLinks(items, 0, null))).toEqual({
      description: "次の動画：https://youtu.be/03",
      warnings: [],
    });
    for (const index of [2, items.length]) {
      expect(generateDescription("", linkTemplate, playlistLinks(items, index, null))).toEqual({
        description: `前の動画：https://youtu.be/${index === 2 ? "01" : "03"}\n次の動画：********`,
        warnings: [],
      });
    }
  });

  it("keeps the placeholder for a private, upcoming, or unavailable next item", () => {
    const hidden = [
      video("02", "private"),
      video("02", "public", "upcoming"),
      video("02", "unknown"),
    ];
    for (const item of hidden) {
      const items = [video("01"), video("01b", "unlisted"), item, video("03")];
      expect(generateDescription("", linkTemplate, playlistLinks(items, 0, null)).description).toBe(
        "次の動画：********",
      );
      expect(playlistLinks(items, 3, null).previous).toBe("01");
    }
  });

  it("uses available public lives and does not link to another instance of the current video", () => {
    const live = { ...video("live", "public", "live"), unavailableReason: "他のチャンネルの動画" };
    const items = [video("ended", "public", "ended"), video("current"), video("current"), live];
    const expected = { previous: "ended", next: "live", final: false };
    expect(playlistLinks(items, 1, null)).toEqual(expected);
    expect(playlistLinks(items, 2, null)).toEqual(expected);
  });

  it("identifies the finale by video ID and removes its next link even with a later public entry", () => {
    const items = [video("01"), video("02"), video("03")];
    expect(
      generateDescription("概要\n次の動画：旧リンク", linkTemplate, playlistLinks(items, 1, "02")),
    ).toEqual({ description: "概要\n前の動画：https://youtu.be/01", warnings: [] });
  });
});

describe("description template", () => {
  it("replaces in place, appends in template order, and preserves unselected lines and chapters", () => {
    const description =
      "本文ではシリーズ：という語を使う\r\n00:00 開始\r\n  シリーズ : 旧名\r\n配信日：昨日\r\n次の動画：旧リンク\r\n\r\n";
    const template = [
      { text: "次の動画：{{次の動画}}", selected: true },
      { text: "参照：配信まとめ", selected: true },
      { text: "シリーズ：新名", selected: true },
      { text: "配信日：今日", selected: false },
      { text: "主催：配信者", selected: true },
    ];
    const links = { ...noLinks, final: true };
    const result = generateDescription(description, template, links);
    expect(result).toEqual({
      description:
        "本文ではシリーズ：という語を使う\r\n00:00 開始\r\nシリーズ：新名\r\n配信日：昨日\r\n参照：配信まとめ\r\n主催：配信者\r\n\r\n",
      warnings: [],
    });
    expect(generateDescription(result.description, template, links)).toEqual(result);
  });

  it("removes an existing previous line only when the template row is selected", () => {
    const description = "本文\n前の動画：旧リンク";
    expect(generateDescription(description, linkTemplate, noLinks).description).toBe(
      "本文\n次の動画：********",
    );
    expect(
      generateDescription(
        description,
        [{ text: linkTemplate[0]?.text ?? "", selected: false }],
        noLinks,
      ),
    ).toEqual({ description, warnings: [] });
  });

  it("preserves ambiguous old lines and warns while preparing independent updates", () => {
    const description = "前の動画：旧A\n前の動画:旧B\nシリーズ：旧名";
    const result = generateDescription(
      description,
      [...linkTemplate, { text: "シリーズ：新名", selected: true }],
      noLinks,
    );
    expect(result.description).toBe(
      "前の動画：旧A\n前の動画:旧B\nシリーズ：新名\n次の動画：********",
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("前の動画");
  });

  it("warns on duplicate or invalid selected headings without modifying the existing description", () => {
    const result = generateDescription(
      "シリーズ：既存\n00:00 オープニング",
      [
        { text: "シリーズ：A", selected: true },
        { text: "シリーズ: B", selected: true },
        { text: "見出しがない文", selected: true },
        { text: "00:45 チャプター", selected: true },
      ],
      noLinks,
    );
    expect(result.description).toBe("シリーズ：既存\n00:00 オープニング");
    expect(result.warnings).toHaveLength(4);
  });

  it("recognizes the original link heading after a template label change", () => {
    const result = generateDescription(
      "前の動画：旧リンク\n本文",
      [{ text: "前回：{{前の動画}}", selected: true }],
      { ...noLinks, previous: "01" },
    );
    expect(result).toEqual({ description: "前回：https://youtu.be/01\n本文", warnings: [] });
  });
});

describe("description diff", () => {
  it("distinguishes a removed first link from an adjacent replaced next link", () => {
    expect(
      descriptionDiff(
        "本文\n前の動画：旧リンク\n次の動画：********\n00:00 開始",
        "本文\n次の動画：https://youtu.be/03\n00:00 開始\nシリーズ：配信",
      ),
    ).toEqual({
      before: [
        { text: "本文", kind: "same" },
        { text: "前の動画：旧リンク", kind: "removed" },
        { text: "次の動画：********", kind: "replaced" },
        { text: "00:00 開始", kind: "same" },
      ],
      after: [
        { text: "本文", kind: "same" },
        { text: "次の動画：https://youtu.be/03", kind: "replaced" },
        { text: "00:00 開始", kind: "same" },
        { text: "シリーズ：配信", kind: "added" },
      ],
    });
  });

  it("marks a manual prose edit and an added final newline", () => {
    expect(descriptionDiff("説明\n最終行", "新しい説明\n最終行\n")).toEqual({
      before: [
        { text: "説明", kind: "replaced" },
        { text: "最終行", kind: "same" },
      ],
      after: [
        { text: "新しい説明", kind: "replaced" },
        { text: "最終行", kind: "same" },
        { text: "", kind: "added" },
      ],
    });
  });
});
