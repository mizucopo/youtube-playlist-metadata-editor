import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";

import {
  descriptionDiff,
  generateDescription,
  generateDraft,
  joinSections,
  rebaseSections,
  restoreSections,
  sectionValue,
  URL_TOKEN,
  mergeDescription,
  playlistLinks,
  normalizeTemplate,
  videoLink,
  type DescriptionSections,
  type Metadata,
  type PlaylistItem,
  type DescriptionTemplate,
} from "./lib/editor.js";
import {
  defaultTemplate,
  forgetPlaylist,
  lastPlaylistId,
  migrateFinalVideos,
  missingPlaylists,
  readFinalVideo,
  readLegacyFinalVideo,
  readTemplate,
  rememberPlaylist,
  sameTemplate,
  saveFinalVideo,
  saveTemplate,
} from "./lib/playlist-settings.js";
import { mountGui } from "./lib/tauri-gui.js";
import { startUpdater } from "./lib/updater.js";

type Channel = { id: string; title: string };
type ConnectionAttempt = { id?: number };
type Reauthorization = { status: "reauthorize"; message?: string | null };
type GoogleConnection =
  | { status: "connected"; channel: Channel }
  | { status: "disconnected" }
  | Reauthorization
  | { status: "retry"; message?: string | null };
type Playlist = { id: string; items: PlaylistItem[] };
type PlaylistChoice = { id: string; title: string };
type PlaylistChoices =
  | { status: "idle" | "loading" }
  | { status: "ready"; items: PlaylistChoice[]; owned: ReadonlySet<string> }
  | { status: "error"; message: string };
type ApplyResult = { kind: "saved" | "conflict"; metadata: Metadata };
type Outcome = "saved" | "failed" | "conflict";
type GeneratedDescription = {
  sections: DescriptionSections;
  manual: boolean;
  template: DescriptionTemplate;
  source: string;
  description: string;
  warnings: string[];
};
type SavedTemplate = Pick<GeneratedDescription, "description" | "template" | "sections">;
type Draft = {
  videoId: string;
  index: number;
  item: PlaylistItem;
  metadata: Metadata;
  sections: DescriptionSections | null;
  generated: GeneratedDescription | null;
  savedTemplate: SavedTemplate | null;
  stale: boolean;
  warnings: string[];
  conflict: Metadata | null;
  error: string | null;
  saved: boolean;
};

let loadedTemplate = defaultTemplate;
let template = { ...loadedTemplate };
let templateSaveFailed = false;
const descriptionLimitMessage = "概要欄を UTF-8 で 5,000 バイト以内にしてください。";
const encoder = new TextEncoder();
function tooLong(text: string): boolean {
  return text.length > 5000 || (text.length * 3 > 5000 && encoder.encode(text).length > 5000);
}

const savedGoogleConnectionKey = "saved-google-connection";
const reauthorizationNotice =
  "Google の接続が失効したため、未適用の下書きを消去しました。プレイリストの設定は端末に残っています。「Google に接続」から再ログインしてください。";
const privacyLabel = {
  public: "公開済み",
  unlisted: "限定公開",
  private: "非公開",
  unknown: "公開状態不明",
};
const liveLabel = { video: "動画", upcoming: "配信予定", live: "配信中", ended: "配信済み" };
const drafts = new Map<string, Draft>();
const occurrences = new Map<string, number[]>();
const rowRefreshers: (() => void)[] = [];
let channel: Channel | null = null;
let connecting: ConnectionAttempt | null = null;
let restoreStatus: "restoring" | "retry" | null = null;
let playlistChoices: PlaylistChoices = { status: "idle" };
let checkingPlaylists: Channel | null = null;
let playlist: Playlist | null = null;
let finalVideoId: string | null = null;
let busy = false;

