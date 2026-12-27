// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { readFinalVideo, saveFinalVideo } from "../src/lib/playlist-settings.js";
import { installDialogMethods } from "./dialog.js";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/lib/updater.js", () => ({ startUpdater: () => vi.fn() }));

installDialogMethods();
const ipc = vi.mocked(invoke);
const credentials = { client_id: "test-client", client_secret: "test-secret" };
const actions = ["Esc", "キャンセル"] as const;

let account: HTMLButtonElement;
let dialog: HTMLDialogElement;
let input: HTMLInputElement;
let connect: HTMLButtonElement;
let cancel: HTMLButtonElement;
let error: HTMLElement;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  document.documentElement.innerHTML = readFileSync("index.html", "utf8");
  account = document.querySelector("#account-button")!;
  dialog = document.querySelector("#credentials-dialog")!;
  input = document.querySelector("#credentials-file")!;
  connect = document.querySelector("#connect-button")!;
  cancel = document.querySelector("#cancel-connect")!;
  error = document.querySelector("#credentials-error")!;
  ipc.mockReset().mockResolvedValue(undefined).mockResolvedValueOnce({ status: "disconnected" });
  await import("../src/main.js");
  ipc.mockClear();
  localStorage.setItem("final-video:list", "original");
  account.click();
});

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onSuccess, onError) => {
    resolve = onSuccess;
    reject = onError;
  });
  return { promise, resolve, reject };
}

function selectFile() {
  const contents = JSON.stringify({ installed: credentials });
  const file = new File([contents], "client.json", { type: "application/json" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function submit() {
  // jsdom cannot populate a native FileList for constraint validation.
  expect(connect.disabled).toBe(false);
  input.form!.dispatchEvent(new SubmitEvent("submit", { cancelable: true, submitter: connect }));
}

function dismiss(action: (typeof actions)[number]) {
  expect(dialog.open).toBe(true);
  expect(cancel.disabled).toBe(false);
  if (action === "Esc") {
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  } else cancel.click();
  expect(dialog.open).toBe(false);
  expect(account.disabled).toBe(false);
  expect(account.textContent).toBe("Google に接続");
  expect(localStorage.getItem("final-video:list")).toBe("original");
  expect(localStorage.getItem("saved-google-connection")).toBeNull();
}

it("restores only the current channel's final video after disconnect and reauthorization", async () => {
  const final = document.querySelector<HTMLSelectElement>("#final-video")!;
  const choose = () =>
    document.querySelector<HTMLButtonElement>("#playlist-options button")!.click();
  async function connectAndLoad(id: string) {
    ipc
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ id, title: "チャンネル" })
      .mockResolvedValueOnce([{ id: "list", title: "リスト" }])
      .mockResolvedValueOnce({ id: "list", items: [] });
    selectFile();
    submit();
    await nextTurn();
    choose();
    await nextTurn();
  }

  saveFinalVideo("other", "list", "other-final");
  await connectAndLoad("mine");
  expect(final.value).toBe("original");
  expect(readFinalVideo("mine", "list")).toBe("original");
  account.click();
  document.querySelector<HTMLButtonElement>(".gui-confirm .gui-danger")!.click();
  await nextTurn();
  expect(final.value).toBe("");
  account.click();
  await connectAndLoad("other");
  expect(final.value).toBe("other-final");

  ipc.mockRejectedValueOnce({ status: "reauthorize" });
  choose();
  await nextTurn();
  expect(final.value).toBe("");
  account.click();
  await connectAndLoad("mine");
  expect(final.value).toBe("original");
  expect(readFinalVideo("other", "list")).toBe("other-final");
});

it.each(actions)("distinguishes file picker cancellation from %s in the app", (action) => {
  input.dispatchEvent(new Event("cancel", { bubbles: true }));
  dismiss(action);
  account.click();
  selectFile();
  dismiss(action);
  expect(ipc).not.toHaveBeenCalled();
});

it.each(actions)("ignores a JSON read completed after %s", async (action) => {
  selectFile();
  submit();
  expect(input.disabled).toBe(true);
  dismiss(action);
  account.click();
  await nextTurn();
  expect(ipc).not.toHaveBeenCalled();
  expect(dialog.open).toBe(true);
  expect(connect.disabled).toBe(false);
  expect(input.disabled).toBe(false);
});

it("cancels a late attempt ID without launching authorization", async () => {
  const registration = pending<number>();
  ipc.mockReturnValueOnce(registration.promise);
  selectFile();
  submit();
  await nextTurn();
  expect(ipc).toHaveBeenCalledWith("begin_google_connection");
  dismiss("Esc");
  registration.resolve(7);
  await nextTurn();
  expect(ipc.mock.calls).toEqual([
    ["begin_google_connection"],
    ["cancel_google_connection", { attemptId: 7 }],
  ]);
});

it.each([
  ["Esc", "success"],
  ["キャンセル", "failure"],
] as const)(
  "allows %s during authorization and protects an immediate retry from late %s",
  async (action, result) => {
    const first = pending<void>();
    const retry = pending<void>();
    ipc
      .mockResolvedValueOnce(1)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(new Promise(() => {})) // The UI must not wait for cancellation.
      .mockResolvedValueOnce(2)
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce({ id: "current", title: "再試行" })
      .mockResolvedValueOnce([{ id: "list", title: "リスト" }]);
    selectFile();
    submit();
    await nextTurn();
    expect(ipc).toHaveBeenLastCalledWith("connect_google", { attemptId: 1, credentials });
    expect(connect.textContent).toBe("ブラウザーで認証中…");
    dismiss(action);
    expect(ipc).toHaveBeenLastCalledWith("cancel_google_connection", { attemptId: 1 });
    account.click();
    selectFile();
    submit();
    await nextTurn();
    expect(ipc).toHaveBeenLastCalledWith("connect_google", { attemptId: 2, credentials });
    ipc.mockClear();
    if (result === "success") first.resolve();
    else first.reject(new Error("古い接続のエラー"));
    await nextTurn();
    expect(dialog.open).toBe(true);
    expect(error.hidden).toBe(true);
    expect(connect.disabled).toBe(true);
    expect(input.disabled).toBe(true);
    expect(account.disabled).toBe(true);
    expect(localStorage.getItem("saved-google-connection")).toBeNull();
    retry.resolve();
    await nextTurn();
    expect(ipc.mock.calls).toEqual([
      ["commit_google_connection", { attemptId: 2 }],
      ["list_owned_playlists"],
    ]);
    expect(dialog.open).toBe(false);
    expect(account.textContent).toBe("接続を解除");
    expect(document.querySelector("#account-name")?.textContent).toContain("再試行");
    expect(document.querySelector("#playlist-options button")?.textContent).toBe("リスト");
    expect(localStorage.getItem("saved-google-connection")).toBe("1");
    expect(readFinalVideo("current", "list")).toBe("original");
  },
);

it.each([
  ["Esc", "authentication"],
  ["キャンセル", "persistence"],
] as const)("allows %s after a failure during %s", async (action, phase) => {
  ipc.mockResolvedValueOnce(1);
  if (phase === "persistence") ipc.mockResolvedValueOnce(undefined);
  ipc.mockRejectedValueOnce("接続エラー");
  selectFile();
  submit();
  await nextTurn();
  expect(error.hidden).toBe(false);
  expect(error.textContent).toBe("接続エラー");
  dismiss(action);
  account.click();
  expect(error.hidden).toBe(true);
  expect(input.disabled).toBe(false);
  expect(connect.disabled).toBe(false);
  expect(ipc).not.toHaveBeenCalledWith("disconnect_google");
});
