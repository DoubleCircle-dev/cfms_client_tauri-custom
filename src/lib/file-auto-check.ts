// CFMS Client — Automatic file-update check bridge
//
// The recurring check runs in the Rust `file_auto_check` service, not in this
// Webview: the platform throttles (or freezes) Webview timers as soon as the app
// leaves the foreground, which is exactly when a background check is supposed to
// happen. The service owns the interval, the recursive comparison and — when the
// user enabled it — the downloads.
//
// This module is the typed surface the UI uses to read that state and to follow
// the events the service publishes.

import { invoke } from '#lib/shared/platform/native-core.ts';
import { listen, type UnlistenFn } from '#lib/shared/platform/native-events.ts';
import { isTauriRuntime } from '#lib/tauri-runtime.ts';

/** Emitted with a {@link FileAutoCheckReport} when a background check finishes. */
export const FILE_AUTO_CHECK_EVENT = 'cfms:file-auto-check';

/** Emitted with a {@link FileAutoCheckSchedule} when the timer moves. */
export const FILE_AUTO_CHECK_SCHEDULE_EVENT = 'cfms:file-auto-check-schedule';

/** Emitted with an {@link ExtensionCheckHistoryRecord} when a quiet extension check finishes. */
export const EXTENSION_CHECK_HISTORY_EVENT = 'cfms:extension-check-history';

/**
 * Standardized history record of one extension-initiated (scheduled/quiet) check.
 * Mirrors the Rust `ExtensionCheckHistoryRecord`; `schemaVersion` guards changes.
 */
export interface ExtensionCheckHistoryRecord {
  schemaVersion: 1;
  extensionId: string;
  taskId: string | null;
  account: string;
  /** Server the check ran against. */
  serverAddress: string;
  /** Unix milliseconds. */
  checkedAt: number;
  /** `true` when nothing was found outdated. */
  noUpdates: boolean;
  scope: { kind: 'all' | 'folder'; folderPath: string | null };
  updates: {
    count: number;
    items: { id: string; title: string; path: string; kind: 'added' | 'modified' }[];
    hidden: number;
  };
  /** Content the server refuses to provide access to. */
  denied: {
    count: number;
    items: { id: string; title: string; path: string }[];
    hidden: number;
  };
  dirs: number;
  docs: number;
}

/** One document the background check found to be missing or outdated locally. */
export interface FileAutoCheckItem {
  id: string;
  title: string;
  /** Download-root-relative path, which is also the display path. */
  path: string;
  sha256: string | null;
  /** `true` when a local file already occupies `path` (a replacement). */
  existedLocally: boolean;
  /** Old flattened path used before nested download paths were preserved. */
  legacyPath?: string;
}

export type FileUpdateItemStatus =
  | 'queued'
  | 'updated'
  | 'skipped'
  | 'denied'
  | 'failed'
  | 'current';

/** Outcome of one item in an applied plan. */
export interface FileUpdateItemResult {
  id: string;
  path: string;
  status: FileUpdateItemStatus;
  taskId?: string;
  error?: string;
  /** The item's legacy flattened file was moved to its current path. */
  moved: boolean;
}

/** Result of one background check. */
export interface FileAutoCheckReport {
  /** Account the check ran for. */
  account: string;
  /** Server the check ran against. */
  serverAddress: string;
  checkedAt: number;
  nextCheckAt: number;
  outdated: number;
  denied: number;
  /** Folder the check was limited to (download-root-relative); absent for a full check. */
  scopePath?: string | null;
  deniedItems?: { id: string; title: string; path: string }[];
  dirs: number;
  docs: number;
  items: FileAutoCheckItem[];
  deletions: string[];
  deleted: number;
  /** Whether `deletions` were already handled by the automatic run. */
  deletionsApplied: boolean;
  /** Local files moved from an old flattened path to the current path. */
  moved: number;
  /** Per-document outcomes of the automatic application, when it ran. */
  results: FileUpdateItemResult[];
  /** Whether "download updates immediately" was enabled for this run. */
  autoDownload: boolean;
  downloaded: number;
  downloadFailed: number;
  skipped: number;
}