function query<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element ${selector}`);
  return element;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  content = "",
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = content;
  return element;
}

function button(label: string, className: string, action: () => void): HTMLButtonElement {
  const element = node("button", className, label);
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}

let clearCopyFeedback: (() => void) | undefined;

function iconButton(label: string, icon: string, action: () => void) {
  const element = button("", "icon-button", action);
  element.setAttribute("aria-label", label);
  element.innerHTML = `
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none"
         stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      ${icon}
    </svg>`;
  const tooltip = node("span", "copy-tooltip", label);
  element.append(tooltip);
  return { element, tooltip };
}

function copyButton(target: "リンク" | "概要欄", text: string): HTMLButtonElement {
  const label = target === "リンク" ? "動画リンクをコピー" : "概要欄をコピー";
  const { element: copy, tooltip } = iconButton(
    label,
    `
      <g class="copy-icon">
        <rect x="3" y="8" width="13" height="13" rx="2" />
        <path d="M8 8V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-3" />
      </g>
      <path class="check-icon" d="m4 12 5 5L20 6" />
    `,
    () => void copyText(),
  );
  copy.classList.add("copy-button");
  tooltip.setAttribute("role", "status");

  async function copyText(): Promise<void> {
    clearCopyFeedback?.();
    let timer: number | undefined;
    const reset = () => {
      window.clearTimeout(timer);
      copy.classList.remove("copied", "copy-failed");
      tooltip.textContent = label;
      clearCopyFeedback = undefined;
    };
    clearCopyFeedback = reset;
    const success = await invoke("copy_text", { text }).then(
      () => true,
      () => false,
    );
    // Only the latest click can show feedback, even if writes finish out of order.
    if (clearCopyFeedback !== reset) return;
    copy.classList.add(success ? "copied" : "copy-failed");
    tooltip.textContent = success
      ? `${target}をコピーしました`
      : `${target}をコピーできませんでした`;
    timer = window.setTimeout(reset, 2000);
  }
  return copy;
}

function fieldLabel(text: string, input?: HTMLInputElement | HTMLTextAreaElement): HTMLElement {
  if (!input) return node("div", "field-label", text);
  const label = node("label", "field-label", text);
  label.htmlFor = input.id;
  return label;
}

const accountButton = query<HTMLButtonElement>("#account-button");
const accountName = query("#account-name");
const accountRetry = query<HTMLButtonElement>("#account-retry");
const playlistPicker = query<HTMLFieldSetElement>("#playlist-picker");
const playlistSearch = query<HTMLInputElement>("#playlist-search");
const playlistOptions = query("#playlist-options");
const playlistPickerStatus = query("#playlist-picker-status");
const playlistRetry = query<HTMLButtonElement>("#playlist-retry");
const finalSelect = query<HTMLSelectElement>("#final-video");
const templateSettings = query<HTMLFieldSetElement>("#template-settings");
const templateError = query("#template-error");
const generateButton = query<HTMLButtonElement>("#generate-button");
const applyAll = query<HTMLButtonElement>("#apply-all-button");
const retry = query<HTMLButtonElement>("#retry-button");
const itemList = query("#playlist-items");
const newItem = query("#new-item");
const notice = query("#notice");
const batchResult = query("#batch-result");
const credentialsDialog = query<HTMLDialogElement>("#credentials-dialog");
const credentialsForm = query<HTMLFormElement>("#credentials-form");
const credentialsFile = query<HTMLInputElement>("#credentials-file");
const credentialsError = query("#credentials-error");
const connectButton = query<HTMLButtonElement>("#connect-button");
const version = await getVersion().catch(() => "");
const gui = mountGui({ main: query("main"), header: query(".intro"), version });
if (!version) gui.versionBadge.remove();
window.addEventListener("pagehide", () => gui.dispose(), { once: true });
let confirmDialog: HTMLDialogElement | undefined;

function displayNotice(message: string, error = false): void {
  notice.hidden = !message;
  notice.classList.toggle("error", error);
  notice.textContent = message;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "操作を完了できませんでした。";
}

function isReauthorizationError(error: unknown): error is Reauthorization {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === "reauthorize"
  );
}

async function confirmAction(
  title: string,
  message: string,
  label: string,
  { details, danger = false }: { details?: HTMLElement; danger?: boolean } = {},
): Promise<boolean> {
  if (confirmDialog?.open) return false;
  return new Promise<boolean>((resolve) => {
    const dialog = gui.confirm({
      title,
      message,
      confirmLabel: label,
      danger,
      onConfirm: () => resolve(true),
    });
    confirmDialog = dialog;
    if (details) {
      const comparison = node("div", "conflict-comparison");
      comparison.append(details);
      dialog.querySelector("footer")!.before(comparison);
    }
    dialog.addEventListener("close", () => {
      if (confirmDialog === dialog) confirmDialog = undefined;
      resolve(false);
      refreshUpdater();
    });
    refreshUpdater();
  });
}

function isChanged(draft: Draft): boolean {
  return (
    draft.item.metadata.title !== draft.metadata.title ||
    draft.item.metadata.description !== draft.metadata.description
  );
}

function rebaseTemplate(saved: SavedTemplate | null, description: string): SavedTemplate | null {
  if (!saved || saved.description === description) return saved;
  const sections = rebaseSections(description, saved.sections);
  return sections ? { template: saved.template, description, sections } : null;
}

// A format-only change can re-expand the links from the same known source.
// Never infer an old template from similar text in a Studio edit.
function savedSections(draft: Draft, source: string): DescriptionSections | undefined {
  const saved = draft.savedTemplate;
  if (
    saved &&
    saved.description === draft.item.metadata.description &&
    saved.template.header === template.header &&
    saved.template.footer === template.footer
  ) {
    return rebaseTemplate(saved, source)?.sections;
  }
  return undefined;
}

function hasManualDescription(draft: Draft): boolean {
  if (!draft.generated) return draft.metadata.description !== draft.item.metadata.description;
  return draft.metadata.description !== draft.generated.description || draft.generated.manual;
}

function ready(draft: Draft): boolean {
  return (
    !draft.conflict &&
    !tooLong(draft.metadata.description) &&
    !draft.warnings.length &&
    !draft.stale &&
    isChanged(draft)
  );
}

function eligible(): Draft[] {
  return [...drafts.values()].filter(ready);
}

function markBusy(value: boolean): void {
  busy = value;
  refreshPlaylist();
}

function refreshPlaylist(): void {
  refreshControls();
  for (const refresh of rowRefreshers) refresh();
}

function refreshControls(): void {
  refreshUpdater();
  const canDisconnect = channel !== null || restoreStatus === "retry";
  accountButton.disabled = busy;
  accountButton.textContent = canDisconnect ? "接続を解除" : "Google に接続";
  if (restoreStatus === "restoring") accountButton.textContent = "接続を復元中…";
  accountButton.classList.toggle("secondary", !canDisconnect);
  accountRetry.hidden = restoreStatus !== "retry";
  accountRetry.disabled = busy;
  accountName.hidden = !channel;
  accountName.textContent = channel ? `ログイン中: ${channel.title}` : "";
  playlistPicker.disabled = busy || !channel;
  finalSelect.disabled = busy;
  templateSettings.disabled = busy || !channel || !playlist;
  generateButton.disabled = templateSettings.disabled || !drafts.size;
  const pending = [...drafts.values()].filter(isChanged).length;
  const targets = eligible();
  const failed = targets.filter((draft) => draft.error).length;
  query("#pending-count").textContent = `未適用 ${pending} 件`;
  applyAll.textContent = `変更のある ${targets.length} 件をまとめて適用`;
  applyAll.disabled = busy || !targets.length;
  retry.textContent = `失敗した ${failed} 件を再試行`;
  retry.hidden = !failed;
  retry.disabled = busy;
  const copy = newItem.querySelector("button");
  if (copy) copy.disabled = busy || copy.dataset.empty === "true";
}

function finalHint(): string {
  if (!finalVideoId) return "一覧の末尾にコピー用の「新規用」が表示されます。";
  if (!playlist?.items.some((item) => item.videoId === finalVideoId)) {
    return "指定した動画は現在の一覧にありません。最終回を選び直せます。";
  }
  return "最終回は「次の動画」の行を省きます。";
}

function renderPlaylistInfo(): void {
  finalSelect.replaceChildren(new Option("指定なし", ""));
  if (playlist) {
    const options = new Set<string>();
    let liveCount = 0;
    let videoCount = 0;
    for (const [index, item] of playlist.items.entries()) {
      if (item.live !== "unknown") {
        if (item.live === "video") videoCount++;
        else liveCount++;
      }
      if (item.videoId && !options.has(item.videoId)) {
        finalSelect.add(
          new Option(`${index + 1}. ${item.metadata.title || item.videoId}`, item.videoId),
        );
        options.add(item.videoId);
      }
    }
    if (finalVideoId && !options.has(finalVideoId)) {
      finalSelect.add(new Option(`一覧にない動画（${finalVideoId}）`, finalVideoId));
    }
    finalSelect.value = finalVideoId ?? "";
    query("#video-count").textContent =
      `${playlist.items.length} 件 · 動画 ${videoCount} / ライブ ${liveCount}`;
  }
}

function renderPlaylist(): void {
  query("#playlist").hidden = !playlist;
  query("#final-setting").hidden = !playlist;
  rowRefreshers.length = 0;
  itemList.replaceChildren();
  batchResult.hidden = true;
  renderPlaylistInfo();
  if (playlist) {
    const fragment = document.createDocumentFragment();
    for (const [index, item] of playlist.items.entries()) fragment.append(renderItem(item, index));
    itemList.append(fragment);
    if (!playlist.items.length)
      itemList.append(node("p", "hint panel empty", "プレイリストは空です。"));
  }
  renderNewItem();
  refreshControls();
}

function videoActions(videoId: string, draft?: Draft): HTMLElement {
  const group = node("div", "video-actions");
  group.append(copyButton("リンク", videoLink(videoId)));
  function openButton(studio: boolean) {
    const { element } = iconButton(
      studio ? "YouTube Studioで編集" : "動画を開く",
      studio
        ? '<path d="M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M16 5l3 3M9 12l9-9a2.1 2.1 0 0 1 3 3l-9 9-4 1z"/>'
        : '<path d="M6 4a1 1 0 0 1 1.5-.9l13 8a1 1 0 0 1 0 1.8l-13 8A1 1 0 0 1 6 20z"/>',
      () => void open(),
    );
    async function open() {
      element.disabled = true;
      try {
        await invoke("open_video", { videoId, studio });
      } catch (error) {
        displayNotice(errorMessage(error), true);
      } finally {
        element.disabled = false;
      }
    }
    return element;
  }
  const documentButton = iconButton(
    "この動画にテンプレートを反映",
    '<path d="M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h4"/>',
    () => {
      if (draft) void generate(draft);
    },
  ).element;
  const refreshButton = iconButton(
    "YouTubeから最新情報を取得",
    '<path d="M21 3v6h-6M3 21v-6h6M21 9a9 9 0 0 0-16-2M3 15a9 9 0 0 0 16 2"/>',
    () => {
      if (draft) void refreshVideo(draft);
    },
  ).element;
  function refresh() {
    documentButton.disabled = busy || !draft || !!draft.conflict;
    refreshButton.disabled = busy || !draft;
  }
  refresh();
  rowRefreshers.push(refresh);
  group.append(openButton(false), openButton(true), documentButton, refreshButton);
  return group;
}

function itemCard(
  index: number,
  item: PlaylistItem,
): {
  card: HTMLElement;
  title: HTMLElement;
  state: HTMLElement;
} {
  const card = node("article", "item");
  const header = node("header", "item-header");
  const identity = node("div", "item-identity");
  const title = node("h3", "", item.metadata.title || "取得できない項目");
  identity.append(node("span", "position", String(index + 1).padStart(2, "0")));
  const live = node("span");
  const privacy = node("span");
  function refreshStatus() {
    live.hidden = item.live === "unknown";
    if (item.live !== "unknown") {
      live.className = item.live === "video" ? "chip" : "chip live";
      live.textContent = liveLabel[item.live];
    }
    privacy.className = `chip ${item.privacy}`;
    privacy.textContent = privacyLabel[item.privacy];
  }
  refreshStatus();
  rowRefreshers.push(refreshStatus);
  identity.append(live, title, privacy);
  if (item.videoId) {
    const draft = drafts.get(item.videoId);
    identity.append(videoActions(item.videoId, draft?.index === index ? draft : undefined));
  }
  const state = node("p", "item-state");
  state.setAttribute("aria-live", "polite");
  header.append(identity, state);
  card.append(header);
  return { card, title, state };
}

function setSectionValue(field: HTMLTextAreaElement, value: string): void {
  if (field.value !== value) field.value = value;
  // The sizing copy includes the last line even if the text ends in a newline.
  const copy = field.nextElementSibling;
  if (copy && copy.textContent !== field.value + "\u200b")
    copy.textContent = field.value + "\u200b";
}

function sectionFields(index: number, onBodyEdit: (value: string) => void) {
  const box = node("div", "description-sections draft-description");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "概要欄");
  const fields = (["header", "body", "footer"] as const).map((key) => {
    const section = node("div", "description-section");
    const field = node("textarea");
    field.rows = 2;
    field.id = `draft-${key}-${index}`;
    const label = node(
      "label",
      "",
      { header: "ヘッダー", body: "ボディ", footer: "フッター" }[key],
    );
    label.htmlFor = field.id;
    if (key === "body") {
      field.addEventListener("input", () => onBodyEdit(field.value));
    } else {
      field.readOnly = true;
      section.classList.add("read-only");
      const badge = node("span", "read-only-badge", "読み取り専用");
      badge.setAttribute("aria-hidden", "true");
      label.append(badge);
    }
    const input = node("div", "section-input");
    const copy = node("span");
    copy.setAttribute("aria-hidden", "true");
    input.append(field, copy);
    section.append(label, input);
    box.append(section);
    return { key, field };
  });
  return { box, fields };
}

function renderItem(item: PlaylistItem, index: number): HTMLElement {
  const { card, title, state } = itemCard(index, item);
  const body = node("div", "comparison item-body");
  const originalTitle = node("div", "original", item.metadata.title);
  const originalTitleField = node("div");
  originalTitleField.append(fieldLabel("タイトル"), originalTitle);
  const originalDescription = node("div", "original description", item.metadata.description);
  const originalDescriptionField = node("div", "description-field");
  originalDescriptionField.append(fieldLabel("概要欄"), originalDescription);
  card.append(body);

  const draft = item.videoId ? drafts.get(item.videoId) : undefined;
  if (!draft || draft.index !== index) {
    const reason =
      item.unavailableReason ??
      (draft ? `同じ動画は ${draft.index + 1} 行目で編集できます。` : "この項目は取得できません。");
    state.textContent = "編集不可";
    const original = node("div");
    original.append(originalTitleField, originalDescriptionField);
    const unavailable = node("div", "draft-column");
    unavailable.append(node("p", "hint", reason));
    body.append(original, unavailable);
    if (draft) {
      rowRefreshers.push(() => {
        title.textContent = draft.item.metadata.title;
        originalTitle.textContent = draft.item.metadata.title;
        originalDescription.textContent = draft.item.metadata.description;
      });
    }
    return card;
  }

  const draftTitle = node("input");
  draftTitle.id = `draft-title-${index}`;
  const draftTitleField = node("div");
  draftTitleField.append(fieldLabel("タイトル", draftTitle), draftTitle);
  const { box, fields } = sectionFields(index, (value) => {
    const sections = draft.sections;
    if (!sections) return;
    draft.sections = { ...sections, edits: { ...sections.edits, body: value } };
    draft.metadata.description = joinSections(draft.sections);
    draft.saved = false;
    draft.error = null;
    refresh();
    refreshControls();
  });
  const draftDescriptionField = node("div", "description-field");
  draftDescriptionField.append(fieldLabel("概要欄"), box);
  const actions = node("div", "item-actions");
  const policy = node("span", "hint");
  const reset = button("下書きを戻す", "text-button", () => {
    resetDraft(draft);
    refresh();
    refreshControls();
  });
  const apply = button("適用", "", () => void save([draft], false));
  actions.append(policy, reset, apply);
  const block = node("div", "block-message");
  const footer = node("div", "draft-footer");
  footer.append(block, actions);
  body.classList.add("split-comparison");
  body.append(
    originalTitleField,
    draftTitleField,
    originalDescriptionField,
    draftDescriptionField,
    footer,
  );

  const diffDetails = node("details", "diff-details");
  const diffSummary = node("summary", "", "概要欄の行差分");
  const diffPanels = node("div", "comparison");
  diffDetails.append(diffSummary, diffPanels);
  diffDetails.addEventListener("toggle", showDiff);
  card.append(diffDetails);
  let displayedBefore: string | undefined;
  let displayedAfter: string | undefined;

  function showDiff(): void {
    if (!diffDetails.open || !draft) return;
    const before = draft.item.metadata.description;
    const after = draft.metadata.description;
    if (before === displayedBefore && after === displayedAfter) return;
    displayedBefore = before;
    displayedAfter = after;
    const diff = descriptionDiff(before, after);
    diffPanels.replaceChildren(diffColumn(diff.before, "before"), diffColumn(diff.after, "after"));
  }

  function refresh(): void {
    if (!draft || !playlist) return;
    policy.textContent = item.privacy === "unlisted" ? "前後リンクの参照先から除外" : "";
    const { metadata } = draft.item;
    title.textContent = metadata.title;
    originalTitle.textContent = metadata.title;
    originalDescription.textContent = metadata.description;
    if (draftTitle.value !== draft.metadata.title) draftTitle.value = draft.metadata.title;
    if (!draft.sections) {
      const { links, ambiguous } = draftLinks(playlist.items, draft);
      draft.sections =
        savedSections(draft, draft.metadata.description) ??
        restoreSections(draft.metadata.description, template, links, ambiguous);
      if (
        !draft.savedTemplate &&
        draft.metadata.description === metadata.description &&
        (draft.sections.header.length || draft.sections.footer.length)
      ) {
        draft.savedTemplate = {
          description: metadata.description,
          template: { ...template },
          sections: draft.sections,
        };
      }
    }
    for (const { key, field } of fields) {
      field.disabled = busy;
      setSectionValue(field, sectionValue(draft.sections, key));
    }
    const titleChanged = metadata.title !== draft.metadata.title;
    const descriptionChanged = metadata.description !== draft.metadata.description;
    draftTitle.classList.toggle("title-changed", titleChanged);
    box.classList.toggle("description-changed", descriptionChanged);
    diffDetails.hidden = !descriptionChanged;
    showDiff();
    state.className = "item-state";
    if (draft.conflict || draft.error) {
      state.classList.add("error");
      state.textContent = draft.conflict ? "YouTube 側で更新あり" : "保存失敗";
    } else if (isChanged(draft)) {
      state.textContent = "未適用";
    } else {
      state.classList.toggle("saved", draft.saved);
      state.textContent = draft.saved ? "保存済み" : "変更なし";
    }
    draftTitle.disabled = busy;
    reset.hidden = !isChanged(draft) && !draft.warnings.length && !draft.stale;
    reset.disabled = busy || !!draft.conflict;
    apply.disabled = busy || !ready(draft);
    renderBlock(block, draft);
  }

  draftTitle.addEventListener("input", () => {
    draft.metadata.title = draftTitle.value;
    draft.saved = false;
    draft.error = null;
    refresh();
    refreshControls();
  });
  rowRefreshers.push(refresh);
  refresh();
  return card;
}

function diffColumn(
  lines: { text: string; kind: string }[],
  side: "before" | "after",
): HTMLElement {
  const panel = node("div", `diff diff-${side}`);
  panel.setAttribute("aria-label", side === "before" ? "編集前の行" : "編集後の行");
  for (const line of lines) {
    const entry = node("div", `diff-line ${line.kind}`);
    let sign = " ";
    if (line.kind === "replaced") sign = "~";
    if (line.kind === "removed") sign = "−";
    if (line.kind === "added") sign = "+";
    entry.append(node("span", "", sign), node("span", "", line.text));
    panel.append(entry);
  }
  return panel;
}

function renderBlock(block: HTMLElement, draft: Draft): void {
  block.replaceChildren();
  block.classList.toggle(
    "error",
    !!draft.conflict || !!draft.error || tooLong(draft.metadata.description),
  );
  if (draft.conflict) {
    const latest = draft.conflict;
    const conflict = node("details");
    conflict.append(node("summary", "", "YouTube 上の最新の内容を確認"));
    conflict.append(
      fieldLabel("タイトル"),
      node("div", "original", latest.title),
      fieldLabel("概要欄"),
      node("div", "original", latest.description),
    );
    const accept = button("最新の内容を基準にする", "secondary", () => {
      if (!conflict.open) {
        conflict.open = true;
        return;
      }
      acceptLatest(draft, latest);
      refreshPlaylist();
    });
    accept.disabled = busy;
    block.append(
      conflict,
      accept,
      node("p", "hint", "最新の内容を左側に反映します。下書きを確認してから適用してください。"),
    );
  } else if (tooLong(draft.metadata.description)) {
    block.textContent = descriptionLimitMessage;
  } else if (draft.stale) {
    block.textContent = "テンプレートまたは前後リンクが変わりました。下書きを再作成してください。";
    if (hasManualDescription(draft)) {
      const keep = button("手入力した下書きを使う", "secondary", () => {
        draft.generated = null;
        draft.stale = false;
        refreshPlaylist();
      });
      keep.disabled = busy;
      block.replaceChildren(
        node(
          "p",
          "",
          "テンプレートまたは前後リンクが変わりました。手入力を残す場合は、リンク先を確認してください。",
        ),
        keep,
      );
    }
  } else if (draft.warnings.length) {
    const list = node("ul");
    for (const warning of draft.warnings) list.append(node("li", "", warning));
    const accept = button("確認済みにする", "secondary", () => {
      draft.warnings = [];
      refreshPlaylist();
    });
    accept.disabled = busy;
    block.append(node("p", "", "照合結果を確認してください。"), list, accept);
  } else if (draft.error) {
    block.textContent = draft.error;
  }
  block.hidden = !block.childNodes.length;
}

function acceptLatest(draft: Draft, latest: Metadata): void {
  const previous = draft.item.metadata;
  if (draft.metadata.title === previous.title) draft.metadata.title = latest.title;
  const regenerate = draft.generated !== null && !draft.stale;
  const manual = manualDescription(draft);
  const merged =
    manual === null ? null : mergeDescription(previous.description, latest.description, manual);
  draft.savedTemplate = rebaseTemplate(draft.savedTemplate, latest.description);
  draft.item.metadata = { ...latest };
  draft.conflict = null;
  draft.error = null;
  draft.generated = null;
  if (merged === null) {
    draft.stale = false;
    draft.warnings = [
      "概要欄の同じ箇所に変更があります。左側の最新内容と下書きの差分を確認してください。",
    ];
    return;
  }
  draft.metadata.description = merged;
  draft.sections = null;
  if (playlist && regenerate) {
    const result = preview(playlist.items, draft, merged);
    setGenerated(draft, result);
  }
}

function renderNewItem(): void {
  newItem.replaceChildren();
  if (!playlist || finalVideoId) return;
  const result = generateDescription(
    "",
    template,
    playlistLinks(playlist.items, playlist.items.length, null),
  );
  if (tooLong(result.description)) result.warnings.push(descriptionLimitMessage);
  const card = node("article", "item new-item");
  const header = node("header", "item-header");
  const identity = node("div", "item-identity");
  identity.append(node("span", "chip", "コピー専用"), node("h3", "", "新規用"));
  header.append(identity);
  const body = node("div", "comparison item-body split-comparison");
  body.append(
    node("p", "hint", "コピーして YouTube Studio の動画・ライブ作成画面に貼り付けてください。"),
  );
  const right = node("div");
  const label = fieldLabel("新規投稿の概要欄");
  const copy = copyButton("概要欄", result.description);
  copy.dataset.empty = String(!result.description || !!result.warnings.length);
  label.append(copy);
  right.append(label, node("div", "original", result.description || "（空欄）"));
  for (const warning of result.warnings) right.append(node("p", "block-message", warning));
  body.append(right);
  card.append(header, body);
  newItem.append(card);
}

function templatesChanged(): void {
  for (const draft of drafts.values()) {
    if (draft.generated !== null) draft.stale = true;
  }
  query("#final-hint").textContent = finalHint();
  renderNewItem();
  refreshPlaylist();
}

const templateKeys = ["previousFormat", "nextFormat", "header", "footer"] as const;

function restorePlaylistSettings(result: Playlist | null): void {
  finalVideoId = null;
  loadedTemplate = defaultTemplate;
  templateSaveFailed = false;
  templateError.hidden = true;
  if (channel && result) {
    try {
      loadedTemplate = readTemplate(channel.id, result.id);
    } catch {
      templateError.textContent = "概要欄テンプレートを読み取れないため、初期値を表示しています。";
      templateError.hidden = false;
    }
    try {
      finalVideoId = readFinalVideo(channel.id, result.id);
      if (finalVideoId === null && playlistChoices.status === "ready") {
        finalVideoId = readLegacyFinalVideo(playlistChoices.owned, result.id);
        if (finalVideoId)
          displayNotice("最終回の設定を移行できませんでした。旧設定を使用しています。", true);
      }
    } catch {
      displayNotice("最終回の設定を読み取れませんでした。", true);
    }
  }
  template = { ...loadedTemplate };
  for (const key of templateKeys) showTemplateField(key);
}

function showTemplateField(key: keyof DescriptionTemplate): HTMLTextAreaElement {
  const field = query<HTMLTextAreaElement>(`#template-${key}`);
  if (key === "header" || key === "footer") setSectionValue(field, template[key]);
  else field.value = template[key] ?? URL_TOKEN;
  return field;
}

