import * as React from 'react';
import { CopyIcon, ExternalLinkIcon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Segmented, SegmentedItem } from '@/components/ui/controls';
import { Callout, Pill, Spinner } from '@/components/ui/feedback';
import { Input } from '@/components/ui/fields';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { registerWork } from '@/lib/leaving';
import {
  AuthRequiredError,
  NetworkError,
  resolvePublication,
  retractOwnPublication,
  type NetworkStatusName,
  type PublishedVariable,
} from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { NetworkProblem, networkAdvice, networkTitle, shortNanopub } from '../components/NetworkProblem';
import { notOpenedToast, useOpenPublished } from '../components/OpenPublished';
import { OrcidPicker, useOrcidChoice } from '../components/OrcidPicker';
import { OpeningWaits } from '../components/StopDecomposition';
import { navigate } from '../router';
import { usePublications } from '../state/publications';
import { useWorkspace } from '../state/workspace';

/*
 * The account's published variables, on every device it signs in on. This service lists whose they are;
 * the nanopub network says which version is current and whether one was retracted, so each status is the
 * network's. A variable that was replaced or retracted stays listed with its earlier versions.
 */

type Filter = 'all' | 'published' | 'retracted';

const STATUS: Record<NetworkStatusName, { label: string; tone: 'success' | 'info' | 'warning' | 'neutral' | 'danger'; hint: string }> = {
  current: { label: 'Published', tone: 'success', hint: 'The network holds this as the current version.' },
  waiting: { label: 'Waiting for the network', tone: 'info', hint: 'Published moments ago; the network doesn’t show it yet. This page checks again by itself.' },
  missing: { label: 'Not shown by the network', tone: 'warning', hint: 'Published a while ago, and the network still doesn’t show it. Try again later.' },
  retracting: { label: 'Retraction on its way', tone: 'info', hint: 'Retracted moments ago; the network doesn’t show it yet. This page checks again by itself.' },
  retracted: { label: 'Retracted', tone: 'neutral', hint: 'Withdrawn: the network lists no current version. It stays readable, and you can start a new variable from a copy.' },
  forked: { label: 'Two current versions', tone: 'warning', hint: 'The network holds two current versions, so no new version can replace one. Ask an admin to retract the one you don’t want.' },
  unknown: { label: 'Status unknown', tone: 'neutral', hint: 'The network could not be asked just now.' },
};

