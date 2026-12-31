import * as React from 'react';
import { ChevronDownIcon, LayersIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Callout } from '@/components/ui/feedback';
import { ChoiceList } from '@/components/ui/fields';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/menus';
import { fetchVariableSets, NetworkError, type VariableSet } from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { useWorkspace, type ChosenSet } from '../state/workspace';
import { NetworkProblem, networkTitle } from './NetworkProblem';

/*
 * The variable sets a variable can belong to: chosen on the start page for what is decomposed there, changed in the
 * panel of the variable, and named once more before publishing.
 */

export interface SetList {
  /** The variable sets to choose from, by name; null until the first answer. */
  sets: VariableSet[] | null;
  error: Error | null;
  loading: boolean;
  load: () => Promise<void>;
}

/** The variable sets there are, asked for each time they are wanted; null for who cannot save work. */
export function useSetList(wanted: boolean): SetList | null {
  const { recorded, runQuietly } = useAuth();
  const [sets, setSets] = React.useState<VariableSet[] | null>(null);
  const [error, setError] = React.useState<Error | null>(null);
  const [loading, setLoading] = React.useState(false);
  const requests = React.useRef(0);
  const load = React.useCallback(async () => {
    const serial = ++requests.current;
    // A slow answer must not replace what a later request already brought.
    const outdated = () => serial !== requests.current;
    setLoading(true);
    try {
      const listed = await runQuietly(fetchVariableSets);
      if (outdated()) return;
      setSets(listed);
      setError(null);
    } catch (caught) {
      if (outdated()) return;
      setError(caught instanceof Error ? caught : new Error('Could not load the variable sets.'));
    } finally {
      if (!outdated()) setLoading(false);
    }
  }, [runQuietly]);
  React.useEffect(() => {
    if (!wanted || !recorded) return;
    // An older error, perhaps of another session, says nothing about this request.
    setError(null);
    void load();
    // Back from another tab, such as the admin page, where a set may have been made meanwhile.
    const again = () => void load();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [load, recorded, wanted]);
  return recorded ? { sets, error, loading, load } : null;
}

/** What people read for a set: its name, or its address while no list names it. */
export function setName(uri: string, sets: ChosenSet[] | null | undefined): string {
  return sets?.find((set) => set.uri === uri)?.label ?? uri;
}

export const NOT_LISTED = 'Not in the list: retracted, made elsewhere, or not listed yet.';

/** The sets a variable is in, as checkboxes. One that is not in the list shows its address, so that it can be taken out. */
export function SetPicker({ list, saved, value, onChange }: { list: SetList; saved: string[]; value: string[]; onChange: (value: string[]) => void }) {
  const { isAdmin } = useAuth();
  const heading = React.useId();
  const { sets, error, loading, load } = list;
  const unlisted = [...new Set([...saved, ...value])].filter((uri) => !sets?.some((set) => set.uri === uri));
  const options = [...(sets ?? []), ...unlisted.map((uri) => ({ uri, label: uri, description: sets ? NOT_LISTED : '' }))];
  const retry = <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void load()}>Try again</Button>;
  return (
    <div role="group" aria-labelledby={heading} className="flex flex-col gap-1.5">
      <span id={heading} className="text-[13px] font-medium text-text-2">Variable sets (optional)</span>
      {!sets && !error && <p className="m-0 text-[13px] text-muted-foreground">Loading…</p>}
      {(sets || error) && options.length > 0 && (
        <ChoiceList className="max-h-80">
          {options.map((set) => (
            <label key={set.uri} className="flex items-start gap-2.5 text-sm leading-5">
              <input
                type="checkbox"
                className="mt-1"
                checked={value.includes(set.uri)}
                onChange={(event) => onChange(event.target.checked ? [...value, set.uri] : value.filter((uri) => uri !== set.uri))}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {set.label}
                {set.description && <span className="block text-xs text-muted-foreground">{set.description}</span>}
              </span>
            </label>
          ))}
        </ChoiceList>
      )}
      {sets && (
        <p className="m-0 text-[13px] text-muted-foreground">
          {sets.length ? 'None fits?' : 'There are none yet.'}{' '}
          {isAdmin ? (
            // In a tab of its own, so that the work on this page stays; back here, the list is read again.
            <><a href="./admin.html#variable-sets" target="_blank" rel="noopener noreferrer">Create one on the admin page</a>.</>
          ) : sets.length ? 'An admin can create one.' : 'An admin creates them.'}
        </p>
      )}
      {error instanceof NetworkError && <NetworkProblem title={networkTitle(error.reason)} message={error.message} action={retry} />}
      {error && !(error instanceof NetworkError) && (
        <Callout tone="danger" title="Could not load the variable sets">
          <span className="block break-words">{error.message}</span>
          <div className="mt-2">{retry}</div>
        </Callout>
      )}
    </div>
  );
}

/** Beside "Decompose": the sets the described variable will belong to. */
export function SetsForRun() {
  const { runSets, setRunSets, decomposing } = useWorkspace();
  const [open, setOpen] = React.useState(false);
  const list = useSetList(open);
  if (!list) return null;
  const choose = (uris: string[]) => setRunSets(uris.map((uri) => ({ uri, label: setName(uri, [...(list.sets ?? []), ...runSets]) })));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={decomposing}
          className="flex h-[34px] min-w-0 items-center gap-2 rounded-md px-2.5 text-[13px] font-medium text-text-2 transition-colors outline-none hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50"
        >
          <LayersIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {runSets.length === 0 ? 'Add to a variable set (optional)' : runSets.length === 1 ? `Variable set: ${runSets[0].label}` : `${runSets.length} variable sets`}
          </span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="max-h-(--radix-popover-content-available-height) w-[min(360px,calc(100vw-32px))] overflow-y-auto">
        <SetPicker list={list} saved={[]} value={runSets.map((set) => set.uri)} onChange={choose} />
      </PopoverContent>
    </Popover>
  );
}