function bindTemplate(key: keyof DescriptionTemplate): void {
  const field = showTemplateField(key);
  field.addEventListener("input", () => {
    if (!channel || !playlist) return;
    const section = key === "header" || key === "footer";
    const normalized = section ? normalizeTemplate(field.value) : field.value;
    if (field.value !== normalized) {
      const cursor = normalizeTemplate(field.value.slice(0, field.selectionStart)).length;
      field.value = normalized;
      field.setSelectionRange(cursor, cursor);
    }
    if (section) setSectionValue(field, normalized);
    template[key] = normalized;
    try {
      saveTemplate(channel.id, playlist.id, template);
      templateSaveFailed = false;
      templateError.hidden = true;
    } catch {
      templateSaveFailed = true;
      templateError.textContent = "概要欄テンプレートをこの端末に保存できませんでした。";
      templateError.hidden = false;
    }
    templatesChanged();
  });
}

function draftLinks(items: PlaylistItem[], draft: Draft) {
  const links = playlistLinks(items, draft.index, finalVideoId);
  const ambiguous = { previous: false, next: false };
  for (const index of occurrences.get(draft.videoId) ?? []) {
    if (index === draft.index) continue;
    const other = playlistLinks(items, index, finalVideoId);
    ambiguous.previous ||= other.previous !== links.previous;
    ambiguous.next ||= other.next !== links.next;
  }
  return { links, ambiguous };
}

