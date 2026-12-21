export type Metadata = { title: string; description: string };

export type PlaylistItem = {
  entryId: string;
  videoId: string | null;
  metadata: Metadata;
  privacy: "public" | "unlisted" | "private" | "unknown";
  live: "video" | "upcoming" | "live" | "ended" | "unknown";
  unavailableReason: string | null;
};

export type DescriptionTemplate = {
  header: string;
  footer: string;
  previousFormat?: string;
  nextFormat?: string;
};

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
export const URL_TOKEN = "{{URL}}";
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

export type SectionName = "header" | "body" | "footer";
export type DescriptionSections = Record<SectionName, DescriptionLine[]> & {
  ending: string;
  edits?: Partial<Record<SectionName, string>>;
};

export function sectionValue(sections: DescriptionSections, key: SectionName): string {
  return sections.edits?.[key] ?? sections[key].map((line) => line.text).join("\n");
}

export function joinSections(sections: DescriptionSections): string {
  // Textareas normalize endings to LF. Reuse each original separator, including
  // the boundary after an edited section. An untouched blank line is not absent.
  function editedLines(key: SectionName) {
    const original = sections[key];
    const edit = sections.edits?.[key];
    if (edit === undefined || edit === original.map((line) => line.text).join("\n"))
      return original;
    const lines = descriptionLines(edit);
    for (const [i, line] of lines.entries()) {
      line.ending =
        i === lines.length - 1
          ? (original.at(-1)?.ending ?? "")
          : original[i]?.ending || sections.ending;
    }
    return lines;
  }
  const lines = [...editedLines("header"), ...editedLines("body"), ...editedLines("footer")];
  return lines
    .map(
      (line, index) =>
        line.text + (index === lines.length - 1 ? "" : line.ending || sections.ending),
    )
    .join("");
}

// Reuse complete blocks at their respective boundaries. Never match a partial line.
function matchBlocks(
  source: DescriptionLine[],
  header: DescriptionLine[],
  footer: DescriptionLine[],
  restoreOnly = false,
) {
  const hasHeader = header.every((line, index) => source[index]?.text === line.text);
  const end = source.length - footer.length;
  const hasFooter = footer.every((line, index) => source[end + index]?.text === line.text);
  const start = hasHeader ? header.length : 0;
  if (restoreOnly && hasHeader && hasFooter && end < start) {
    return { header: [], body: source, footer: [] };
  }
  const useFooter = hasFooter && end >= start;
  return {
    header: hasHeader ? source.slice(0, start) : restoreOnly ? [] : header,
    body: source.slice(start, useFooter ? end : source.length),
    footer: useFooter ? source.slice(end) : restoreOnly ? [] : footer,
  };
}

