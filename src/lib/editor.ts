export type Metadata = { title: string; description: string };

export type PlaylistItem = {
  entryId: string;
  videoId: string | null;
  metadata: Metadata;
  privacy: "public" | "unlisted" | "private" | "unknown";
  live: "video" | "upcoming" | "live" | "ended" | "unknown";
  unavailableReason: string | null;
};

export type TemplateRow = { text: string; selected: boolean };

type PlaylistLinks = { previous: string | null; next: string | null; final: boolean };

function publicVideoId(item: PlaylistItem | undefined): string | null {
  return item?.privacy === "public" && item.live !== "upcoming" ? item.videoId : null;
}

export function playlistLinks(
  items: PlaylistItem[],
  index: number,
  finalVideoId: string | null,
): PlaylistLinks {
  const videoId = items[index]?.videoId;
  const final = finalVideoId !== null && videoId === finalVideoId;
  let previous: string | null = null;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = publicVideoId(items[cursor]);
    if (candidate !== null && candidate !== videoId) {
      previous = candidate;
      break;
    }
  }

  let next: string | null = null;
  if (!final) {
    for (let cursor = index + 1; cursor < items.length; cursor += 1) {
      const item = items[cursor];
      if (
        item?.privacy === "unlisted" ||
        (typeof videoId === "string" && item?.videoId === videoId)
      ) {
        continue;
      }
      next = publicVideoId(item);
      break;
    }
  }
  return { previous, next, final };
}

type DescriptionLine = { text: string; ending: string; removed?: true };
type TemplateRule = { heading: string; replacement: string | null };

const PREVIOUS_HEADING = "前の動画";
const NEXT_HEADING = "次の動画";
const PREVIOUS_TOKEN = "{{前の動画}}";
const NEXT_TOKEN = "{{次の動画}}";
const UNPUBLISHED = "********";

export function templateLinkDirections(text: string): { previous: boolean; next: boolean } {
  const heading = lineHeading(text);
  return {
    previous: heading === PREVIOUS_HEADING || text.includes(PREVIOUS_TOKEN),
    next: heading === NEXT_HEADING || text.includes(NEXT_TOKEN),
  };
}

function lineHeading(line: string): string | undefined {
  const text = line.trimStart();
  if (/^(?:(?:\d+:)?\d+:\d{2}(?:\s|$)|https?:\/\/)/iu.test(text)) {
    return undefined;
  }
  const separator = text.search(/[:：]/u);
  return separator < 0 ? undefined : text.slice(0, separator).trimEnd() || undefined;
}

function descriptionLines(description: string): DescriptionLine[] {
  const lines: DescriptionLine[] = [];
  for (const match of description.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu)) {
    if (match[0] !== "") {
      lines.push({ text: match[1] ?? "", ending: match[2] ?? "" });
    }
  }
  return lines;
}

function templateRules(
  template: TemplateRow[],
  links: PlaylistLinks,
  warnings: string[],
): TemplateRule[] {
  const rules: TemplateRule[] = [];
  for (const row of template) {
    if (!row.selected || row.text.trim() === "") {
      continue;
    }
    const heading = lineHeading(row.text);
    if (heading === undefined || /[\r\n]/u.test(row.text)) {
      warnings.push(`「${row.text}」は「見出し：内容」の形式で1行に入力してください。`);
      continue;
    }
    const { previous, next } = templateLinkDirections(row.text);
    const omit = (previous && links.previous === null) || (next && links.final);
    const replacement = omit
      ? null
      : row.text
          .replaceAll(
            PREVIOUS_TOKEN,
            links.previous === null ? "" : `https://youtu.be/${links.previous}`,
          )
          .replaceAll(
            NEXT_TOKEN,
            links.next === null ? UNPUBLISHED : `https://youtu.be/${links.next}`,
          );
    rules.push({ heading, replacement });
  }
  return rules;
}

function countHeadings(headings: (string | undefined)[]): Map<string | undefined, number> {
  const counts = new Map<string | undefined, number>();
  for (const heading of headings) {
    counts.set(heading, (counts.get(heading) ?? 0) + 1);
  }
  return counts;
}

function composeDescription(lines: DescriptionLine[], appended: string[]): string {
  if (appended.length === 0 && !lines.some((line) => line.removed)) {
    return lines.map((line) => line.text + line.ending).join("");
  }
  const ending = lines.find((line) => line.ending !== "")?.ending ?? "\n";
  const finalEnding = lines.at(-1)?.ending ?? "";
  const retained = lines.filter((line) => !line.removed);
  let insertion = retained.length;
  while (insertion > 0 && retained[insertion - 1]?.text.trim() === "") {
    insertion -= 1;
  }
  retained.splice(insertion, 0, ...appended.map((text) => ({ text, ending })));
  return retained
    .map((line, index) => {
      const separator =
        index === retained.length - 1 && finalEnding === "" ? "" : line.ending || ending;
      return line.text + separator;
    })
    .join("");
}

