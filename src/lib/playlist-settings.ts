import type { DescriptionTemplate } from "./editor.js";

export const defaultTemplate: Readonly<DescriptionTemplate> = {
  header: "前の動画：{{PREV}}\n次の動画：{{NEXT}}",
  footer: "",
};

const templatePrefix = (channelId: string) =>
  `description-template:${encodeURIComponent(channelId)}:`;
const lastKey = (channelId: string) => `last-playlist:${channelId}`;

export function readTemplate(channelId: string, playlistId: string): DescriptionTemplate {
  const raw = localStorage.getItem(templatePrefix(channelId) + playlistId);
  if (raw === null) return { ...defaultTemplate };
  const saved = JSON.parse(raw) as Partial<DescriptionTemplate> | null;
  if (typeof saved?.header !== "string" || typeof saved.footer !== "string") {
    throw new Error("保存した概要欄テンプレートの形式が正しくありません。");
  }
  return { header: saved.header, footer: saved.footer };
}

export function saveTemplate(
  channelId: string,
  playlistId: string,
  { header, footer }: DescriptionTemplate,
): void {
  const key = templatePrefix(channelId) + playlistId;
  if (header === defaultTemplate.header && footer === defaultTemplate.footer) {
    localStorage.removeItem(key);
  } else {
    localStorage.setItem(key, JSON.stringify({ header, footer }));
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
