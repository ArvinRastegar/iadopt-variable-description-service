/*
 * Browser storage used by the app. Every read and write is guarded: storage can be missing or
 * throw (private windows, blocked site data), and the app must keep working without it.
 */

/**
 * Where the previous pages kept the publications of one browser. The account's list comes from the service now;
 * the key is only removed, by "Sign out and clear this browser".
 */
export const PUBLISHED_NANOPUBS_KEY = 'iadopt-published-nanopubs';
export const WORKSPACE_DRAFT_KEY = 'iadopt-workspace-draft';
/** The person's drafts that variables opened from Similar variables took the place of, newest first. */
export const WORKSPACE_KEPT_DRAFTS_KEY = 'iadopt-workspace-kept-drafts';
export const THEME_KEY = 'iadopt-theme';
export const REMEMBERED_ORCID_KEY = 'iadopt-creator-orcid';

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** False when the browser refuses to store it, as when its storage is full or switched off. */
export function writeJson(key: string, value: unknown): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Storage is a convenience here; failing to save must not break the page.
    return false;
  }
}

export function readString(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeString(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // See writeJson.
  }
}
