import * as React from 'react';
import { LinkIcon } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Callout, Spinner, toastError } from '@/components/ui/feedback';
import { Input, Label } from '@/components/ui/fields';
import {
  ApiError,
  AuthRequiredError,
  fetchLatestPublication,
  NetworkError,
  resolvePublication,
  type ResolvedPublication,
} from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { navigate } from '../router';
import { type OpenOptions, useWorkspace } from '../state/workspace';
import { NetworkProblem, networkTitle } from './NetworkProblem';

/*
 * Opening a published variable: one of the account's own opens as a new version of it, which keeps its IRI
 * and replaces the version opened; anything else opens as a copy, which becomes a new variable. A variable signed
 * with another key, as in Nanodash, can only be copied: a new version counts only when the same key signs it.
 */

const COPY_NOTICE: Record<string, string> = {
  another_account: 'Another account published this variable here, so this is a copy. Publishing it makes a new variable with a new identifier.',
  unowned: 'This variable belongs to no account yet, so this is a copy. Publishing it makes a new variable; ask an admin to attach the original to an account.',
  another_key: 'This variable was signed with another key, for example in Nanodash, so this service can only copy it. Publishing it makes a new variable; update the original where it was made.',
  retracted: 'This variable was retracted, so it gets no new version. This is a copy: publishing it makes a new variable with a new identifier.',
  forked: 'The network holds two current versions of this variable, so this is a copy of one of them. Publishing it makes a new variable.',
};

function networkToast(error: NetworkError) {
  toast.warning('The nanopublication network didn’t answer', { description: error.message });
}

/** Nothing opened: the work changed, a decomposition began, or the browser was cleared while the variable was read. */
export function notOpenedToast() {
  toast('The published variable wasn’t opened', { description: 'Your work changed while it was read, so it stays as it is. Open the variable again to replace it.' });
}

/** With `keep`, as on the Similar variables tab, each opening keeps the person's work it replaces. */
export function useOpenPublished({ keep = false }: OpenOptions = {}) {
  const auth = useAuth();
  const workspace = useWorkspace();
  const { continuePublished, contentMark, openTurtle, showsOwnWork } = workspace;
  // An opening that keeps the work it replaces says where it is.
  const keptNotice = keep && showsOwnWork ? ' Your draft is kept under Publications.' : '';

  /**
   * Open one of the account's published variables to make a new version of it; false when that did not happen.
   * With `opened`, Turtle the person opened or pasted, that Turtle is what the new version starts from, on top of the
   * version the network holds; it still replaces that version and keeps the IRI.
   */
  const edit = React.useCallback(async (recordId: string, opened?: string) => {
    const mark = contentMark();
    try {
      const latest = await auth.runProtected(() => fetchLatestPublication(recordId), 'open a published variable');
      // The work changed while the network was asked, a decomposition began, or the browser was cleared: it stays, and
      // the person is told.
      if (mark !== contentMark()) {
        notOpenedToast();
        return false;
      }
      navigate('workspace');
      const drawn = await continuePublished(opened ? { ...latest, turtle: opened } : latest, { keep });
      // Other work took its place before it was drawn: nothing to tell.
      if (drawn === null) return false;
      toast(`Opened ${latest.label ?? 'the published variable'}`, {
        description: (opened
          ? 'Your Turtle is the new version. Check it, mark it as best, then publish it.'
          : latest.status === 'waiting'
            ? 'The network doesn’t show its latest version yet; publishing still replaces it.'
            : 'Make your change, mark it as best, then publish it as a new version.') + keptNotice,
      });
      return drawn;
    } catch (error) {
      console.error(error);
      if (error instanceof AuthRequiredError) return false;
      if (error instanceof NetworkError) networkToast(error);
      else toastError(error instanceof Error && error.message ? error.message : 'Could not open the published variable.');
      return false;
    }
  }, [auth, contentMark, continuePublished, keep, keptNotice]);

  /** Open a description as a copy, which becomes a new variable, and say why it is one. */
  const copy = React.useCallback(async (turtle: string, why: string) => {
    navigate('workspace');
    const drawn = await openTurtle(turtle, { keep });
    // Other work took its place before it was drawn: nothing to tell.
    if (drawn === null) return false;
    toast('Opened as a copy', { description: (COPY_NOTICE[why] ?? COPY_NOTICE.another_account) + keptNotice, duration: 12_000 });
    return drawn;
  }, [keep, keptNotice, openTurtle]);

  /** What a resolved link leads to: a new version of the account's own variable, or a copy. */
  const openResolved = React.useCallback(async (found: ResolvedPublication) => {
    if (found.relation === 'yours' && found.record_id && (found.status === 'current' || found.status === 'waiting')) {
      return edit(found.record_id);
    }
    const why = found.relation === 'yours' ? found.status : found.relation;
    return copy(found.turtle, why);
  }, [copy, edit]);

  return { edit, copy, openResolved };
}

/** "Open a published variable": paste a link, and it opens as a new version or a copy. */
export function OpenPublishedDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const auth = useAuth();
  const { contentMark } = useWorkspace();
  const { openResolved } = useOpenPublished();
  const [reference, setReference] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [networkError, setNetworkError] = React.useState<NetworkError | null>(null);

  React.useEffect(() => {
    if (open) return;
    setReference('');
    setError(null);
    setNetworkError(null);
  }, [open]);

  async function submit() {
    const value = reference.trim();
    if (!value) return;
    setBusy(true);
    setError(null);
    setNetworkError(null);
    const mark = contentMark();
    try {
      const found = await auth.runProtected(() => resolvePublication(value), 'open a published variable');
      onOpenChange(false);
      // The page may have been left while the link was read: what changed meanwhile, such as a decomposition that
      // began, stays.
      if (mark !== contentMark()) {
        notOpenedToast();
        return;
      }
      await openResolved(found);
    } catch (caught) {
      console.error(caught);
      if (caught instanceof AuthRequiredError) {
        onOpenChange(false);
        return;
      }
      if (caught instanceof NetworkError) setNetworkError(caught);
      else setError(caught instanceof ApiError || caught instanceof Error ? caught.message : 'Could not open the link.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Open a published variable</DialogTitle>
          <DialogDescription>
            Your own variables open as a new version, which keeps the identifier. Any other variable opens as a copy that becomes a new variable when you publish it.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <form
            id="open-published-form"
            className="flex flex-col gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Label htmlFor="open-published-link">Link</Label>
            <Input
              id="open-published-link"
              autoFocus
              placeholder="https://w3id.org/np/RA… or https://w3id.org/iadopt/variable/RA…"
              className="font-mono text-[13px]"
              value={reference}
              onChange={(event) => setReference(event.target.value)}
            />
            <p className="m-0 text-xs text-muted-foreground">A nanopublication link, the variable’s identifier, its artifact code, or a Nanodash page.</p>
          </form>
          {networkError && <NetworkProblem title={networkTitle(networkError.reason)} message={networkError.message} />}
          {error && <Callout tone="danger" title="This link can’t be opened">{error}</Callout>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" form="open-published-form" disabled={busy || !reference.trim()}>
            {busy && <Spinner />}
            Open
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function OpenPublishedButton({ onClick, disabled = false }: { onClick: () => void; disabled?: boolean }) {
  return (
    <Button variant="outline" size="sm" disabled={disabled} onClick={onClick}>
      <LinkIcon aria-hidden="true" />Open a published variable
    </Button>
  );
}
