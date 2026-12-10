import type { PublishedVariable } from '@/shared/api';

/*
 * When the Publications list asks the service again by itself (D-059): while a publication or retraction is on its
 * way to the network, and while the network doesn't answer. Planned again after every answer, a failed one too, so
 * one failed answer doesn't end it; each publication or retraction gets its own time to arrive.
 */

/** While a variable waits for the network to show it, the list is asked again this often … */
export const WAITING_REFRESH_MS = 15_000;
/** … for at most this long per publication or retraction; after that the service calls it missing anyway. */
export const WAITING_REFRESH_LIMIT_MS = 15 * 60_000;
/** While the network doesn't answer, it is asked again this often, so the statuses come back by themselves … */
export const NETWORK_RETRY_MS = 30_000;
/** … for at most this long; then "Try again" asks. */
export const NETWORK_RETRY_LIMIT_MS = 15 * 60_000;
/** After a "not signed in" answer the list is asked again this soon: the page may still be signed in, with the session a
 * password change started. */
export const SESSION_RETRY_MS = 2_000;

/** One publication or retraction on its way to the network, or null for a variable that isn't on its way. */
function waitingKey(entry: PublishedVariable): string | null {
  const { status } = entry.network;
  if (status !== 'waiting' && status !== 'retracting') return null;
  return `${entry.record_id} ${status} ${entry.publications[entry.publications.length - 1]?.nanopub_uri ?? ''}`;
}

/**
 * How long until the list is asked again, in milliseconds, or null when it isn't asked by itself.
 *
 * `seen` holds when each publication or retraction on its way was first seen and is brought up to date here: one that
 * arrived is dropped, a new one starts its own time. `problemSince` is when the network stopped answering, or null.
 */
export function nextRefresh(
  entries: readonly PublishedVariable[] | null,
  seen: Map<string, number>,
  problemSince: number | null,
  now: number,
): number | null {
  const onTheirWay = new Set<string>();
  for (const entry of entries ?? []) {
    const key = waitingKey(entry);
    if (!key) continue;
    onTheirWay.add(key);
    if (!seen.has(key)) seen.set(key, now);
  }
  for (const key of [...seen.keys()]) if (!onTheirWay.has(key)) seen.delete(key);
  if ([...onTheirWay].some((key) => now - (seen.get(key) ?? now) <= WAITING_REFRESH_LIMIT_MS)) return WAITING_REFRESH_MS;
  if (problemSince !== null && now - problemSince <= NETWORK_RETRY_LIMIT_MS) return NETWORK_RETRY_MS;
  return null;
}
