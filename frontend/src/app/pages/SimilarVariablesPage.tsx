import * as React from 'react';
import { ExternalLinkIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Callout, Spinner } from '@/components/ui/feedback';
import extract from '@/lib/extract.js';
import { layoutVariable, type Layout } from '@/lib/iadopt/layout';
import { LIVE_PALETTE } from '@/lib/iadopt/palette';
import { resolvePublication, type CatalogueEntry, type CatalogueLookup, type ResolvedPublication } from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { DiagramSvg } from '../components/diagram/DiagramSvg';
import { useOpenPublished } from '../components/OpenPublished';
import { OpeningWaits } from '../components/StopDecomposition';
import { useWorkspace } from '../state/workspace';

/*
 * Published I-ADOPT variables like the one being described (issue 7), so that one is reused rather than described
 * again. Only the same definition says the variable is already published. Otherwise up to three similar ones are
 * listed for the person to judge, or, when none is similar, the closest one as an example of a published variable.
 * The similarity orders them but cannot tell a variable from a close but different one, so it is not shown.
 * Each listed variable is read from the network as it is now, for its diagram (collapsed until opened) and to open it in
 * the workspace: the person's own variable as a new version, any other as a copy, the person's draft kept.
 */

function nameOf(entry: CatalogueEntry): string {
  return entry.label || entry.variable_uri.split('/').pop() || entry.variable_uri;
}

type Preview =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'done'; found: ResolvedPublication; layout: Layout | null };

/** A listed variable as the network holds it now, and its drawing (null when it cannot be drawn). */
async function preview(uri: string): Promise<Preview> {
  let found: ResolvedPublication;
  try {
    found = await resolvePublication(uri);
  } catch (error) {
    // Without a connection, fetch fails with a TypeError in the browser's words.
    const readable = error instanceof Error && !(error instanceof TypeError) && error.message;
    return { status: 'failed', message: readable || 'Could not reach the service. Check the connection and try again.' };
  }
  try {
    const [variable] = await extract(found.turtle);
    return { status: 'done', found, layout: variable ? await layoutVariable(variable) : null };
  } catch (error) {
    console.error(error);
    return { status: 'done', found, layout: null };
  }
}

/** Every listed variable read once, when the list shows, so that its diagram opens at once. */
function usePreviews(entries: CatalogueEntry[]): Record<string, Preview> {
  const [previews, setPreviews] = React.useState<Record<string, Preview>>({});
  const uris = entries.map((entry) => entry.nanopub_uri).join('\n');
  React.useEffect(() => {
    let current = true;
    const list = uris ? uris.split('\n') : [];
    setPreviews(Object.fromEntries(list.map((uri): [string, Preview] => [uri, { status: 'loading' }])));
    for (const uri of list) {
      void preview(uri).then((next) => {
        if (current) setPreviews((all) => ({ ...all, [uri]: next }));
      });
    }
    return () => {
      current = false;
    };
  }, [uris]);
  return previews;
}

function PreviewDiagram({ shown, name }: { shown: Preview; name: string }) {
  const idPrefix = React.useId().replace(/:/g, '');
  if (shown.status === 'loading') {
    return <p className="m-0 flex items-center gap-2 text-muted-foreground"><Spinner /> Reading the variable from the network…</p>;
  }
  if (shown.status === 'failed') return <p className="m-0 text-muted-foreground">{shown.message}</p>;
  if (!shown.layout) return <p className="m-0 text-muted-foreground">This variable cannot be drawn.</p>;
  return (
    // Narrower than this its labels cannot be read: a phone scrolls it sideways instead.
    <div className="overflow-x-auto rounded-md border border-border [&>svg]:block [&>svg]:h-auto [&>svg]:max-w-full [&>svg]:min-w-[560px]">
      <DiagramSvg layout={shown.layout} palette={LIVE_PALETTE} idPrefix={idPrefix} mode="export" title={name} links={false} />
    </div>
  );
}

function OpenDialog({ opening, onClose }: { opening: { name: string; found: ResolvedPublication }; onClose: () => void }) {
  const workspace = useWorkspace();
  const { openResolved } = useOpenPublished({ keep: true });
  // One of the account's own variables is read from the network first; the dialog stays until it has opened.
  const [busy, setBusy] = React.useState(false);
  const { found } = opening;
  // The rule openResolved follows.
  const yours = found.relation === 'yours' && Boolean(found.record_id) && (found.status === 'current' || found.status === 'waiting');
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Open “{opening.name}” in the workspace?</DialogTitle>
          <DialogDescription>
            {yours ? 'It opens as a new version of your variable.' : 'It opens as a copy: publishing it makes a new variable.'}{' '}
            {workspace.showsOwnWork && 'It takes the place of your work, which is kept on this device, under Publications.'}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="mt-5">
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void openResolved(found).finally(onClose);
            }}
          >
            {busy && <Spinner />}
            Open in workspace
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Entries({ entries, label }: { entries: CatalogueEntry[]; label: string }) {
  const { decomposing } = useWorkspace();
  const previews = usePreviews(entries);
  const [opening, setOpening] = React.useState<{ name: string; found: ResolvedPublication } | null>(null);
  return (
    <>
      <OpeningWaits />
      <ol aria-label={label} className="m-0 flex list-none flex-col gap-2.5 p-0">
        {entries.map((entry) => {
          const name = nameOf(entry);
          const shown: Preview = previews[entry.nanopub_uri] ?? { status: 'loading' };
          return (
            <li key={entry.nanopub_uri} className="flex flex-col gap-2.5 rounded-lg border border-border bg-surface px-4 py-3">
              <div className="flex flex-col gap-1">
                <a href={entry.nanopub_uri} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 self-start font-semibold break-words">
                  {name} <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
                </a>
                <p className="m-0 text-sm leading-[21px] text-text-2">{entry.text}</p>
              </div>
              <details className="text-sm">
                <summary className="cursor-pointer font-medium text-text-2 select-none">Diagram</summary>
                <div className="mt-2"><PreviewDiagram shown={shown} name={name} /></div>
              </details>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  // A decomposition's result would take the place of the variable opened meanwhile.
                  disabled={shown.status !== 'done' || decomposing}
                  onClick={() => shown.status === 'done' && setOpening({ name, found: shown.found })}
                >
                  Open in workspace
                </Button>
                {shown.status === 'failed' && <p className="m-0 text-sm text-muted-foreground">{shown.message}</p>}
              </div>
            </li>
          );
        })}
      </ol>
      {opening && <OpenDialog opening={opening} onClose={() => setOpening(null)} />}
    </>
  );
}

