import { URL_TOKEN, type DescriptionTemplate } from "./editor.js";

export const defaultTemplate: Readonly<DescriptionTemplate> = {
  header: "前の動画：{{PREV}}\n次の動画：{{NEXT}}",
  footer: "",
};

const templatePrefix = (channelId: string) =>
  `description-template:${encodeURIComponent(channelId)}:`;
const lastKey = (channelId: string) => `last-playlist:${channelId}`;

const formatKeys = ["previousFormat", "nextFormat"] as const;

export function sameTemplate(a: DescriptionTemplate, b: DescriptionTemplate): boolean {
  return (
    a.header === b.header &&
    a.footer === b.footer &&
    formatKeys.every((key) => (a[key] ?? URL_TOKEN) === (b[key] ?? URL_TOKEN))
  );
}

function templateFields(saved: Partial<DescriptionTemplate> | null): DescriptionTemplate {
  if (
    typeof saved?.header !== "string" ||
    typeof saved.footer !== "string" ||
    formatKeys.some((key) => saved[key] !== undefined && typeof saved[key] !== "string")
  ) {
    throw new Error("保存した概要欄テンプレートの形式が正しくありません。");
  }
  const template: DescriptionTemplate = { header: saved.header, footer: saved.footer };
  for (const key of formatKeys) {
    const format = saved[key];
    if (format !== undefined && format !== URL_TOKEN) template[key] = format;
  }
  return template;
}

export function readTemplate(channelId: string, playlistId: string): DescriptionTemplate {
  const raw = localStorage.getItem(templatePrefix(channelId) + playlistId);
  if (raw === null) return { ...defaultTemplate };
  return templateFields(JSON.parse(raw) as Partial<DescriptionTemplate> | null);
}

export function saveTemplate(
  channelId: string,
  playlistId: string,
  template: DescriptionTemplate,
): void {
  const key = templatePrefix(channelId) + playlistId;
  if (sameTemplate(template, defaultTemplate)) {
    localStorage.removeItem(key);
  } else {
    localStorage.setItem(key, JSON.stringify(templateFields(template)));
  }
}

export function lastPlaylistId(channelId: string): string | null {
  return localStorage.getItem(lastKey(channelId));
}

export function rememberPlaylist(channelId: string, playlistId: string): void {
  if (lastPlaylistId(channelId) !== playlistId)
    localStorage.setItem(lastKey(channelId), playlistId);
}

export function missingPlaylists(channelId: string, owned: Set<string>): string[] {
  const prefix = templatePrefix(channelId);
  const ids = new Set<string>();
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
  }
  const last = lastPlaylistId(channelId);
  if (last) ids.add(last);
  return [...ids].filter((id) => !owned.has(id));
}

export function forgetPlaylist(channelId: string, playlistId: string): void {
  localStorage.removeItem(templatePrefix(channelId) + playlistId);
  // The user can open another playlist while the deletion check is in flight.
  if (lastPlaylistId(channelId) === playlistId) localStorage.removeItem(lastKey(channelId));
}
