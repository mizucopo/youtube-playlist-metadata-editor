import { URL_TOKEN, type DescriptionTemplate } from "./editor.js";

export const defaultTemplate: Readonly<DescriptionTemplate> = {
  header: "前の動画：{{PREV}}\n次の動画：{{NEXT}}",
  footer: "",
};

const settingPrefix = (name: string) => (channelId: string) =>
  `${name}:${encodeURIComponent(channelId)}:`;
const templatePrefix = settingPrefix("description-template");
const finalVideoPrefix = settingPrefix("playlist-final-video");
const legacyFinalVideoKey = (playlistId: string) => `final-video:${playlistId}`;
const lastKey = (channelId: string) => `last-playlist:${channelId}`;
// Match the IDs accepted by valid_id in src-tauri/src/youtube.rs.
const validId = /^[a-zA-Z0-9_-]+$/u;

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

export function readFinalVideo(channelId: string, playlistId: string): string | null {
  return localStorage.getItem(finalVideoPrefix(channelId) + playlistId);
}

export function readLegacyFinalVideo(
  owned: ReadonlySet<string>,
  playlistId: string,
): string | null {
  if (!owned.has(playlistId) || !validId.test(playlistId)) return null;
  const value = localStorage.getItem(legacyFinalVideoKey(playlistId));
  return value && validId.test(value) ? value : null;
}

export function saveFinalVideo(
  channelId: string,
  playlistId: string,
  videoId: string | null,
  owned?: ReadonlySet<string>,
): void {
  const key = finalVideoPrefix(channelId) + playlistId;
  // If migration failed, retire the legacy value only after saving its replacement
  // or when the owner explicitly clears the selection.
  if (videoId !== null) localStorage.setItem(key, videoId);
  if (owned && readLegacyFinalVideo(owned, playlistId)) {
    localStorage.removeItem(legacyFinalVideoKey(playlistId));
  }
  if (videoId === null) localStorage.removeItem(key);
}

export function migrateFinalVideos(channelId: string, owned: ReadonlySet<string>): void {
  for (const playlistId of owned) {
    const legacy = readLegacyFinalVideo(owned, playlistId);
    if (!legacy) continue;
    const current = readFinalVideo(channelId, playlistId);
    if (current === null) saveFinalVideo(channelId, playlistId, legacy);
    else if (!validId.test(current)) continue;
    // Retire the old value only after a successful write or a newer selection.
    // Otherwise clearing the new selection could bring the old one back.
    localStorage.removeItem(legacyFinalVideoKey(playlistId));
  }
}

export function lastPlaylistId(channelId: string): string | null {
  return localStorage.getItem(lastKey(channelId));
}

export function rememberPlaylist(channelId: string, playlistId: string): void {
  if (lastPlaylistId(channelId) !== playlistId)
    localStorage.setItem(lastKey(channelId), playlistId);
}

function playlistPrefixes(channelId: string): string[] {
  return [templatePrefix(channelId), finalVideoPrefix(channelId)];
}

export function missingPlaylists(channelId: string, owned: ReadonlySet<string>): string[] {
  const prefixes = playlistPrefixes(channelId);
  const ids = new Set<string>();
  for (const key of Object.keys(localStorage)) {
    for (const prefix of prefixes) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
  }
  const last = lastPlaylistId(channelId);
  if (last) ids.add(last);
  return [...ids].filter((id) => validId.test(id) && !owned.has(id));
}

export function forgetPlaylist(channelId: string, playlistId: string): void {
  for (const prefix of playlistPrefixes(channelId)) localStorage.removeItem(prefix + playlistId);
  // The user can open another playlist while the deletion check is in flight.
  if (lastPlaylistId(channelId) === playlistId) localStorage.removeItem(lastKey(channelId));
}
