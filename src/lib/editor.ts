export type Metadata = { title: string; description: string };

export type PlaylistItem = {
  entryId: string;
  videoId: string | null;
  metadata: Metadata;
  privacy: "public" | "unlisted" | "private" | "unknown";
  live: "video" | "upcoming" | "live" | "ended" | "unknown";
  unavailableReason: string | null;
};

export type DescriptionTemplate = { header: string; footer: string };

type PlaylistLinks = { previous: string | null; next: string | null; final: boolean };

export function videoLink(videoId: string): string {
  return `https://youtu.be/${videoId}`;
}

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

const PREVIOUS_TOKEN = "{{PREV}}";
const NEXT_TOKEN = "{{NEXT}}";
const UNPUBLISHED = "********";

export function normalizeTemplate(text: string): string {
  return text.replaceAll("{{前の動画}}", PREVIOUS_TOKEN).replaceAll("{{次の動画}}", NEXT_TOKEN);
}

type DescriptionLine = { text: string; ending: string };

function descriptionLines(text: string): DescriptionLine[] {
  if (!text) return [];
  // Keep the final empty line and each original line break, including mixed CRLF/LF input.
  const parts = text.split(/(\r\n|\r|\n)/u);
  const lines: DescriptionLine[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    lines.push({ text: parts[i] ?? "", ending: parts[i + 1] ?? "" });
  }
  return lines;
}

// Reuse complete blocks at their respective boundaries. Never match a partial line.
function matchBlocks(
  source: DescriptionLine[],
  header: DescriptionLine[],
  footer: DescriptionLine[],
) {
  const hasHeader = header.every((line, index) => source[index]?.text === line.text);
  const start = hasHeader ? header.length : 0;
  const end = source.length - footer.length;
  const hasFooter =
    end >= start && footer.every((line, index) => source[end + index]?.text === line.text);
  return {
    header: hasHeader ? source.slice(0, start) : header,
    body: source.slice(start, hasFooter ? end : source.length),
    footer: hasFooter ? source.slice(end) : footer,
  };
}

function linkValue(line: DescriptionLine, heading: string): string | undefined {
  const match = /^(前の動画|次の動画)\s*[:：]\s*(\S+)$/u.exec(line.text.trim());
  return match?.[1] === heading ? match[2] : undefined;
}

function isVideoLink(value: string): boolean {
  if (value === UNPUBLISHED) return true;
  // Accept shared links, but never treat prose following the URL as part of a link.
  if (!/^https?:\/\/[\w./?&=#%+-]+$/iu.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hostname === "youtu.be") return /^\/[\w-]+\/?$/u.test(url.pathname);
  if (!/^(?:(?:www|m)\.)?youtube\.com$/u.test(url.hostname)) return false;
  if (url.pathname === "/watch") return /^[\w-]+$/u.test(url.searchParams.get("v") ?? "");
  return /^\/(?:shorts|live)\/[\w-]+\/?$/u.test(url.pathname);
}

export function generateDescription(
  description: string,
  template: DescriptionTemplate,
  links: PlaylistLinks,
  ambiguous = { previous: false, next: false },
): { description: string; warnings: string[] } {
  const warnings: string[] = [];
  const source = descriptionLines(description);
  const header = descriptionLines(normalizeTemplate(template.header));
  const footer = descriptionLines(normalizeTemplate(template.footer));
  const fields = [...header, ...footer];
  const omitted = new Set<DescriptionLine>();
  const managed = new Set<DescriptionLine>();
  const previous = ambiguous.previous || links.previous === null ? "" : videoLink(links.previous);
  const next =
    ambiguous.next || links.final ? "" : links.next === null ? UNPUBLISHED : videoLink(links.next);
  const directions = [
    { heading: "前の動画", token: PREVIOUS_TOKEN, url: previous, varies: ambiguous.previous },
    { heading: "次の動画", token: NEXT_TOKEN, url: next, varies: ambiguous.next },
  ];

  // Identify link-only lines before substitution, when all the user's prose is still present.
  const rules = directions.map(({ heading, token, url, varies }) => {
    const dedicated = fields.filter((line) => linkValue(line, heading) === token);
    if (!url) {
      for (const line of dedicated) omitted.add(line);
      for (const line of fields) if (line.text.trim() === token) omitted.add(line);
    }
    return { heading, dedicated, url, varies };
  });
  if (
    directions.some(
      ({ varies, token }) => varies && fields.some((line) => line.text.includes(token)),
    )
  ) {
    warnings.push("同じ動画が複数の位置にあるため、前後リンクは手動で確認してください。");
  }
  for (const line of fields) {
    line.text = line.text.replaceAll(PREVIOUS_TOKEN, previous).replaceAll(NEXT_TOKEN, next);
  }

  const keep = (line: DescriptionLine) => !omitted.has(line);
  const blocks = () => matchBlocks(source.filter(keep), header.filter(keep), footer.filter(keep));
  const initial = blocks();
  const body = new Set(initial.body);
  const additions = new Set([...initial.header, ...initial.footer]);
  for (const { heading, dedicated, url, varies } of rules) {
    if (!dedicated.length || varies) continue;
    const matches = source.flatMap((line) => {
      const value = linkValue(line, heading);
      return value && isVideoLink(value) ? [{ line, value }] : [];
    });
    // Repeated links inside exact template blocks are intentional. Never guess among others.
    if (!matches.some(({ line }) => body.has(line))) continue;
    if (matches.length > 1) {
      warnings.push(`概要欄に「${heading}」の候補が複数あります。該当行を確認してください。`);
      for (const line of dedicated) if (additions.has(line)) omitted.add(line);
    } else if (matches[0]) {
      const { line, value } = matches[0];
      if (!url) omitted.add(line);
      else {
        managed.add(line);
        line.text = line.text.replace(value, url);
      }
    }
  }

  const result = blocks();
  const lines = [
    ...result.header,
    ...result.body.filter((line) => !managed.has(line)),
    ...result.footer,
  ];
  const ending = source[0]?.ending || "\n";
  const text = lines
    .map((line, index) => line.text + (index === lines.length - 1 ? "" : line.ending || ending))
    .join("");
  return { description: text, warnings };
}

function lineHeading(line: string): string | undefined {
  const text = line.trimStart();
  if (/^(?:(?:\d+:)?\d+:\d{2}(?:\s|$)|https?:\/\/)/iu.test(text)) {
    return undefined;
  }
  const separator = text.search(/[:：]/u);
  return separator < 0 ? undefined : text.slice(0, separator).trimEnd() || undefined;
}

function countHeadings(headings: (string | undefined)[]): Map<string | undefined, number> {
  const counts = new Map<string | undefined, number>();
  for (const heading of headings) {
    counts.set(heading, (counts.get(heading) ?? 0) + 1);
  }
  return counts;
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