function formatDate(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** The nanopublication a row points at: the current version, else this service's latest one. */
function currentNanopub(entry: PublishedVariable): string {
  return entry.network.head ?? entry.publications[entry.publications.length - 1]?.nanopub_uri ?? '';
}

function editable(entry: PublishedVariable): boolean {
  return entry.network.status === 'current' || entry.network.status === 'waiting';
}

export function PublicationsPage() {
  const auth = useAuth();
  const { entries, loading, loadError, networkProblem, refresh } = usePublications();
  const published = useOpenPublished();
  const { contentMark } = useWorkspace();
  const [filter, setFilter] = React.useState<Filter>('all');
  const [query, setQuery] = React.useState('');
  const [target, setTarget] = React.useState<PublishedVariable | null>(null);
  const [opening, setOpening] = React.useState<string | null>(null);

  // Asked when the page opens, and again for another account.
  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  // "Sign out and clear this browser" also empties the search and closes the retraction.
  React.useEffect(() => registerWork({
    clear: () => {
      setQuery('');
      setFilter('all');
      setTarget(null);
    },
  }), []);

  const list = entries ?? [];
  const counts = {
    all: list.length,
    published: list.filter((entry) => entry.network.status !== 'retracted').length,
    retracted: list.filter((entry) => entry.network.status === 'retracted').length,
  };
  const needle = query.trim().toLowerCase();
  const shown = list.filter((entry) => {
    if (filter === 'published' && entry.network.status === 'retracted') return false;
    if (filter === 'retracted' && entry.network.status !== 'retracted') return false;
    if (!needle) return true;
    return [entry.label, entry.variable_uri, ...entry.publications.map((p) => p.nanopub_uri)].some((value) => value?.toLowerCase().includes(needle));
  });
  // An account waiting for approval asks an admin to retract (it lacks `retract_own`).
  const canRetract = Boolean(auth.user) && auth.retractRefusal === null;
  const retractHint = auth.user && auth.retractRefusal && list.some(editable) ? auth.retractRefusal : null;

  async function openForEdit(entry: PublishedVariable) {
    setOpening(entry.record_id);
    try {
      await published.edit(entry.record_id);
    } finally {
      setOpening(null);
    }
  }

  async function openCopy(entry: PublishedVariable) {
    setOpening(entry.record_id);
    const mark = contentMark();
    try {
      const found = await auth.runProtected(() => resolvePublication(currentNanopub(entry)), 'open a published variable');
      // As for a new version: what changed while the network was asked, such as a decomposition that began, stays.
      if (mark !== contentMark()) {
        notOpenedToast();
        return;
      }
      await published.copy(found.turtle, entry.network.status === 'retracted' ? 'retracted' : 'forked');
    } catch (error) {
      console.error(error);
      if (error instanceof NetworkError) toast.warning('The nanopublication network didn’t answer', { description: error.message });
      else if (!(error instanceof AuthRequiredError)) toast.error(error instanceof Error ? error.message : 'Could not open the copy.');
    } finally {
      setOpening(null);
    }
  }

  return (
    <main id="main" className="mx-auto flex w-full max-w-[1200px] flex-1 flex-col gap-[22px] px-5 pt-9 pb-16">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="m-0 text-[28px] leading-[34px] font-[650] tracking-[-0.025em]">Publications</h1>
          <p className="m-0 max-w-2xl text-text-2">
            The variables you published, on every device you sign in on. Which version is current, and whether one was retracted, comes from the nanopublication network.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {auth.recorded && (
            <Button variant="outline" disabled={loading} onClick={() => void refresh()}>
              {loading ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}Check again
            </Button>
          )}
          <Button asChild>
            <a href="#/" className="text-primary-foreground no-underline"><PlusIcon aria-hidden="true" />New variable</a>
          </Button>
        </div>
      </div>

      {auth.user && <OpeningWaits />}
      {auth.user && <KeptDrafts />}

      {!auth.user ? (
        <Callout tone="info" title="Sign in to see your publications">
          Your publications are kept with your account, so they show on every device you sign in on.
          <div className="mt-2"><Button size="sm" onClick={() => auth.openSignIn('see your publications')}>Sign in</Button></div>
        </Callout>
      ) : !auth.recorded ? (
        <Callout tone="info" title="Publications need an account">
          {auth.recordRefusal ?? 'Sign-in is switched off on this deployment, so nothing is published from it.'}
        </Callout>
      ) : (
        <>
          {networkProblem && (
            <NetworkProblem
              message={networkProblem.message}
              action={<Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh()}>Try again</Button>}
            >
              Your variables are listed from this service. Their status shows as soon as the network answers again; nothing is lost.
            </NetworkProblem>
          )}
          {loadError && (
            <Callout tone="danger" title="This service couldn’t load your publications">
              <span className="block break-words">{loadError}</span>
              <div className="mt-2"><Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh()}>Try again</Button></div>
            </Callout>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented type="single" value={filter} onValueChange={(value) => value && setFilter(value as Filter)} aria-label="Filter by status">
              <SegmentedItem value="all">All <span className="font-medium text-muted-foreground">{counts.all}</span></SegmentedItem>
              <SegmentedItem value="published">Published <span className="font-medium text-muted-foreground">{counts.published}</span></SegmentedItem>
              <SegmentedItem value="retracted">Retracted <span className="font-medium text-muted-foreground">{counts.retracted}</span></SegmentedItem>
            </Segmented>
            <div className="relative w-full max-w-[340px]">
              <SearchIcon className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden="true" />
              <label htmlFor="publication-search" className="sr-only">Search publications</label>
              <Input id="publication-search" type="search" placeholder="Search by label or identifier" className="pl-9" value={query} onChange={(event) => setQuery(event.target.value)} />
            </div>
          </div>

          {retractHint && <p className="m-0 text-[13px] text-muted-foreground">Retracting isn’t open to this account. {retractHint}</p>}

          <div className="overflow-x-auto rounded-[14px] border border-border bg-surface shadow-xs">
            {entries === null ? (
              <div className="flex items-center justify-center gap-2 px-6 py-14 text-muted-foreground" role="status">
                {loadError ? 'Nothing to show.' : <><Spinner />Loading your publications…</>}
              </div>
            ) : shown.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-6 py-14 text-center">
                <div className="font-semibold">{list.length ? 'Nothing matches' : 'No publications yet'}</div>
                <p className="m-0 max-w-md text-[13px] text-muted-foreground">
                  {list.length ? 'Try another search or filter.' : 'Variables you publish are listed here, so you can make new versions of them or retract them, from any device.'}
                </p>
              </div>
            ) : (
              <table className="w-full min-w-[960px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-border bg-surface-2 text-xs font-semibold text-muted-foreground">
                    <th scope="col" className="px-[18px] py-[11px] font-semibold">Variable</th>
                    <th scope="col" className="px-3 py-[11px] font-semibold">Current version</th>
                    <th scope="col" className="px-3 py-[11px] font-semibold">Published</th>
                    <th scope="col" className="px-3 py-[11px] font-semibold">Status</th>
                    <th scope="col" className="px-[18px] py-[11px] text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((entry) => (
                    <PublicationRow
                      key={entry.record_id}
                      entry={entry}
                      busy={opening === entry.record_id}
                      canRetract={canRetract}
                      onEdit={() => void openForEdit(entry)}
                      onCopy={() => void openCopy(entry)}
                      onRetract={() => setTarget(entry)}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      <RetractSheet
        target={target}
        onClose={() => setTarget(null)}
        onDone={() => {
          setTarget(null);
          void refresh();
        }}
      />
    </main>
  );
}

function PublicationRow({
  entry,
  busy,
  canRetract,
  onEdit,
  onCopy,
  onRetract,
}: {
  entry: PublishedVariable;
  busy: boolean;
  canRetract: boolean;
  onEdit: () => void;
  onCopy: () => void;
  onRetract: () => void;
}) {
  // A decomposition's result would take the place of the variable opened meanwhile.
  const { decomposing } = useWorkspace();
  const status = STATUS[entry.network.status] ?? STATUS.unknown;
  const head = currentNanopub(entry);
  const latest = entry.publications[entry.publications.length - 1];
  const earlier = entry.publications.filter((publication) => publication.nanopub_uri !== head);
  const label = entry.label || entry.variable_uri || 'Untitled variable';
  return (
    <tr className="border-b border-border align-top last:border-b-0">
      <td className="max-w-[360px] px-[18px] py-3">
        <div className="truncate font-semibold">{label}</div>
        <div className="truncate font-mono text-xs text-muted-foreground">{entry.variable_uri}</div>
        {earlier.length > 0 && (
          <details className="mt-1.5 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">
              {earlier.length === 1 ? '1 earlier version' : `${earlier.length} earlier versions`}
            </summary>
            <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
              {earlier.map((publication) => (
                <li key={publication.nanopub_uri}>
                  <a href={publication.nanopub_uri} target="_blank" rel="noopener noreferrer" className="font-mono" title={publication.nanopub_uri}>
                    {shortNanopub(publication.nanopub_uri)}
                  </a>
                  {' · '}{formatDate(publication.published_at)}
                  {entry.network.status !== 'unknown' && ' · replaced'}
                </li>
              ))}
            </ul>
          </details>
        )}
      </td>
      <td className="px-3 py-3">
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-[12.5px]" title={head}>{shortNanopub(head)}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Copy nanopublication link"
            onClick={async () => {
              await navigator.clipboard.writeText(head);
              toast('Link copied');
            }}
          >
            <CopyIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
        {entry.network.updated_elsewhere && (
          <div className="mt-1 text-xs text-muted-foreground">A newer version made elsewhere with this service’s key</div>
        )}
      </td>
      <td className="px-3 py-3 text-[13px] whitespace-nowrap text-text-2">{formatDate(latest?.published_at)}</td>
      <td className="px-3 py-3">
        <Pill tone={status.tone} dot title={status.hint}>{status.label}</Pill>
        <div className="mt-1 max-w-[220px] text-xs text-muted-foreground">{status.hint}</div>
      </td>
      <td className="px-[18px] py-3">
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button variant="outline" size="sm" asChild>
            <a href={head} target="_blank" rel="noopener noreferrer" className="text-foreground no-underline">
              Open <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
          {editable(entry) ? (
            <Button variant="outline" size="sm" disabled={busy || decomposing} onClick={onEdit}>
              {busy ? <Spinner /> : <PencilIcon className="size-3.5" aria-hidden="true" />}New version
            </Button>
          ) : entry.network.status === 'retracted' || entry.network.status === 'forked' ? (
            <Button variant="outline" size="sm" disabled={busy || decomposing} onClick={onCopy}>
              {busy ? <Spinner /> : <CopyIcon className="size-3.5" aria-hidden="true" />}Copy as new
            </Button>
          ) : null}
          {canRetract && editable(entry) && (
            <Button
              variant="outline"
              size="sm"
              className="text-destructive-soft-foreground hover:border-destructive-line hover:bg-destructive-soft"
              onClick={onRetract}
            >
              Retract
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
}

function RetractSheet({
  target,
  onClose,
  onDone,
}: {
  target: PublishedVariable | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const auth = useAuth();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [networkError, setNetworkError] = React.useState<NetworkError | null>(null);
  const latest = target?.publications[target.publications.length - 1];
  // The creator iD of the latest publication is preselected when it is one of the saved iDs.
  const orcid = useOrcidChoice(target ? target.record_id : null, 'Please put in your ORCID for the retraction.', async () => latest?.orcid ?? null);

  React.useEffect(() => {
    if (!target) return;
    setError(null);
    setNetworkError(null);
  }, [target]);

  async function confirm() {
    const creatorOrcid = orcid.require();
    if (!target || !creatorOrcid) return;
    setBusy(true);
    setError(null);
    setNetworkError(null);
    try {
      const result = await auth.runProtected(() => retractOwnPublication(target.record_id, creatorOrcid), 'retract a nanopublication');
      if (!result.retraction_url) throw new Error('Backend did not return the retraction nanopub URL.');
      void orcid.remember(creatorOrcid);
      toast(`Retracted ${target.label || 'the variable'}`, {
        description: 'The network may take a minute to show it.',
        // A toast with an action stays until it is closed.
        duration: Infinity,
        action: { label: 'Open', onClick: () => window.open(result.retraction_url, '_blank', 'noopener,noreferrer') },
      });
      onDone();
    } catch (caught) {
      console.error(caught);
      if (caught instanceof AuthRequiredError) {
        onClose();
        return;
      }
      if (caught instanceof NetworkError) setNetworkError(caught);
      else setError(caught instanceof Error ? caught.message : 'Retracting failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={target !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <SheetContent aria-describedby="retract-description">
        <SheetHeader>
          <SheetTitle>Retract this variable?</SheetTitle>
          <SheetDescription id="retract-description">This publishes a retraction of its current version, signed with the service’s key.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-1 flex-col gap-[18px] overflow-y-auto px-6 py-5">
          {target && (
            <div className="flex flex-col gap-1.5 rounded-xl border border-border bg-background p-3.5">
              <span className="font-semibold break-words">{target.label || target.variable_uri}</span>
              <span className="font-mono text-xs break-all text-muted-foreground">{currentNanopub(target)}</span>
              {latest && <span className="text-xs text-muted-foreground">Published {formatDate(latest.published_at)}</span>}
            </div>
          )}
          <OrcidPicker choice={orcid} idPrefix="retract" hint="Recorded as the creator of the retraction." disabled={busy} />
          <Callout tone="danger" title="A retraction cannot be undone">
            It is a new, public nanopublication that withdraws the variable. Tools that respect retractions stop showing it; every version stays readable, and it gets no new version.
          </Callout>
          {networkError && (
            <NetworkProblem title={networkTitle(networkError.reason)} message={networkError.message}>
              {networkAdvice(networkError, 'retraction')}
            </NetworkProblem>
          )}
          {error && <Callout tone="danger" title="Retraction failed">{error}</Callout>}
        </div>
        <SheetFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Keep it</Button>
          <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy && <Spinner />}
            {busy ? 'Retracting…' : 'Publish retraction'}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/**
 * The person's drafts that openings from Similar variables, a shared link or another tab replaced. They are kept on this device,
 * not with the account, and listed here for a signed-in account.
 */
function KeptDrafts() {
  const workspace = useWorkspace();
  if (!workspace.keptDrafts.length) return null;
  return (
    <section aria-labelledby="kept-drafts-heading" className="flex flex-col gap-2 rounded-[14px] border border-border bg-surface px-[18px] pt-4 pb-2 shadow-xs">
      <div className="flex flex-col gap-1">
        <h2 id="kept-drafts-heading" className="m-0 text-[15px] leading-[22px] font-semibold">Drafts on this device</h2>
        <p className="m-0 text-[13px] text-muted-foreground">
          Your work that a variable opened from Similar variables, a shared link or another tab replaced. It stays on this device until you open it again or discard it.
        </p>
      </div>
      <ul aria-label="Kept drafts" className="m-0 flex list-none flex-col divide-y divide-border p-0">
        {workspace.keptDrafts.map((kept) => {
          const keptAt = new Date(kept.savedAt ?? '');
          return (
            <li key={kept.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
              <div className="flex min-w-0 flex-col">
                <span className="line-clamp-2 font-medium break-words">“{kept.name}”</span>
                {!Number.isNaN(keptAt.getTime()) && (
                  <span className="text-xs text-muted-foreground">Kept {keptAt.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  // A decomposition's result would take its place.
                  disabled={workspace.decomposing}
                  aria-label={`Open “${kept.name}” in the workspace`}
                  onClick={() => {
                    workspace.restoreKept(kept.id);
                    navigate('workspace');
                  }}
                >
                  Open in workspace
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Discard “${kept.name}”`} onClick={() => workspace.discardKept(kept.id)}>Discard</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