/** Timer state of the background checker (Unix milliseconds, `0` when idle). */
export interface FileAutoCheckSchedule {
  lastCheckAt: number;
  nextCheckAt: number;
}

/** Everything the UI needs to mirror the background checker. */
export interface FileAutoCheckState {
  report: FileAutoCheckReport | null;
  schedule: FileAutoCheckSchedule;
}

/** A check plan the user confirmed in the interactive flow. */
export interface ApplyFileUpdatesRequest {
  /** Account that produced this plan. */
  account: string;
  /** Server that produced this plan. */
  serverAddress: string;
  items: FileAutoCheckItem[];
  deletions: string[];
  /** Per-document overwrite decisions from the conflict dialog. */
  strategies: Record<string, string>;
  /** Whether the user confirmed deleting local files missing from the server. */
  deleteStale: boolean;
}

/** Outcome of applying one confirmed plan. */
export interface FileUpdateApplyResult {
  queued: number;
  updated: number;
  skipped: number;
  denied: number;
  failed: number;
  deleted: number;
  moved: number;
  /** Per-document outcomes of this application. */
  results: FileUpdateItemResult[];
  /** Download task IDs created by the run. */
  taskIds: string[];
}

/** Read the last report and the current timer state. */
export async function getFileAutoCheckState(): Promise<FileAutoCheckState | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<FileAutoCheckState>('get_file_auto_check_state');
  } catch (error) {
    console.warn('[cfms:check] Could not read the background check state:', error);
    return null;
  }
}

/**
 * Restart the background countdown from now.
 *
 * Used after a manual check, which runs in the Webview: without this the
 * scheduler would fire its own check moments later.
 */
export async function rebaseFileAutoCheckSchedule(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('rebase_file_auto_check_schedule');
  } catch (error) {
    console.warn('[cfms:check] Could not rebase the background check schedule:', error);
  }
}

/**
 * Run the interactive "check now" flow.
 *
 * This uses the same backend walk as the scheduled service, with automatic
 * downloading forced off. The result is a plan: the UI stages it as pending
 * updates and the user confirms when to apply it.
 */
export async function checkFileUpdates(): Promise<FileAutoCheckReport> {
  const report = await invoke<FileAutoCheckReport | null>('check_file_updates');
  if (!report) throw new Error('File update check returned no result');
  return report;
}

/** Apply a plan the user confirmed. */
export async function applyFileUpdates(
  request: ApplyFileUpdatesRequest,
): Promise<FileUpdateApplyResult> {
  const result = await invoke<FileUpdateApplyResult | null>('apply_file_updates', { request });
  if (!result) throw new Error('File update application returned no result');
  return result;
}

/**
 * Subscribe to the background checker's events.
 *
 * Returns the unsubscribe functions, or `null` when the host has no event bridge
 * (a plain browser, or the browser preview's mock IPC).
 */
export async function subscribeFileAutoCheck(
  onReport: (report: FileAutoCheckReport) => void,
  onSchedule: (schedule: FileAutoCheckSchedule) => void,
  onExtensionRecord?: (record: ExtensionCheckHistoryRecord) => void,
): Promise<UnlistenFn[] | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await Promise.all([
      listen<FileAutoCheckReport>(FILE_AUTO_CHECK_EVENT, (event) => onReport(event.payload)),
      listen<FileAutoCheckSchedule>(FILE_AUTO_CHECK_SCHEDULE_EVENT, (event) => onSchedule(event.payload)),
            listen<ExtensionCheckHistoryRecord>(EXTENSION_CHECK_HISTORY_EVENT, (event) => onExtensionRecord?.(event.payload)),
          ]);
  } catch (error) {
    console.warn('[cfms:check] Could not subscribe to the background checker:', error);
    return null;
  }
}
