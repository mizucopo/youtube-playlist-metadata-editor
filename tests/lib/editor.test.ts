import { describe, expect, it } from "vitest";

import {
  descriptionDiff,
  joinSections,
  restoreSections,
  sectionValue,
  generateDescription,
  generateDraft,
  mergeDescription,
  normalizeTemplate,
  playlistLinks,
  type PlaylistItem,
} from "../../src/lib/editor.js";

const linkTemplate = {
  header: "",
  footer: "前の動画：{{PREV}}\n次の動画：{{NEXT}}",
};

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
      generateDescription(
        "概要\n次の動画：https://youtu.be/03",
        linkTemplate,
        playlistLinks(items, 1, "02"),
      ),
    ).toEqual({ description: "概要\n前の動画：https://youtu.be/01", warnings: [] });
  });
});

describe("description template", () => {
  const links = { previous: "01", next: "03", final: false };

  it("migrates only the two legacy variables, preserving all other text", () => {
    const original = "　前 {{前の動画}}\r\n次 {{次の動画}} / {{前の動画}} {{別の変数}}\n";
    const updated = "　前 {{PREV}}\r\n次 {{NEXT}} / {{PREV}} {{別の変数}}\n";
    expect(normalizeTemplate(original)).toBe(updated);
    expect(normalizeTemplate(updated)).toBe(updated);
  });

  it("expands either variable anywhere in both fields and keeps multiline content intact", () => {
    const template = {
      header: " {{NEXT}}と{{PREV}}の紹介\n\nはじめに",
      footer: "おわりに\n{{PREV}}→{{NEXT}}\n",
    };
    const body = "本文ではシリーズ：という語を使う\r\n00:00 開始\r\n\r\n";
    const result = generateDescription(body, template, links);
    expect(result).toEqual({
      description:
        ` https://youtu.be/03とhttps://youtu.be/01の紹介\n\nはじめに\r\n${body}\r\n` +
        "おわりに\nhttps://youtu.be/01→https://youtu.be/03\n",
      warnings: [],
    });
    expect(generateDescription(result.description, template, links)).toEqual(result);
  });

  it("adds only nonempty blocks, keeping existing and explicit blank lines", () => {
    const body = "\n本文\r\n\r\n";
    const empty = { header: "", footer: "" };
    expect(generateDescription(body, empty, links).description).toBe(body);
    const template = { header: "最初\n", footer: "\n最後" };
    expect(generateDescription("", template, links).description).toBe("最初\n\n\n最後");
    expect(generateDescription(body, { ...empty, footer: "最後" }, links).description).toBe(
      `${body}\n最後`,
    );
    expect(generateDescription("本文", { ...empty, header: "最初" }, links).description).toBe(
      "最初\n本文",
    );
  });

  it("recognizes complete edge blocks without replacing similar text or an interior copy", () => {
    const template = { header: "冒頭\nシリーズ：配信", footer: "リンク集\n末尾" };
    const body = "冒頭\nシリーズ：配信予定\n冒頭\nシリーズ：配信\n別のリンク集\n末尾";
    const expected = `${template.header}\n${body}\n${template.footer}`;
    for (const source of [
      body,
      expected,
      `${template.header}\n${body}`,
      `${body}\n${template.footer}`,
    ]) {
      expect(generateDescription(source, template, links).description).toBe(expected);
    }
  });

  it("omits missing link rows but preserves general sentences even with the same heading", () => {
    const template = {
      header: "前の動画：{{PREV}}\n前の動画：お知らせ {{PREV}} です。\n{{PREV}}",
      footer: "次の動画：{{NEXT}}\n次回 {{NEXT}} のお知らせ\n{{NEXT}}",
    };
    const description = "前の動画：別のシリーズ\n次の動画：https://youtu.be/03 の補足";
    const result = generateDescription(description, template, { ...noLinks, final: true });
    expect(result).toEqual({
      description: `前の動画：お知らせ です。\n${description}\n次回 のお知らせ`,
      warnings: [],
    });
  });

  it.each([
    ["{{PREV}}", ""],
    ["{{PREV}} bbbb", "bbbb\n"],
    ["  {{PREV}} bbbb  ", "  bbbb  \n"],
    ["aaa {{PREV}} bbb", "aaa bbb\n"],
    ["aaa {{PREV}}", "aaa\n"],
    ["  {{PREV}} {{前の動画}}  ", ""],
    ["{{PREV}} {{NEXT}}", "次の動画 https://youtu.be/03\n"],
  ])("removes only the missing link and redundant separators in %s", (line, prefix) => {
    const template = {
      header: line + "\n{{次の動画}}",
      footer: "",
      previousFormat: "前の動画\n{{URL}}",
      nextFormat: "次の動画 {{URL}}",
    };
    expect(generateDescription("", template, { ...links, previous: null }).description).toBe(
      prefix + "次の動画 https://youtu.be/03",
    );
  });

  it("keeps literal format text, line breaks, repeated URLs and intentional blank lines", () => {
    const template = {
      header: "  紹介  \n\n{{PREV}}\n{{NEXT}}",
      footer: "最後 {{NEXT}}",
      previousFormat: "前\n\n{{URL}}\n",
      nextFormat: "次 {{URL}}\n{{URL}} {{PREV}}",
    };
    const first = "  紹介  \n\n前\n\nhttps://youtu.be/01\n";
    const next = "次 https://youtu.be/03\nhttps://youtu.be/03 {{PREV}}";
    const result = generateDescription("本文", template, links);
    expect(result.description).toBe(first + "\n" + next + "\n本文\n最後 " + next);
    expect(generateDescription(result.description, template, links)).toEqual(result);
    expect(generateDescription("本文", template, { ...links, final: true }).description).toBe(
      first + "\n本文\n最後",
    );
  });

  it("keeps the available format's trailing line breaks beside a missing token", () => {
    const template = { header: "{{PREV}} {{NEXT}}", footer: "", previousFormat: "前\n{{URL}}\n\n" };
    expect(generateDescription("", template, { ...links, final: true }).description).toBe(
      "前\nhttps://youtu.be/01\n\n",
    );
  });

  it.each([
    ["冒頭\r\n\n末尾", "冒頭", "末尾", ""],
    ["冒頭\n途中\r\n末尾", "冒頭", "末尾", "途中"],
    ["冒頭\n共通\n末尾", "冒頭\n共通", "共通\n末尾", "冒頭\n共通\n末尾"],
    ["冒頭\n\n末尾\n", "冒頭", "末尾", "\n末尾\n"],
  ])("round-trips the exact original boundaries of %j", (source, header, footer, body) => {
    const sections = restoreSections(source, { header, footer }, links, {
      previous: false,
      next: false,
    });
    expect(sectionValue(sections, "body")).toBe(body);
    expect(joinSections(sections)).toBe(source);
  });

  it("keeps ambiguous directions out of formatted links and preserves candidate warnings", () => {
    const template = { ...linkTemplate, previousFormat: "前\n{{URL}}", nextFormat: "次 {{URL}}" };
    const source = "前の動画：https://youtu.be/A\n前の動画：https://youtu.be/B";
    const result = generateDescription(source, template, links);
    expect(result.description).toBe(source + "\n次の動画：次 https://youtu.be/03");
    expect(result.warnings).toHaveLength(1);
    const ambiguous = generateDescription("本文", template, links, { previous: true, next: false });
    expect(ambiguous.description).toBe("本文\n次の動画：次 https://youtu.be/03");
    expect(ambiguous.warnings).toHaveLength(1);
  });

  it.each([
    ["前の動画：https://youtu.be/A\n本文", "前の動画：https://youtu.be/01\n本文", 0],
    [
      "前の動画：https://youtu.be/A\n前の動画：https://youtu.be/B\n本文",
      "前の動画：https://youtu.be/A\n前の動画：https://youtu.be/B\n本文",
      1,
    ],
  ] as const)(
    "recognizes a dedicated heading moved into the format for %j",
    (source, expected, warnings) => {
      const template = { header: "{{PREV}}", footer: "", previousFormat: "前の動画：{{URL}}" };
      const result = generateDescription(source, template, links);
      expect(result.description).toBe(expected);
      expect(result.warnings).toHaveLength(warnings);
      expect(generateDescription(result.description, template, links)).toEqual(result);
    },
  );

  it("removes a single old dedicated link on the finale when the heading is in the format", () => {
    const template = { header: "", footer: "{{NEXT}}", nextFormat: "次の動画：{{URL}}" };
    expect(
      generateDescription("本文\n次の動画：https://youtu.be/03", template, {
        ...links,
        final: true,
      }),
    ).toEqual({ description: "本文", warnings: [] });
  });

  it.each(["header", "footer"] as const)(
    "matches the rest of the %s after updating a dedicated link",
    (key) => {
      const block = "紹介\n次の動画：{{NEXT}}";
      const template = { header: "冒頭", footer: "末尾", [key]: block };
      const previous = "紹介\n次の動画：********";
      const source = key === "header" ? previous + "\n本文\n末尾" : "冒頭\n本文\n" + previous;
      const ambiguous = { previous: false, next: false };
      const restored = restoreSections(source, template, links, ambiguous);
      const result = generateDraft(source, template, links, ambiguous, restored);
      expect(result.description).toBe(source.replace("********", "https://youtu.be/03"));
      expect(sectionValue(result.sections, "body")).toBe("本文");
      expect(result.warnings).toEqual([]);
    },
  );

  it.each(["header", "footer"] as const)(
    "retains the known %s when candidates for the other direction are ambiguous",
    (edge) => {
      const template = {
        header: "前の動画：{{PREV}}",
        footer: "前の動画：{{PREV}}",
        [edge]: "{{NEXT}}",
        nextFormat: "次の動画\n{{URL}}",
      };
      const body = "前の動画：https://youtu.be/A\r\n本文\r\n前の動画：https://youtu.be/B";
      const old = "次の動画\r\nhttps://youtu.be/03";
      const source = edge === "header" ? old + "\r\n" + body : body + "\r\n" + old;
      const ambiguous = { previous: false, next: false };
      const restored = restoreSections(source, template, links, ambiguous);
      const updated = { ...template, nextFormat: "続き {{URL}}" };
      const result = generateDraft(source, updated, links, ambiguous, restored);
      expect(result.description).toBe(source.replace(old, "続き https://youtu.be/03"));
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("前の動画");
      expect(sectionValue(result.sections, "body")).toBe(body.replaceAll("\r\n", "\n"));
    },
  );

  it("keeps disputed links from a previously matched block and the body on a format change", () => {
    const template = {
      header: "前の動画：{{PREV}}\n{{NEXT}}",
      footer: "",
      nextFormat: "次の動画\n{{URL}}",
    };
    const source =
      "前の動画：https://youtu.be/01\n次の動画\nhttps://youtu.be/03\n本文\n前の動画：https://youtu.be/B";
    const ambiguous = { previous: false, next: false };
    const restored = restoreSections(source, template, links, ambiguous);
    const updated = { ...template, nextFormat: "続き {{URL}}" };
    const result = generateDraft(source, updated, links, ambiguous, restored);
    expect(result.description).toBe(
      "続き https://youtu.be/03\n前の動画：https://youtu.be/01\n本文\n前の動画：https://youtu.be/B",
    );
    expect(result.warnings).toHaveLength(1);
  });

  it("updates only corresponding dedicated links and preserves non-link text", () => {
    const description = "前の動画：https://youtu.be/00\n本文\n次の動画：********";
    const template = { header: "次の動画：{{NEXT}}", footer: "" };
    expect(generateDescription(description, template, links)).toEqual({
      description: "次の動画：https://youtu.be/03\n前の動画：https://youtu.be/00\n本文",
      warnings: [],
    });
    expect(generateDescription(description, linkTemplate, noLinks).description).toBe(
      "本文\n次の動画：********",
    );
  });

  it("warns and leaves multiple existing links intact while generating other fields", () => {
    const description = "前の動画：https://youtu.be/00\n前の動画:https://youtu.be/01\n本文";
    const result = generateDescription(description, linkTemplate, links);
    expect(result.description).toBe(`${description}\n次の動画：https://youtu.be/03`);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("前の動画");
    expect(generateDescription(result.description, linkTemplate, links)).toEqual(result);
  });

  it("does not treat multiple older links as generated just because the counts match", () => {
    const template = {
      header: "冒頭\n前の動画：{{PREV}}",
      footer: "前の動画：{{PREV}}\n末尾",
    };
    const description = "前の動画：https://youtu.be/A\n本文\n前の動画：https://youtu.be/B";
    const result = generateDescription(description, template, links);
    expect(result.description).toBe(`冒頭\n${description}\n末尾`);
    expect(result.warnings).toHaveLength(1);
    expect(generateDescription(result.description, template, links)).toEqual(result);

    const repeated = generateDescription("本文", template, links);
    expect(repeated.warnings).toEqual([]);
    expect(generateDescription(repeated.description, template, links)).toEqual(repeated);
  });

  it("recognizes dedicated rows before expanding adjacent variables", () => {
    const template = { header: "次の動画：{{PREV}}{{NEXT}}", footer: "" };
    const description = "次の動画：https://youtu.be/02";
    expect(generateDescription(description, template, { ...noLinks, final: true })).toEqual({
      description: `次の動画：\n${description}`,
      warnings: [],
    });
  });

  it("warns only about used ambiguous directions, without guessing or dropping prose", () => {
    const ambiguous = { previous: true, next: false };
    const template = { header: "前 {{PREV}} / 次 {{NEXT}}", footer: linkTemplate.footer };
    const source = "本文\n前の動画：https://youtu.be/older";
    const result = generateDescription(source, template, links, ambiguous);
    expect(result.description).toBe(
      `前 / 次 https://youtu.be/03\n${source}\n次の動画：https://youtu.be/03`,
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("同じ動画");
    expect(
      generateDescription(source, { header: "{{NEXT}}", footer: "" }, links, ambiguous).warnings,
    ).toEqual([]);
  });
});

describe("description merge", () => {
  it("undoes a generated line replacement and retains a manual edit elsewhere for regeneration", () => {
    const source = "本文\n次の動画：旧リンク\n00:00 開始";
    const generated = "本文\n次の動画：https://youtu.be/03\n00:00 開始";
    const edited = `${generated}\n手入力の追記`;
    expect(mergeDescription(generated, source, edited)).toBe(`${source}\n手入力の追記`);
  });

  it("merges a remote append with a manual edit before generating a new preview", () => {
    const before = "本文\n00:00 開始";
    expect(mergeDescription(before, `${before}\nStudio の追記`, "修正した本文\n00:00 開始")).toBe(
      "修正した本文\n00:00 開始\nStudio の追記",
    );
  });

  it("requires review when both edits change the same line or insert into the same gap", () => {
    expect(mergeDescription("本文", "自分の編集", "Studio の編集")).toBeNull();
    expect(mergeDescription("本文", "本文\nA", "本文\nB")).toBeNull();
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

it("does not leave direct watch and shared video links in a finale or before an unpublished upload", () => {
  const template = { header: "次の動画：{{NEXT}}", footer: "" };
  for (const url of [
    "https://www.youtube.com/watch?v=abc-123",
    "https://m.youtube.com/watch?list=PL&t=37&v=abc-123",
    "https://youtu.be/abc-123?si=share",
    "https://www.youtube.com/live/abc-123?feature=share",
  ]) {
    const source = "本文\n次の動画：" + url;
    expect(generateDescription(source, template, { ...noLinks, final: true }).description).toBe(
      "本文",
    );
    expect(generateDescription(source, template, noLinks).description).toBe(
      "次の動画：********\n本文",
    );
  }
  for (const value of [
    "https://youtu.be/abc-123?si=share の解説",
    "https://youtu.be/abc-123。",
    "https://example.org/watch?v=abc",
    "https://www.youtube.com/playlist?list=PL",
  ]) {
    const source = "本文\n次の動画：" + value;
    expect(generateDescription(source, template, { ...noLinks, final: true }).description).toBe(
      source,
    );
  }
});
