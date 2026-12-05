import * as React from 'react';
import { ChevronDownIcon, ChevronUpIcon, ExternalLinkIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Callout, Spinner } from '@/components/ui/feedback';
import { SectionLabel } from '@/components/ui/fields';
import type { CatalogueEntry, CatalogueLookup, CatalogueNeighbour } from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { useWorkspace } from '../../state/workspace';

/*
 * Is the variable already in the I-ADOPT catalogue (issue 7)? Only the same definition says so. Otherwise the closest
 * catalogue variable is shown as a candidate for the person to judge, and the next two on request: a similarity score
 * cannot tell a variable from a close but different one, so none is shown and the closest is never called a match.
 */

function nameOf(entry: CatalogueEntry): string {
  return entry.label || entry.variable_uri.split('/').pop() || entry.variable_uri;
}

function EntryLink({ entry }: { entry: CatalogueEntry }) {
  return (
    <a href={entry.nanopub_uri} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold break-words">
      {nameOf(entry)} <ExternalLinkIcon className="size-3 shrink-0" aria-hidden="true" />
    </a>
  );
}

/** The closest variable, and the next ones behind "Show more"; a new check mounts it anew, so it starts closed. */
function Nearest({ nearest }: { nearest: CatalogueNeighbour[] }) {
  const [open, setOpen] = React.useState(false);
  const listId = React.useId();
  const shown = open ? nearest : nearest.slice(0, 1);
  return (
    <>
      <p className="m-0 text-[13px] leading-[19px] text-text-2">Closest in the catalogue: is it the same variable?</p>
      <ol id={listId} aria-label="Closest in the catalogue" className="m-0 flex list-none flex-col gap-1.5 p-0">
        {shown.map((entry) => (
          <li key={entry.nanopub_uri} className="flex flex-col gap-0.5 rounded-lg border border-border px-3 py-2 text-[13px] leading-[18px]">
            <EntryLink entry={entry} />
            <span className="line-clamp-2 text-xs leading-[17px] text-muted-foreground">{entry.text}</span>
          </li>
        ))}
      </ol>
      {nearest.length > 1 && (
        <Button variant="ghost" size="sm" className="self-start" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
          {open ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </>
  );
}

function Result({ result }: { result: CatalogueLookup }) {
  const { exact, nearest, nearest_problem: nearestProblem, catalogue } = result;
  if (exact.length > 0) {
    return (
      <Callout tone="warning" title="Already in the catalogue">
        <p className="m-0">{exact.length === 1 ? 'A published variable has' : 'Published variables have'} this definition. Reuse it rather than publishing it again.</p>
        <ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0">
          {exact.map((entry) => <li key={entry.nanopub_uri}><EntryLink entry={entry} /></li>)}
        </ul>
      </Callout>
    );
  }
  if (catalogue.variables === 0) return <p className="m-0 text-[13px] text-text-2">The catalogue holds no variables yet.</p>;
  return (
    <>
      <p className="m-0 text-[13px] leading-[19px] text-text-2">No variable has this definition.</p>
      {nearest.length > 0 ? (
        <Nearest nearest={nearest} />
      ) : (
        nearestProblem && <p className="m-0 text-xs leading-[17px] text-muted-foreground">{nearestProblem.message}</p>
      )}
    </>
  );
}

export function CataloguePanel() {
  const auth = useAuth();
  const { catalogue, checkCatalogue, definition } = useWorkspace();
  const text = definition.trim();
  if (!auth.user || auth.decomposeRefusal) return null;
  if (catalogue.status === 'idle' && !text) return null;
  const changed = catalogue.status !== 'idle' && catalogue.definition !== text;
  const canCheck = Boolean(text) && catalogue.status !== 'checking';

  return (
    <section aria-labelledby="catalogue-heading" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between">
        <SectionLabel id="catalogue-heading">In the I-ADOPT catalogue</SectionLabel>
        {catalogue.status !== 'idle' && canCheck && (
          <Button variant="ghost" size="sm" onClick={checkCatalogue}>
            <RefreshCwIcon aria-hidden="true" /> Check again
          </Button>
        )}
      </div>
      <div aria-live="polite" className="flex flex-col gap-2.5">
        {catalogue.status === 'idle' && (
          <>
            <p className="m-0 text-[13px] text-text-2">See whether this variable is already published.</p>
            <Button variant="outline" size="sm" className="self-start" onClick={checkCatalogue}>
              <SearchIcon aria-hidden="true" /> Check the catalogue
            </Button>
          </>
        )}
        {catalogue.status === 'checking' && (
          <p className="m-0 flex items-center gap-2 text-[13px] text-muted-foreground"><Spinner /> Checking the catalogue…</p>
        )}
        {catalogue.status === 'failed' && <Callout tone="neutral">{catalogue.message}</Callout>}
        {catalogue.status === 'done' && <Result result={catalogue.result} />}
        {catalogue.status === 'done' && catalogue.result.catalogue_problem && (
          <p className="m-0 text-xs leading-[17px] text-muted-foreground">
            {catalogue.result.catalogue_problem.message} This is the list from{' '}
            {new Date(catalogue.result.catalogue.listed_at).toLocaleTimeString(undefined, { timeStyle: 'short' })}.
          </p>
        )}
        {changed && <p className="m-0 text-xs leading-[17px] text-warning-foreground">The definition changed since this check.</p>}
      </div>
    </section>
  );
}