function preview(
  items: PlaylistItem[],
  draft: Draft,
  source = draft.item.metadata.description,
): GeneratedDescription {
  const { links, ambiguous } = draftLinks(items, draft);
  return {
    source,
    manual: source !== draft.item.metadata.description,
    template: { ...template },
    ...generateDraft(source, template, links, ambiguous, savedSections(draft, source)),
  };
}

function setGenerated(draft: Draft, result: GeneratedDescription): void {
  draft.metadata.description = result.description;
  draft.sections = result.sections;
  draft.generated = result;
  draft.stale = false;
  draft.warnings = result.warnings;
  draft.saved = false;
  draft.error = null;
}

async function generate(single?: Draft): Promise<void> {
  if (busy || !playlist || confirmDialog?.open) return;
  const plans = [];
  let overwritten = 0;
  for (const draft of single ? [single] : drafts.values()) {
    if (draft.conflict) continue;
    const result = preview(playlist.items, draft);
    if (hasManualDescription(draft) && draft.metadata.description !== result.description)
      overwritten++;
    plans.push({ draft, result });
  }
  if (overwritten) {
    const confirmed = single
      ? await confirmAction(
          "概要欄の下書きを上書きしますか？",
          "この動画の概要欄に手動の変更があります。テンプレートを反映すると、その変更は置き換わります。",
          "テンプレートを反映",
        )
      : await confirmAction(
          "下書きを上書きしますか？",
          `手動で編集した下書きが ${overwritten} 件あります。作り直すと、その編集内容は失われます。`,
          "上書きして作成",
        );
    if (!confirmed) return;
  }
  for (const { draft, result } of plans) setGenerated(draft, result);
  refreshPlaylist();
  displayNotice(
    single ? "この動画の概要欄にテンプレートを反映しました。" : "下書きを作成しました。",
  );
}