function linkValue(text: string, heading: string): string | undefined {
  const match = /^(前の動画|次の動画)\s*[:：]\s*(\S+)$/u.exec(text.trim());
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

type Ambiguity = { previous: boolean; next: boolean };

function expandTemplate(template: DescriptionTemplate, links: PlaylistLinks, ambiguous: Ambiguity) {
  const previous = ambiguous.previous || links.previous === null ? "" : videoLink(links.previous);
  const next =
    ambiguous.next || links.final ? "" : links.next === null ? UNPUBLISHED : videoLink(links.next);
  const rules = [
    {
      heading: "前の動画",
      token: PREVIOUS_TOKEN,
      url: previous,
      varies: ambiguous.previous,
      format: template.previousFormat,
    },
    {
      heading: "次の動画",
      token: NEXT_TOKEN,
      url: next,
      varies: ambiguous.next,
      format: template.nextFormat,
    },
  ].map((rule) => ({
    ...rule,
    value: rule.url && (rule.format ?? URL_TOKEN).replaceAll(URL_TOKEN, () => rule.url),
    dedicated: new Set<DescriptionLine>(),
    used: false,
  }));

  function expandLine(line: DescriptionLine): DescriptionLine[] {
    // Work on the template only. Text introduced by a format is always literal.
    const parts = line.text.split(/(\{\{PREV\}\}|\{\{NEXT\}\})/u);
    if (parts.length === 1) return [line];
    const dedicatedRule = rules.find(
      ({ heading, token, format }) =>
        linkValue(line.text, heading) === token ||
        (line.text.trim() === token && linkValue(format ?? URL_TOKEN, heading) === URL_TOKEN),
    );
    let text = "";
    let literal = parts[0] ?? "";
    for (let i = 1; i < parts.length; i += 2) {
      const rule = rules.find(({ token }) => token === parts[i])!;
      rule.used = true;
      let after = parts[i + 1] ?? "";
      if (rule.value) {
        text += literal + rule.value;
        literal = after;
      } else {
        // Trim only the template separator, never an adjacent format's own line breaks.
        if (i + 2 >= parts.length && !after.trim()) literal = literal.trimEnd();
        else if ((!text && !literal) || /\s$/u.test(literal)) after = after.trimStart();
        literal += after;
      }
    }
    if ((!text && !literal.trim()) || (dedicatedRule && !dedicatedRule.value)) {
      // Still check for old dedicated links when this direction is now absent.
      dedicatedRule?.dedicated.add(line);
      return [];
    }
    text += literal;
    const expanded = descriptionLines(text);
    expanded[expanded.length - 1]!.ending = line.ending;
    for (const part of expanded) dedicatedRule?.dedicated.add(part);
    return expanded;
  }
  const expand = (text: string) => descriptionLines(normalizeTemplate(text)).flatMap(expandLine);
  return { header: expand(template.header), footer: expand(template.footer), rules };
}

export function restoreSections(
  description: string,
  template: DescriptionTemplate,
  links: PlaylistLinks,
  ambiguous: Ambiguity,
): DescriptionSections {
  const source = descriptionLines(description);
  const { header, footer } = expandTemplate(template, links, ambiguous);
  const meaningful = (block: DescriptionLine[]) =>
    block.some((line) => line.text.trim()) ? block : [];
  return {
    ...matchBlocks(source, meaningful(header), meaningful(footer), true),
    ending: source[0]?.ending || "\n",
  };
}

// A Studio edit can change the body without touching the old rendered links.
// Carry forward only complete sections that still match at the same edge.
export function rebaseSections(
  description: string,
  previous: DescriptionSections,
): DescriptionSections | undefined {
  const source = descriptionLines(description);
  const blocks = matchBlocks(source, previous.header, previous.footer, true);
  if (!blocks.header.length && !blocks.footer.length) return undefined;
  return { ...blocks, ending: source[0]?.ending || "\n" };
}

export function generateDraft(
  description: string,
  template: DescriptionTemplate,
  links: PlaylistLinks,
  ambiguous: Ambiguity,
  previous?: DescriptionSections,
): { sections: DescriptionSections; description: string; warnings: string[] } {
  const warnings: string[] = [];
  // A known body may itself repeat the header or contain a single empty line.
  // Do not try to split it again when reformatting an exact saved draft.
  const source = previous
    ? previous.body.map((line) => ({ ...line }))
    : descriptionLines(description);
  const { header, footer, rules } = expandTemplate(template, links, ambiguous);
  const omitted = new Set<DescriptionLine>();
  const managed = new Set<DescriptionLine>();
  const disputed = new Set<DescriptionLine>();
  if (rules.some(({ varies, used }) => varies && used)) {
    warnings.push("同じ動画が複数の位置にあるため、前後リンクは手動で確認してください。");
  }

  const keep = (line: DescriptionLine) => !omitted.has(line);
  function blocks() {
    const body = source.filter(keep);
    const top = header.filter(keep);
    const bottom = footer.filter(keep);
    if (!previous) return matchBlocks(body, top, bottom);
    const reuse = (old: DescriptionLine[], next: DescriptionLine[]) =>
      old.length === next.length && old.every((line, i) => line.text === next[i]?.text)
        ? old
        : next;
    // An unmatched edge can become a complete block after updating a dedicated link.
    const matched = matchBlocks(
      body,
      previous.header.length ? [] : top,
      previous.footer.length ? [] : bottom,
    );
    return {
      header: previous.header.length ? reuse(previous.header, top) : matched.header,
      body: matched.body,
      footer: previous.footer.length ? reuse(previous.footer, bottom) : matched.footer,
    };
  }
  const initial = blocks();
  const body = new Set(initial.body);
  const additions = new Set([...initial.header, ...initial.footer]);
  const candidates = previous ? [...previous.header, ...source, ...previous.footer] : source;
  for (const { heading, dedicated, url, varies } of rules) {
    if (!dedicated.size || varies) continue;
    const matches = candidates.flatMap((line) => {
      const value = linkValue(line.text, heading);
      return value && isVideoLink(value) ? [{ line, value }] : [];
    });
    // Repeated links inside exact template blocks are intentional. Never guess among others.
    if (!matches.some(({ line }) => body.has(line))) continue;
    if (matches.length > 1) {
      for (const { line } of matches) disputed.add(line);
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
  // Keep candidates that would otherwise disappear when a known block changes.
  // Unrelated links in that block still use their new format.
  const retained = new Set([...result.header, ...result.footer]);
  const needsReview = (line: DescriptionLine) => disputed.has(line) && !retained.has(line);
  const sections = {
    ...result,
    body: [
      ...(previous?.header.filter(needsReview) ?? []),
      ...result.body.filter((line) => !managed.has(line)),
      ...(previous?.footer.filter(needsReview) ?? []),
    ],
    ending: previous?.ending || source[0]?.ending || "\n",
  };
  return { sections, description: joinSections(sections), warnings };
}

export function generateDescription(
  source: string,
  template: DescriptionTemplate,
  links: PlaylistLinks,
  ambiguous = { previous: false, next: false },
) {
  const { description, warnings } = generateDraft(source, template, links, ambiguous);
  return { description, warnings };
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
