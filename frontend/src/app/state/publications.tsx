import * as React from 'react';

import { registerWork } from '@/lib/leaving';
import { PUBLISHED_NANOPUBS_KEY, REMEMBERED_ORCID_KEY, writeString } from '@/lib/storage';
import { AuthRequiredError, fetchPublications, type NetworkProblemInfo, type PublishedVariable } from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { nextRefresh, SESSION_RETRY_MS } from './publicationRefresh';

/*
 * The signed-in account's published variables, from the service, with each one's status from the nanopub network
 * (D-059). The service knows whose a variable is; the network says which version is current and whether it was
 * retracted. Nothing is kept in the browser, so the list is the same on every device; the list the previous pages
 * kept in browser storage is no longer read, and "Sign out and clear this browser" still removes it.
 *
 * Two kinds of trouble stay apart: `loadError` is this service not answering, `networkProblem` is the network not
 * answering while the service did (the list is then the service's, every status unknown).
 */

interface PublicationsValue {
  /** The account's variables, most recently published first; null before the first answer. */
  entries: PublishedVariable[] | null;
  loading: boolean;
  /** This service could not give the list. */
  loadError: string | null;
  /** The network could not be asked; the list is this service's and every status is unknown. */
  networkProblem: NetworkProblemInfo | null;
  /** Ask the service again, as after publishing or retracting. */
  refresh: () => Promise<void>;
}

const PublicationsContext = React.createContext<PublicationsValue | null>(null);

export function usePublications(): PublicationsValue {
  const value = React.useContext(PublicationsContext);
  if (!value) throw new Error('usePublications must be used inside PublicationsProvider');
  return value;
}

export function PublicationsProvider({ children }: { children: React.ReactNode }) {
  const { user, recorded, runQuietly } = useAuth();
  const [entries, setEntries] = React.useState<PublishedVariable[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [networkProblem, setNetworkProblem] = React.useState<NetworkProblemInfo | null>(null);
  const requests = React.useRef(0);
  // Answers so far, so asking again is planned after each one, a failed one too.
  const [answers, setAnswers] = React.useState(0);
  // The last answer said "not signed in".
  const [notSignedIn, setNotSignedIn] = React.useState(false);
  // When each publication or retraction was first seen on its way, and since when the network hasn't answered.
  const waitingSince = React.useRef(new Map<string, number>());
  const problemSince = React.useRef<number | null>(null);
  const accountId = recorded ? user?.id ?? null : null;
  // The account now, for answers that arrive after it changed.
  const accountRef = React.useRef(accountId);
  accountRef.current = accountId;

  const refresh = React.useCallback(async () => {
    const serial = ++requests.current;
    const account = accountId;
    if (account === null) {
      setEntries(null);
      setLoadError(null);
      setNetworkProblem(null);
      setLoading(false);
      return;
    }
    // Only the latest request for the account still signed in may change the list.
    const outdated = () => serial !== requests.current || account !== accountRef.current;
    setLoading(true);
    try {
      // A session that ended on its own is told by the header, not by a sign-in prompt over the page.
      const answer = await runQuietly(() => fetchPublications());
      if (outdated()) return;
      setEntries(answer.publications);
      setNetworkProblem(answer.network_problem);
      setLoadError(null);
      setNotSignedIn(false);
    } catch (error) {
      if (outdated()) return;
      console.error(error);
      // A real sign-out empties the list when the account changes (below). An answer for the session a password change
      // replaced leaves the page signed in: the list stays as it was and is asked again with the new session.
      setNotSignedIn(error instanceof AuthRequiredError);
      if (error instanceof AuthRequiredError) return;
      setLoadError(error instanceof Error && error.message ? error.message : 'Could not load your publications.');
      // This service did not answer, so nothing it said about the network still stands.
      setNetworkProblem(null);
    } finally {
      if (serial === requests.current) {
        setLoading(false);
        setAnswers((count) => count + 1);
      }
    }
  }, [accountId, runQuietly]);

  // Another account, or none: what was listed is not theirs. A request the page made for the new account in this
  // same render runs on; answers for the account before are dropped when they arrive (see `outdated`).
  const shownFor = React.useRef(accountId);
  React.useEffect(() => {
    if (shownFor.current === accountId) return;
    shownFor.current = accountId;
    setEntries(null);
    setLoadError(null);
    setNetworkProblem(null);
    setNotSignedIn(false);
    waitingSince.current.clear();
    problemSince.current = null;
  }, [accountId]);

  // A publication or retraction on its way to the network is asked about again until it shows, each for a while;
  // so is the list while the network doesn't answer, and soon after a "not signed in" answer. Planned again after every
  // answer, so a failed one doesn't end it.
  React.useEffect(() => {
    const now = Date.now();
    if (!networkProblem) problemSince.current = null;
    else problemSince.current ??= now;
    const delay = notSignedIn ? SESSION_RETRY_MS : nextRefresh(entries, waitingSince.current, problemSince.current, now);
    if (delay === null) return;
    const handle = window.setTimeout(() => void refresh(), delay);
    return () => window.clearTimeout(handle);
  }, [answers, entries, networkProblem, notSignedIn, refresh]);

  // "Sign out and clear this browser" empties the list, with the remembered iD and what older pages stored.
  React.useEffect(() => registerWork({
    clear: () => {
      requests.current += 1;
      setEntries(null);
      setLoadError(null);
      setNetworkProblem(null);
      setLoading(false);
      setNotSignedIn(false);
      waitingSince.current.clear();
      problemSince.current = null;
      writeString(PUBLISHED_NANOPUBS_KEY, null);
      writeString(REMEMBERED_ORCID_KEY, null);
    },
  }), []);

  const value = React.useMemo<PublicationsValue>(
    () => ({ entries, loading, loadError, networkProblem, refresh }),
    [entries, loadError, loading, networkProblem, refresh],
  );

  return <PublicationsContext.Provider value={value}>{children}</PublicationsContext.Provider>;
}