function manualDescription(draft: Draft): string | null {
  if (!draft.generated) return draft.metadata.description;
  return mergeDescription(
    draft.generated.description,
    draft.generated.source,
    draft.metadata.description,
  );
}

function resetDraft(draft: Draft, sections: DescriptionSections | null = null): void {
  draft.sections = sections;
  draft.metadata = { ...draft.item.metadata };
  draft.generated = null;
  draft.stale = false;
  draft.warnings = [];
  draft.conflict = null;
  draft.error = null;
  draft.saved = false;
}

async function refreshVideo(draft: Draft): Promise<void> {
  if (busy || !playlist || confirmDialog?.open) return;
  markBusy(true);
  try {
    const latest = await invoke<Pick<PlaylistItem, "metadata" | "privacy" | "live">>(
      "refresh_video",
      { videoId: draft.videoId },
    );
    if (
      (["title", "description"] as const).some(
        (key) =>
          draft.metadata[key] !== draft.item.metadata[key] &&
          draft.metadata[key] !== latest.metadata[key],
      ) &&
      !(await confirmAction(
        "下書きを置き換えますか？",
        "この動画の未適用の下書きを YouTube の最新内容に置き換えます。",
        "置き換えて更新",
      ))
    )
      return;

    draft.savedTemplate = rebaseTemplate(draft.savedTemplate, latest.metadata.description);
    const statusChanged = draft.item.privacy !== latest.privacy || draft.item.live !== latest.live;
    for (const index of occurrences.get(draft.videoId) ?? []) {
      const item = playlist.items[index];
      if (item) Object.assign(item, latest);
    }
    resetDraft(draft);
    if (statusChanged) {
      // A newly private or upcoming video must not remain an automatic link target.
      for (const other of drafts.values()) {
        if (!other.generated || other.stale) continue;
        const result = preview(playlist.items, other, other.generated.source);
        if (
          other.generated.description !== result.description ||
          result.warnings.some((warning) => !other.generated?.warnings.includes(warning))
        )
          other.stale = true;
      }
    }
    renderPlaylistInfo();
    renderNewItem();
    displayNotice("この動画の最新情報を取得しました。");
  } catch (error) {
    if (isReauthorizationError(error)) showReauthorization(error);
    else displayNotice(errorMessage(error), true);
  } finally {
    markBusy(false);
  }
}