export function generateDescription(
  description: string,
  template: TemplateRow[],
  links: PlaylistLinks,
): { description: string; warnings: string[] } {
  const warnings: string[] = [];
  const lines = descriptionLines(description);
  const linesByHeading = new Map<string, DescriptionLine[]>();
  for (const line of lines) {
    const heading = lineHeading(line.text);
    if (heading !== undefined) {
      const matches = linesByHeading.get(heading) ?? [];
      matches.push(line);
      linesByHeading.set(heading, matches);
    }
  }

  const rules = templateRules(template, links, warnings);
  const templateHeadingCounts = countHeadings(rules.map((rule) => rule.heading));
  const appended: string[] = [];
  for (const rule of rules) {
    if ((templateHeadingCounts.get(rule.heading) ?? 0) > 1) {
      warnings.push(`テンプレートの「${rule.heading}」の照合先が重複しています。`);
      continue;
    }
    const matches = linesByHeading.get(rule.heading) ?? [];
    if (matches.length > 1) {
      warnings.push(`概要欄に「${rule.heading}」の候補が複数あります。該当行を確認してください。`);
      continue;
    }
    const line = matches[0];
    if (line === undefined) {
      if (rule.replacement !== null) {
        appended.push(rule.replacement);
      }
    } else if (rule.replacement === null) {
      line.removed = true;
    } else {
      line.text = rule.replacement;
    }
  }
  return { description: composeDescription(lines, appended), warnings };
}

type DiffLine<Kind> = { text: string; kind: Kind };
type DescriptionDiff = {
  before: DiffLine<"same" | "removed" | "replaced">[];
  after: DiffLine<"same" | "added" | "replaced">[];
};

type LineMatch = [before: number, after: number];

function matchingLines(before: string[], after: string[]): LineMatch[] {
  const width = after.length + 1;
  const cells = (before.length + 1) * width;
  // YouTube limits descriptions to 5,000 bytes. Bound work on oversized clipboard input.
  if (before.length === 0 || after.length === 0 || cells > 25_020_004) {
    return [];
  }
  const lengths = new Uint16Array(cells);
  function length(i: number, j: number): number {
    return lengths[i * width + j] ?? 0;
  }
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        before[i] === after[j]
          ? 1 + length(i + 1, j + 1)
          : Math.max(length(i + 1, j), length(i, j + 1));
    }
  }

  const matches: LineMatch[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      matches.push([i, j]);
      i += 1;
      j += 1;
    } else if (length(i + 1, j) >= length(i, j + 1)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matches;
}

function splitForDiff(description: string): string[] {
  return description === "" ? [] : description.split(/\r\n|\r|\n/u);
}

type LineEdit = { start: number; end: number; replacement: string[] };

function lineEdits(before: string[], after: string[]): LineEdit[] {
  const matches = matchingLines(before, after);
  matches.push([before.length, after.length]);
  const edits: LineEdit[] = [];
  let start = 0;
  let replacementStart = 0;
  for (const [end, replacementEnd] of matches) {
    if (start !== end || replacementStart !== replacementEnd) {
      edits.push({ start, end, replacement: after.slice(replacementStart, replacementEnd) });
    }
    start = end + 1;
    replacementStart = replacementEnd + 1;
  }
  return edits;
}

/** Combine line changes from the same base. Overlaps require a human decision. */
export function mergeDescription(base: string, first: string, second: string): string | null {
  if (first === base || first === second) return second;
  if (second === base) return first;
  const lines = splitForDiff(base);
  const edits = lineEdits(lines, splitForDiff(first)).concat(
    lineEdits(lines, splitForDiff(second)),
  );
  edits.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: string[] = [];
  let copied = 0;
  let previousInsertion = -1;
  for (const { start, end, replacement } of edits) {
    if (start < copied || (start === end && start === previousInsertion)) return null;
    merged.push(...lines.slice(copied, start), ...replacement);
    copied = end;
    previousInsertion = start === end ? start : -1;
  }
  merged.push(...lines.slice(copied));
  return merged.join(base.match(/\r\n|\r|\n/u)?.[0] ?? "\n");
}

function markChanges<Kind extends "added" | "removed">(
  lines: string[],
  headings: (string | undefined)[],
  matches: Map<string | undefined, number>,
  unmatched: Kind,
): DiffLine<Kind | "replaced">[] {
  return lines.map((text, index) => {
    const heading = headings[index];
    const count = matches.get(heading) ?? 0;
    if (count === 0) {
      return { text, kind: unmatched };
    }
    matches.set(heading, count - 1);
    return { text, kind: "replaced" };
  });
}

export function descriptionDiff(before: string, after: string): DescriptionDiff {
  const oldLines = splitForDiff(before);
  const newLines = splitForDiff(after);
  const shared = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < shared && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < shared - prefix && oldLines.at(-1 - suffix) === newLines.at(-1 - suffix)) {
    suffix += 1;
  }

  const opening = oldLines.slice(0, prefix).map((text) => ({ text, kind: "same" as const }));
  const closing = oldLines
    .slice(oldLines.length - suffix)
    .map((text) => ({ text, kind: "same" as const }));
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const result: DescriptionDiff = { before: [...opening], after: [...opening] };
  const matches = matchingLines(oldMiddle, newMiddle);
  matches.push([oldMiddle.length, newMiddle.length]);
  let oldStart = 0;
  let newStart = 0;
  for (const [oldEnd, newEnd] of matches) {
    if (oldStart !== oldEnd || newStart !== newEnd) {
      const oldGap = oldMiddle.slice(oldStart, oldEnd);
      const newGap = newMiddle.slice(newStart, newEnd);
      const oldHeadings = oldGap.map(lineHeading);
      const newHeadings = newGap.map(lineHeading);
      for (const line of markChanges(oldGap, oldHeadings, countHeadings(newHeadings), "removed")) {
        result.before.push(line);
      }
      for (const line of markChanges(newGap, newHeadings, countHeadings(oldHeadings), "added")) {
        result.after.push(line);
      }
    }
    const text = oldMiddle[oldEnd];
    if (text !== undefined) {
      result.before.push({ text, kind: "same" });
      result.after.push({ text, kind: "same" });
    }
    oldStart = oldEnd + 1;
    newStart = newEnd + 1;
  }
  return { before: result.before.concat(closing), after: result.after.concat(closing) };
}