function Result({ result }: { result: CatalogueLookup }) {
  const { exact, nearest, similar, nearest_problem: nearestProblem, catalogue } = result;
  if (exact.length > 0) {
    return (
      <>
        <Callout tone="warning" title="Already in the catalogue">
          {exact.length === 1 ? 'A published variable has' : 'Published variables have'} this definition. Reuse it rather than publishing it again.
        </Callout>
        <Entries entries={exact} label="Already in the catalogue" />
      </>
    );
  }
  if (catalogue.variables === 0) return <p className="m-0 text-text-2">The catalogue holds no variables yet.</p>;
  if (nearest.length === 0) {
    return (
      <>
        <p className="m-0 text-text-2">No variable has this definition.</p>
        {nearestProblem && <p className="m-0 text-sm text-muted-foreground">{nearestProblem.message}</p>}
      </>
    );
  }
  if (!similar) {
    return (
      <>
        <Callout tone="neutral">No similar variables found. Here's the closest published one, as an example of how a variable is described.</Callout>
        <Entries entries={nearest} label="Closest in the catalogue" />
      </>
    );
  }
  return (
    <>
      <p className="m-0 text-text-2">No variable has this definition. These are similar: is one of them the same variable?</p>
      <Entries entries={nearest} label="Similar in the catalogue" />
    </>
  );
}

export function SimilarVariablesPage() {
  const auth = useAuth();
  const { catalogue, checkCatalogue, definition } = useWorkspace();
  const text = definition.trim();
  const allowed = Boolean(auth.user) && !auth.decomposeRefusal;
  const checked = catalogue.status === 'idle' ? text : catalogue.definition;
  // A variable opened from this page has no definition of its own in the workspace: that changes nothing here.
  const changed = catalogue.status !== 'idle' && Boolean(text) && catalogue.definition !== text;
  const canCheck = allowed && Boolean(text) && catalogue.status !== 'checking';

  return (
    <main id="main" className="mx-auto flex w-full max-w-[880px] flex-1 flex-col gap-[22px] px-5 pt-9 pb-16">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="m-0 text-[28px] leading-[34px] font-[650] tracking-[-0.025em]">Similar variables</h1>
          <p className="m-0 max-w-2xl text-text-2">Published I-ADOPT variables like yours. If one describes your variable, reuse it.</p>
        </div>
        {canCheck && catalogue.status !== 'idle' && (
          <Button variant="outline" onClick={checkCatalogue}><RefreshCwIcon aria-hidden="true" />Check again</Button>
        )}
      </div>

      {!auth.user ? (
        <Callout tone="info" title="Sign in to look for similar variables">
          The definition is compared with every published I-ADOPT variable.
          <div className="mt-2"><Button size="sm" onClick={() => auth.openSignIn('look for similar variables')}>Sign in</Button></div>
        </Callout>
      ) : auth.decomposeRefusal ? (
        <Callout tone="info">{auth.decomposeRefusal}</Callout>
      ) : !checked ? (
        <p className="m-0 text-text-2">
          Describe a variable on the <a href="#/">start page</a>: the published variables like it show here.
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">Definition</span>
            <blockquote className="m-0 border-l-2 border-border pl-3 break-words">{checked}</blockquote>
            {changed && <p className="m-0 text-sm text-warning-foreground">The definition changed since this check.</p>}
          </div>
          <div aria-live="polite" className="flex flex-col gap-3">
            {catalogue.status === 'idle' && (
              <Button variant="outline" className="self-start" onClick={checkCatalogue}>
                <SearchIcon aria-hidden="true" />Look for similar variables
              </Button>
            )}
            {catalogue.status === 'checking' && (
              <p className="m-0 flex items-center gap-2 text-muted-foreground"><Spinner /> Checking the catalogue…</p>
            )}
            {catalogue.status === 'failed' && <Callout tone="neutral">{catalogue.message}</Callout>}
            {catalogue.status === 'done' && <Result result={catalogue.result} />}
            {catalogue.status === 'done' && catalogue.result.catalogue_problem && (
              <p className="m-0 text-sm text-muted-foreground">
                {catalogue.result.catalogue_problem.message} This is the list from{' '}
                {new Date(catalogue.result.catalogue.listed_at).toLocaleTimeString(undefined, { timeStyle: 'short' })}.
              </p>
            )}
          </div>
        </>
      )}
    </main>
  );
}