function conflictTable(draft: Draft, expected: Metadata, latest: Metadata): HTMLElement {
  const table = node("table");
  const heading = table.createTHead().insertRow();
  heading.append(node("th", "", "YouTubeの最新内容"), node("th", "", "このアプリの下書き"));
  const body = table.createTBody();
  for (const key of ["title", "description"] as const) {
    const original = draft.item.metadata[key];
    const edited = original !== draft.metadata[key];
    if (!edited && latest[key] === original && latest[key] === expected[key]) continue;
    const title = key === "title" ? "タイトル" : "概要欄";
    const label = node("th", "", edited ? title : title + "（未編集のため最新内容を維持）");
    label.colSpan = 2;
    body.insertRow().append(label);
    const row = body.insertRow();
    row.insertCell().textContent = latest[key] || "（空欄）";
    row.insertCell().textContent = draft.metadata[key] || "（空欄）";
  }
  return table;
}

async function applyIndividual(draft: Draft): Promise<ApplyResult | null> {
  const original = draft.item.metadata;
  let expected = original;
  // Keep the original edit mask even when a second Studio edit needs another confirmation.
  for (;;) {
    const result = await invoke<ApplyResult>("apply_video", {
      videoId: draft.videoId,
      individual: true,
      expected,
      draft: {
        title: draft.metadata.title === original.title ? expected.title : draft.metadata.title,
        description:
          draft.metadata.description === original.description
            ? expected.description
            : draft.metadata.description,
      },
    });
    if (result.kind === "saved") return result;
    if (
      !(await confirmAction(
        "YouTube側で変更があります",
        "このアプリで編集した項目だけを下書きで上書きしますか？",
        "上書きして適用",
        { details: conflictTable(draft, expected, result.metadata) },
      ))
    )
      return null;
    expected = result.metadata;
  }
}

async function save(targets: Draft[], batch: boolean): Promise<void> {
  if (busy || !targets.length) return;
  markBusy(true);
  displayNotice("");
  const tally: Record<Outcome, number> = { saved: 0, failed: 0, conflict: 0 };
  try {
    for (const draft of targets) {
      try {
        const result = batch
          ? await invoke<ApplyResult>("apply_video", {
              videoId: draft.videoId,
              expected: draft.item.metadata,
              draft: draft.metadata,
            })
          : await applyIndividual(draft);
        if (!result) return;
        if (result.kind === "conflict") {
          draft.conflict = result.metadata;
          tally.conflict++;
        } else {
          if (result.metadata.description !== draft.item.metadata.description) {
            draft.savedTemplate = rebaseTemplate(
              draft.generated ?? draft.savedTemplate,
              result.metadata.description,
            );
          }
          draft.item.metadata = { ...result.metadata };
          resetDraft(
            draft,
            result.metadata.description === draft.metadata.description ? draft.sections : null,
          );
          draft.saved = true;
          tally.saved++;
        }
        draft.error = null;
      } catch (error) {
        if (isReauthorizationError(error)) {
          showReauthorization(error);
          return;
        }
        draft.error = errorMessage(error);
        draft.saved = false;
        tally.failed++;
      }
    }
    if (batch) {
      batchResult.textContent = `保存済み ${tally.saved} 件 · 失敗 ${tally.failed} 件 · 確認が必要 ${tally.conflict} 件`;
      batchResult.hidden = false;
    }
  } finally {
    markBusy(false);
  }
}

async function saveBatch(failedOnly: boolean): Promise<void> {
  if (busy) return;
  const targets = eligible().filter((draft) => !failedOnly || draft.error);
  if (!targets.length) return;
  const label = failedOnly ? "再試行" : "まとめて適用";
  if (
    await confirmAction(
      label,
      `${targets.length} 件のタイトル・概要欄を YouTube に保存します。`,
      label,
    )
  ) {
    await save(targets, true);
  }
}

