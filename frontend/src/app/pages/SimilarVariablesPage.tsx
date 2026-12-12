import { ExternalLinkIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Callout, Spinner } from '@/components/ui/feedback';
import type { CatalogueEntry, CatalogueLookup } from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { useWorkspace } from '../state/workspace';

/*
 * Published I-ADOPT variables like the one being described (issue 7), so that one is reused rather than described
 * again. Only the same definition says the variable is already published. Otherwise up to three similar ones are
 * listed for the person to judge, or, when none is similar, the closest one as an example of a published variable.
 * The similarity orders them but cannot tell a variable from a close but different one, so it is not shown.
 */

function nameOf(entry: CatalogueEntry): string {
  return entry.label || entry.variable_uri.split('/').pop() || entry.variable_uri;
}

function Entries({ entries, label }: { entries: CatalogueEntry[]; label: string }) {
  return (
    <ol aria-label={label} className="m-0 flex list-none flex-col gap-2.5 p-0">
      {entries.map((entry) => (
        <li key={entry.nanopub_uri} className="flex flex-col gap-1 rounded-lg border border-border bg-surface px-4 py-3">
          <a href={entry.nanopub_uri} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 self-start font-semibold break-words">
            {nameOf(entry)} <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
          </a>
          <p className="m-0 text-sm leading-[21px] text-text-2">{entry.text}</p>
        </li>
      ))}
    </ol>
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
  const changed = catalogue.status !== 'idle' && catalogue.definition !== text;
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