function setPlaylist(result: Playlist | null): void {
  const previous = result && playlist?.id === result.id ? new Map(drafts) : null;
  playlist = result;
  restorePlaylistSettings(result);
  drafts.clear();
  occurrences.clear();
  if (result) {
    for (const [index, item] of result.items.entries()) {
      const { videoId } = item;
      if (!videoId) continue;
      const positions = occurrences.get(videoId) ?? [];
      positions.push(index);
      occurrences.set(videoId, positions);
      if (item.unavailableReason || drafts.has(videoId)) continue;
      const saved = previous?.get(videoId)?.savedTemplate;
      drafts.set(videoId, {
        videoId,
        item,
        index,
        metadata: { ...item.metadata },
        savedTemplate: rebaseTemplate(saved ?? null, item.metadata.description),
        generated: null,
        sections: null,
        stale: false,
        warnings: [],
        conflict: null,
        error: null,
        saved: false,
      });
    }
  }
  query("#final-hint").textContent = finalHint();
  renderPlaylist();
  renderPlaylistChoices();
}

function resetGoogleConnection(message = "", cleanupPending = false): void {
  channel = null;
  restoreStatus = cleanupPending ? "retry" : null;
  playlistChoices = { status: "idle" };
  playlistSearch.value = "";
  setPlaylist(null);
  try {
    localStorage.removeItem(savedGoogleConnectionKey);
  } catch {
    displayNotice(`${message} Google の接続状態を端末に保存できませんでした。`.trimStart(), true);
    return;
  }
  displayNotice(message, Boolean(message));
}

function showReauthorization(result: Reauthorization): void {
  resetGoogleConnection(
    result.message ? `Google の接続を終了しました。${result.message}` : reauthorizationNotice,
    Boolean(result.message),
  );
}

function rememberGoogleConnection(): void {
  try {
    // The nonsensitive marker lets the next run finish cleanup if the app quit mid-disconnect.
    localStorage.setItem(savedGoogleConnectionKey, "1");
  } catch {
    // The application can still connect when the webview's local storage is unavailable.
  }
}

function wasGoogleConnectionSaved(): boolean {
  try {
    return localStorage.getItem(savedGoogleConnectionKey) !== null;
  } catch {
    return false;
  }
}

function renderPlaylistChoices(): void {
  refreshUpdater();
  const items = playlistChoices.status === "ready" ? playlistChoices.items : [];
  const search = playlistSearch.value.trim().toLowerCase();
  const matches = items.filter(({ title }) => title.toLowerCase().includes(search));
  const titleCounts = new Map<string, number>();
  for (const { title } of items) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  const isDuplicate = (title: string): boolean => (titleCounts.get(title) ?? 0) > 1;

  playlistSearch.disabled = items.length === 0;
  playlistOptions.hidden = matches.length === 0;
  playlistOptions.replaceChildren();
  for (const choice of matches) {
    const option = button(choice.title, "secondary", () => void selectPlaylist(choice.id));
    if (isDuplicate(choice.title)) option.append(node("small", "", choice.id));
    if (choice.id === playlist?.id) {
      option.setAttribute("aria-current", "true");
      option.title = "選択中のプレイリストを再読み込み";
    }
    const row = node("li");
    row.append(option);
    playlistOptions.append(row);
  }
  playlistRetry.hidden = playlistChoices.status !== "error";
  playlistPickerStatus.classList.toggle("error", playlistChoices.status === "error");
  switch (playlistChoices.status) {
    case "idle":
      playlistPickerStatus.textContent =
        "Google に接続すると、所有するプレイリストが表示されます。";
      break;
    case "loading":
      playlistPickerStatus.textContent = "所有プレイリストを取得しています…";
      break;
    case "error":
      playlistPickerStatus.textContent = `所有プレイリストを取得できませんでした。${playlistChoices.message}`;
      break;
    case "ready":
      if (items.length === 0)
        playlistPickerStatus.textContent = "所有するプレイリストはありません。";
      else if (matches.length === 0)
        playlistPickerStatus.textContent = "名前に一致するプレイリストはありません。";
      else playlistPickerStatus.textContent = "候補からプレイリストを選んでください。";
      break;
  }
}

async function checkMissingPlaylists(account: Channel, ids: string[]): Promise<void> {
  if (!ids.length) return;
  checkingPlaylists = account;
  try {
    for (const playlistId of ids) {
      const deleted = await invoke<boolean>("confirm_playlist_deleted", {
        channelId: account.id,
        playlistId,
      });
      if (channel !== account) return;
      if (deleted) {
        try {
          forgetPlaylist(account.id, playlistId);
        } catch {
          displayNotice("削除済みプレイリストの保存設定を消去できませんでした。", true);
          return;
        }
      }
    }
  } catch {
    // A failed check cannot establish deletion. Try again on the next successful listing.
  } finally {
    if (checkingPlaylists === account) checkingPlaylists = null;
    refreshUpdater();
  }
}

async function loadOwnedPlaylists(restoreLast = false): Promise<void> {
  const account = channel;
  if (!account || playlistChoices.status === "loading") return;
  playlistChoices = { status: "loading" };
  renderPlaylistChoices();
  let items: PlaylistChoice[];
  try {
    items = await invoke<PlaylistChoice[]>("list_owned_playlists");
  } catch (error) {
    if (channel !== account) return;
    if (isReauthorizationError(error)) {
      showReauthorization(error);
      return;
    }
    playlistChoices = { status: "error", message: errorMessage(error) };
    renderPlaylistChoices();
    return;
  }
  if (channel !== account) return;
  const owned = new Set(items.map(({ id }) => id));
  playlistChoices = { status: "ready", items, owned };
  try {
    migrateFinalVideos(account.id, owned);
  } catch {
    displayNotice("最終回の設定を移行できませんでした。", true);
  }
  try {
    const last = restoreLast && lastPlaylistId(account.id);
    if (last && owned.has(last)) void selectPlaylist(last);
    void checkMissingPlaylists(account, missingPlaylists(account.id, owned));
  } catch {
    displayNotice("プレイリストの保存設定を読み取れませんでした。", true);
  }
  renderPlaylistChoices();
}

async function selectPlaylist(id: string): Promise<void> {
  if (busy || !channel || confirmDialog?.open) return;
  const account = channel;
  const reloading = id === playlist?.id;
  if (
    (templateSaveFailed || [...drafts.values()].some(isChanged)) &&
    !(await confirmAction(
      reloading ? "プレイリストを再読み込み" : "プレイリストを切り替える",
      templateSaveFailed
        ? "読み込みが完了すると、保存できなかったテンプレートの編集と未適用の下書きは消去されます。"
        : "読み込みが完了すると未適用の下書きは消去されます。",
      reloading ? "再読み込み" : "切り替える",
      { danger: true },
    ))
  )
    return;
  markBusy(true);
  displayNotice("プレイリストを読み込んでいます…");
  try {
    const result = await invoke<Playlist>("load_playlist", { playlistId: id });
    if (channel !== account || result.id !== id)
      throw new Error("プレイリストを確認できませんでした。");
    displayNotice("");
    setPlaylist(result);
    try {
      rememberPlaylist(account.id, id);
    } catch {
      displayNotice("最後に開いたプレイリストをこの端末に保存できませんでした。", true);
    }
  } catch (error) {
    if (isReauthorizationError(error)) {
      showReauthorization(error);
    } else {
      displayNotice(errorMessage(error), true);
    }
  } finally {
    markBusy(false);
  }
}

async function restoreGoogle(): Promise<void> {
  restoreStatus = "restoring";
  markBusy(true);
  displayNotice("");
  const result = await invoke<GoogleConnection>("restore_google").catch((): GoogleConnection => ({
    status: "retry",
  }));
  restoreStatus = null;
  switch (result.status) {
    case "connected":
      channel = result.channel;
      rememberGoogleConnection();
      void loadOwnedPlaylists(true);
      break;
    case "reauthorize":
      showReauthorization(result);
      break;
    case "retry":
      restoreStatus = "retry";
      displayNotice(
        result.message ??
          "Google の接続を復元できませんでした。通信状況や OS の認証情報の保管設定を確認して再試行してください。",
        true,
      );
      break;
    case "disconnected":
      if (wasGoogleConnectionSaved()) resetGoogleConnection();
      break;
  }
  markBusy(false);
}

async function toggleAccount(): Promise<void> {
  if (busy) return;
  if (!channel && restoreStatus !== "retry") {
    credentialsForm.reset();
    credentialsError.hidden = true;
    credentialsDialog.showModal();
    refreshUpdater();
    return;
  }
  if (
    !(await confirmAction(
      "Google の接続を解除",
      "Google Cloud プロジェクトへのアクセス許可を取り消し、未適用の下書きを消去します。保存済みの概要欄テンプレート、最終回の設定、前回の選択は端末に残ります。",
      "許可を取り消す",
      { danger: true },
    ))
  )
    return;
  markBusy(true);
  try {
    await invoke("disconnect_google");
    resetGoogleConnection();
  } catch (error) {
    if (isReauthorizationError(error)) {
      showReauthorization(error);
    } else {
      displayNotice(errorMessage(error), true);
    }
  } finally {
    markBusy(false);
  }
}

function finishConnecting(): void {
  connecting = null;
  connectButton.textContent = "ブラウザーで認証";
  connectButton.disabled = false;
  credentialsFile.disabled = false;
  markBusy(false);
}

function cancelAttempt(attemptId: number): void {
  // Only an explicit commit can save credentials, even if this notification fails.
  void invoke("cancel_google_connection", { attemptId }).catch(() => {});
}

function cancelConnection(): void {
  if (!credentialsDialog.open) return;
  const attempt = connecting;
  if (attempt) finishConnecting();
  credentialsForm.reset();
  credentialsDialog.close();
  if (attempt?.id !== undefined) cancelAttempt(attempt.id);
}

async function connect(): Promise<void> {
  const file = credentialsFile.files?.[0];
  if (!file || busy || !credentialsDialog.open) return;
  const attempt: ConnectionAttempt = {};
  connecting = attempt;
  markBusy(true);
  connectButton.disabled = true;
  credentialsFile.disabled = true;
  credentialsError.hidden = true;
  try {
    let installed: Record<string, unknown> | undefined;
    try {
      const config = JSON.parse(await file.text()) as {
        installed?: Record<string, unknown>;
      } | null;
      installed = config?.installed;
    } catch {
      throw new Error("OAuth クライアント JSON を読み取れませんでした。");
    }
    if (connecting !== attempt) return;
    if (typeof installed?.client_id !== "string" || typeof installed.client_secret !== "string") {
      throw new Error("デスクトップ アプリ用の OAuth クライアント JSON を選んでください。");
    }
    connectButton.textContent = "ブラウザーで認証中…";
    const attemptId = await invoke<number>("begin_google_connection");
    if (connecting !== attempt) {
      cancelAttempt(attemptId);
      return;
    }
    attempt.id = attemptId;
    await invoke<void>("connect_google", {
      attemptId,
      credentials: { client_id: installed.client_id, client_secret: installed.client_secret },
    });
    if (connecting !== attempt) return;
    // End the cancellable phase before starting the OS credential write.
    credentialsDialog.close();
    accountButton.textContent = "接続を保存中…";
    channel = await invoke<Channel>("commit_google_connection", { attemptId });
    rememberGoogleConnection();
    credentialsForm.reset();
    displayNotice(`${channel.title} に接続しました。`);
    void loadOwnedPlaylists();
  } catch (error) {
    if (connecting !== attempt) return;
    credentialsError.textContent = errorMessage(error);
    credentialsError.hidden = false;
    if (!credentialsDialog.open) credentialsDialog.showModal();
  } finally {
    if (connecting === attempt) finishConnecting();
  }
}

accountButton.addEventListener("click", () => void toggleAccount());
accountRetry.addEventListener("click", () => {
  if (!busy && restoreStatus === "retry") void restoreGoogle();
});
query("#cancel-connect").addEventListener("click", cancelConnection);
credentialsDialog.addEventListener("cancel", (event) => {
  // Cancelling the native file picker also bubbles a cancel event.
  if (event.target !== credentialsDialog) return;
  event.preventDefault();
  cancelConnection();
});
credentialsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void connect();
});
playlistSearch.addEventListener("input", renderPlaylistChoices);
playlistRetry.addEventListener("click", () => void loadOwnedPlaylists());
for (const key of templateKeys) bindTemplate(key);
finalSelect.addEventListener("change", () => {
  if (!channel || !playlist || playlistChoices.status !== "ready") return;
  finalVideoId = finalSelect.value || null;
  try {
    saveFinalVideo(channel.id, playlist.id, finalVideoId, playlistChoices.owned);
  } catch {
    displayNotice("最終回の設定を保存できませんでした。", true);
  }
  templatesChanged();
});
generateButton.addEventListener("click", () => void generate());
applyAll.addEventListener("click", () => void saveBatch(false));
retry.addEventListener("click", () => void saveBatch(true));
const refreshUpdater = startUpdater(
  () =>
    busy ||
    playlistChoices.status === "loading" ||
    checkingPlaylists !== null ||
    credentialsDialog.open ||
    confirmDialog?.open ||
    [...drafts.values()].some((draft) => isChanged(draft) || draft.conflict !== null) ||
    templateSaveFailed ||
    !sameTemplate(template, loadedTemplate),
  version ? { gui } : {},
);
credentialsDialog.addEventListener("close", refreshUpdater);
renderPlaylistChoices();
void restoreGoogle();
