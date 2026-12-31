import * as React from 'react';
import { AlertTriangleIcon, CheckIcon, CircleCheckIcon, CopyIcon, ExternalLinkIcon, InfoIcon } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Callout, Spinner } from '@/components/ui/feedback';
import { applyCreatorOrcidToTurtle, readCreatorOrcidFromTurtle, validatePreNanopubTurtle } from '@/lib/applyPreNanopubSettingsToTurtle.js';
import { clientInfo } from '@/lib/clientInfo';
import { cn } from '@/lib/utils';
import {
  ApiError,
  AuthRequiredError,
  fetchLatestPublication,
  NetworkError,
  publishNanopub,
  resolvePublication,
  type LatestPublication,
  type PublishResult,
  type ResolvedPublication,
} from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { holdRoute, navigate } from '../router';
import { usePublications } from '../state/publications';
import { useWorkspace, variableTitle } from '../state/workspace';
import { sameTurtle } from '../state/recording';
import { MarkBestDialog } from './MarkBestDialog';
import { NetworkProblem, networkAdvice, networkTitle, shortNanopub } from './NetworkProblem';
import { OrcidMark, OrcidPicker, useOrcidChoice } from './OrcidPicker';
import { useOpenPublished } from './OpenPublished';
import { publishedVariable } from './OpenTurtle';
import { NOT_LISTED, setName, useSetList } from './VariableSets';
import { needsLink } from './workspace/panels';

type Step = 'check' | 'creator' | 'confirm' | 'publishing' | 'done';

interface Refusal {
  title: string;
  text: string;
}

/**
 * Explain why the backend refused a publication: it publishes only the version most
 * recently marked as best in a signed-in account's record.
 */
function explainRefusal(error: ApiError): { refusal: Refusal; record: 'outdated' | 'gone' | null } {
  // A new version of a published variable replaces the one the network holds as current.
  if (error.reason === 'newer_version') {
    return {
      refusal: { title: 'A newer version was published meanwhile', text: 'Open the variable again from Publications to see the latest version, then make your change there.' },
      record: null,
    };
  }
  if (error.reason === 'retracted') {
    return {
      refusal: { title: 'This variable was retracted', text: 'A retracted variable gets no new version. Start a new variable from it instead: open it as a copy from Publications.' },
      record: null,
    };
  }
  if (error.reason === 'in_progress') {
    return { refusal: { title: 'Still being sent', text: error.message }, record: null };
  }
  if (error.reason === 'forked') {
    return { refusal: { title: 'The network holds two current versions', text: error.message }, record: null };
  }
  if (error.reason === 'another_key') {
    return { refusal: { title: 'Signed with another key', text: error.message }, record: null };
  }
  if (error.reason === 'not_published') {
    return { refusal: { title: 'There is no publication to replace', text: error.message }, record: null };
  }
  if (error.status === 404) {
    return {
      refusal: { title: 'The record of this work was not found', text: 'Mark this version as best again; that starts a new record of it. Then publish.' },
      record: 'gone',
    };
  }
  if (/signed-in account/i.test(error.message)) {
    return {
      refusal: { title: 'Publishing needs an account', text: 'Sign-in is switched off on this deployment, so no version can be marked as best and nothing can be published from it.' },
      record: null,
    };
  }
  return {
    refusal: {
      title: 'This is not the version you marked as best',
      text: 'The service publishes only the version you most recently marked as best. Mark this version as best, then publish it.',
    },
    record: 'outdated',
  };
}

export function usePublishDialog() {
  const auth = useAuth();
  const { afterEdits } = useWorkspace();
  const [open, setOpen] = React.useState(false);
  return {
    open,
    setOpen,
    request: async () => {
      // Asked again after the answer: something may have been typed meanwhile.
      if (await auth.requireUser('publish a nanopublication')) afterEdits(() => setOpen(true));
    },
  };
}

export function PublishDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const auth = useAuth();
  const workspace = useWorkspace();
  const publications = usePublications();
  const [step, setStep] = React.useState<Step>('check');
  const [missing, setMissing] = React.useState<string[] | null>(null);
  const [checkError, setCheckError] = React.useState<string | null>(null);
  const [agree, setAgree] = React.useState(false);
  const [publishError, setPublishError] = React.useState<{ message: string; refused: boolean } | null>(null);
  const [networkError, setNetworkError] = React.useState<NetworkError | null>(null);
  const [result, setResult] = React.useState<PublishResult | null>(null);
  // Captured when publishing starts: a new version or a first publication, for the result's words.
  const [wasUpdate, setWasUpdate] = React.useState(false);
  const update = workspace.update;
  const [busy, setBusy] = React.useState(false);
  const [applying, setApplying] = React.useState(false);
  const [refusal, setRefusal] = React.useState<Refusal | null>(null);
  const [marking, setMarking] = React.useState(false);
  // Whether the Turtle names one of the person's published variables, and whether a new version changes anything.
  const [own, setOwn] = React.useState<'checking' | 'failed' | ResolvedPublication | null>(null);
  const [ownAttempt, setOwnAttempt] = React.useState(0);
  const [replaced, setReplaced] = React.useState<LatestPublication | null>(null);
  const { edit } = useOpenPublished();

  const settings = workspace.preparationOptions
    ? {
      conformsToUri: workspace.preparationOptions.conforms_to_uri,
      createdWithLabel: workspace.preparationOptions.created_with_label,
      // A new version keeps its variable's IRI.
      keepVariableUri: update?.variableUri ?? null,
    }
    : null;

  // The creator iD the draft carries is preselected in a new version of the person's own variable, and elsewhere only
  // when it is one of their saved iDs: a copy of another person's variable still names them.
  const orcid = useOrcidChoice(open ? 'publish' : null, 'Please put in your ORCID for nanopublication.', () => readCreatorOrcidFromTurtle(workspace.turtle), { savedOnly: !update });

  // Every time the dialog opens: start over and check the metadata of the visible Turtle.
  React.useEffect(() => {
    if (!open) return;
    setStep('check');
    setAgree(false);
    setPublishError(null);
    setNetworkError(null);
    setResult(null);
    setRefusal(null);
    setMarking(false);
    // eslint-style exhaustive deps are not wanted here: this runs once per opening.
  }, [open]); // eslint-disable-line

  React.useEffect(() => {
    if (!open || step !== 'check') return;
    // No result from an earlier opening or an earlier Turtle may show while this check runs.
    setMissing(null);
    if (!settings) {
      setCheckError(workspace.preparationError || 'Nanopublication preparation settings could not be loaded from the backend.');
      return;
    }
    setCheckError(null);
    let stale = false;
    validatePreNanopubTurtle(workspace.turtle, { ...settings, requireCreator: false })
      .then(() => !stale && setMissing([]))
      .catch((error: Error) => {
        if (stale) return;
        const match = /Missing: (.*)\.$/.exec(error.message);
        if (match) setMissing(match[1].split(', '));
        else setCheckError(error.message);
      });
    return () => {
      stale = true;
    };
  }, [open, step, workspace.turtle, settings?.conformsToUri, settings?.createdWithLabel, settings?.keepVariableUri]); // eslint-disable-line

  // A variable opened as new, signed out or from a link may be one of the person's published ones: publishing it
  // would make a second variable, so the dialog looks again.
  const named = React.useMemo(() => (open && !update ? publishedVariable(workspace.turtle) : undefined), [open, update, workspace.turtle]);
  React.useEffect(() => {
    setOwn(named ? 'checking' : null);
    if (!named) return;
    let stale = false;
    resolvePublication(named)
      .then((found) => {
        if (stale) return;
        const mine = found.relation === 'yours' && found.record_id && (found.status === 'current' || found.status === 'waiting');
        setOwn(mine ? found : null);
      })
      .catch((error: unknown) => {
        console.error(error);
        // An IRI the network does not know is nobody's variable.
        if (!stale) setOwn(error instanceof NetworkError && error.service === 'query' && error.reason === 'not_found' ? null : 'failed');
      });
    return () => {
      stale = true;
    };
  }, [named, ownAttempt]);

  // Back would take this dialog away while the publication is sent, and its answer would find other work or edits.
  React.useEffect(() => (busy ? holdRoute('workspace') : undefined), [busy]);

  // What the service says of the version a new one replaces, to say when nothing would change. Asked again as the
  // record moves on.
  const recordId = open && step === 'check' ? update?.recordId : undefined;
  React.useEffect(() => {
    setReplaced(null);
    if (!recordId) return;
    let stale = false;
    fetchLatestPublication(recordId)
      .then((latest) => !stale && setReplaced(latest))
      // Without it the dialog only says less.
      .catch((error: unknown) => console.error(error));
    return () => {
      stale = true;
    };
  }, [recordId, update?.head, workspace.record?.version]);
  // Only for the version shown: the service compares what it has stored.
  const unchanged = Boolean(replaced?.unchanged) && !workspace.turtleDirty && sameTurtle(replaced?.stored_turtle ?? '', workspace.turtle);
  const definition = workspace.variable?.getComment()?.trim();
  const sets: string[] = workspace.variable?.sets ?? [];
  const setList = useSetList(open && step === 'check' && sets.length > 0);
  const setNames = setList && !setList.sets && !setList.error ? 'Loading…' : sets.map((uri) => setName(uri, setList?.sets)).join(', ');
  const unlisted = setList?.sets ? sets.filter((uri) => !setList.sets?.some((set) => set.uri === uri)) : [];

  const total = workspace.components.length;
  const unchecked = total - workspace.checkedCount;
  const unlinked = workspace.components.filter(needsLink);
  const creatorName = orcid.saved.find((item) => item.orcid === orcid.uri)?.name;
  // Publishing needs the best mark on the version shown here.
  const marked = auth.recorded && workspace.markStatus === 'marked';
  const refused = auth.recordRefusal ?? auth.publishRefusal;
  const canContinueCheck = !workspace.turtleDirty && missing !== null && missing.length === 0 && !checkError && marked && !refused && own !== 'checking';

  async function publish() {
    if (!settings || !orcid.uri) return;
    const creatorOrcid = orcid.uri;
    const replaces = update?.head ?? null;
    setBusy(true);
    setPublishError(null);
    setNetworkError(null);
    setWasUpdate(Boolean(replaces));
    setStep('publishing');
    try {
      const before = workspace.turtle.trim();
      const creatorSettings = { ...settings, creatorOrcid };
      // Write the ORCID into the visible Turtle so what is published is what the user sees.
      const ttl = (await applyCreatorOrcidToTurtle(before, creatorSettings)).trim();
      const prepared = await validatePreNanopubTurtle(ttl, creatorSettings);
      // The creator becomes a metadata step of the record; the publication names the record.
      const recordId = await workspace.preparePublication(ttl);

      const published = await auth.runProtected(
        () => publishNanopub(ttl, prepared.creatorOrcidUri ?? creatorOrcid, { recordId, client: clientInfo(), replaces }),
        'publish a nanopublication',
      );
      if (!published.nanopub_url) throw new Error('Backend did not return the nanopub URL.');
      // The account's list is the service's: it shows the publication on every device.
      if (recordId) void workspace.publicationDone(published, recordId);
      void publications.refresh();
      void orcid.remember(prepared.creatorOrcidUri ?? creatorOrcid);
      setResult(published);
      setStep('done');
    } catch (error) {
      console.error(error);
      if (error instanceof AuthRequiredError) {
        onOpenChange(false);
        return;
      }
      if (error instanceof NetworkError) {
        // The network's problem, not this service's: shown apart, and the work stays as it is.
        setNetworkError(error);
        setStep('confirm');
        return;
      }
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        // Nothing was published: say why, and go back to the check, where the version can be marked.
        const explained = explainRefusal(error);
        if (explained.record) workspace.publicationRefused(explained.record);
        setRefusal(explained.refusal);
        // The next attempt is confirmed again.
        setAgree(false);
        setStep('check');
        return;
      }
      setPublishError({
        message: error instanceof Error && error.message ? error.message : 'The service gave no reason.',
        // A 400 refuses what was sent (the Turtle or the ORCID iD): something must change before it is sent again.
        refused: error instanceof ApiError && error.status === 400,
      });
      setStep('confirm');
    } finally {
      setBusy(false);
    }
  }

  const steps: Array<{ id: Step; label: string }> = [
    { id: 'check', label: 'Check' },
    { id: 'creator', label: 'Creator' },
    { id: 'confirm', label: 'Confirm' },
  ];
  const stepIndex = steps.findIndex((item) => item.id === step);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-w-[640px]">
        <DialogHeader>
          <DialogTitle>{step === 'done' ? 'Published' : update ? 'Publish a new version' : 'Publish as a nanopublication'}</DialogTitle>
          <DialogDescription>
            {step === 'check' && 'Step 1 of 3 · Check the draft'}
            {step === 'creator' && 'Step 2 of 3 · Say who created it'}
            {step === 'confirm' && 'Step 3 of 3 · Confirm'}
            {step === 'publishing' && 'Signing and sending, this takes a few seconds'}
            {step === 'done' && 'Signed and sent to the nanopublication network'}
          </DialogDescription>
        </DialogHeader>

        {step !== 'done' && step !== 'publishing' && (
          <ol aria-label="Steps" className="m-0 mx-6 mt-4 grid list-none grid-cols-3 gap-2 p-0">
            {steps.map((item, index) => (
              <li key={item.id} className="flex flex-col gap-2" aria-current={index === stepIndex ? 'step' : undefined}>
                <span aria-hidden="true" className={cn('h-1 rounded-full', index <= stepIndex ? 'bg-primary' : 'bg-surface-3')} />
                <span className={cn('flex items-center gap-1.5 text-xs font-semibold', index <= stepIndex ? 'text-foreground' : 'text-muted-foreground')}>
                  {index < stepIndex && <CheckIcon className="size-3" strokeWidth={3} aria-hidden="true" />}
                  {item.label}
                </span>
              </li>
            ))}
          </ol>
        )}

        <DialogBody className="flex flex-col gap-4">
          {step === 'check' && (
            <>
              {refusal && <Callout tone="danger" title={refusal.title}>{refusal.text}</Callout>}
              <div className="flex flex-col gap-1.5 rounded-[14px] border border-border bg-background p-4">
                <div className="font-semibold">{variableTitle(workspace.variable)}</div>
                {update ? (
                  <div className="text-xs text-muted-foreground">
                    <span className="font-mono break-all">{update.variableUri ?? workspace.variable?.getIri()}</span>
                    {' · kept: this publishes a new version that replaces '}
                    <a href={update.head} target="_blank" rel="noopener noreferrer" className="font-mono">{shortNanopub(update.head)}</a>
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground">
                    <span className="font-mono break-all">{workspace.variable?.getIri() ?? 'Blank node'}</span>
                    {' · draft name, replaced by the permanent identifier on publishing'}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <div className="text-xs font-semibold text-muted-foreground">Definition to be published</div>
                <p className="m-0 text-sm break-words">{definition || 'This variable has no definition.'}</p>
              </div>
              <div className="flex flex-col gap-1">
                <div className="text-xs font-semibold text-muted-foreground">Variable sets</div>
                <p className="m-0 text-sm break-words">{sets.length ? setNames : 'None. Once published, a variable joins a set only with a new version.'}</p>
                <p className="m-0 text-xs text-muted-foreground">To change the definition or the sets, select the variable in the diagram.</p>
              </div>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {unchanged && (
                  <CheckItem warn title="Nothing has changed since the published version" text="Publishing would add a new version with the same description." />
                )}
                {own === 'checking' && <CheckItem pending title="Checking whether this is one of your published variables…" />}
                {own === 'failed' && (
                  <CheckItem
                    warn
                    title="Couldn’t check whether this is one of your published variables"
                    text="If it is, publishing makes a second variable instead of a new version."
                    action={<Button size="sm" variant="outline" onClick={() => setOwnAttempt((attempt) => attempt + 1)}>Try again</Button>}
                  />
                )}
                {own !== null && own !== 'checking' && own !== 'failed' && (
                  <CheckItem
                    warn
                    title={`This is your published variable${own.label ? ` “${own.label}”` : ''}`}
                    text="Publishing it here makes a second variable. To change the published one, make a new version."
                    action={
                      <Button
                        size="sm"
                        onClick={async () => {
                          const recordId = own.record_id;
                          onOpenChange(false);
                          if (recordId) await edit(recordId, workspace.turtle);
                        }}
                      >
                        Make a new version
                      </Button>
                    }
                  />
                )}
                {!auth.user ? (
                  <CheckItem
                    error
                    title="You are signed out"
                    text="Sign in again to mark this version as best and publish it. Your work stays on this page."
                    action={<Button size="sm" onClick={() => auth.openSignIn('publish a nanopublication')}>Sign in</Button>}
                  />
                ) : refused ? (
                  <CheckItem
                    error
                    title="This account cannot publish yet"
                    text={refused}
                  />
                ) : !auth.recorded ? (
                  <CheckItem
                    error
                    title="Publishing needs an account"
                    text="Sign-in is switched off on this deployment. Only a version marked as best can be published, and only accounts can mark one."
                  />
                ) : marked ? (
                  <CheckItem ok title={`You marked this version as best (v${workspace.record?.markedVersion})`} text="Only the version marked as best can be published." />
                ) : (
                  <CheckItem
                    error
                    title={workspace.markStatus === 'outdated' ? 'You marked an earlier version as best' : 'Mark this version as best first'}
                    text="Only the version you mark as best can be published. Marking it does not publish it."
                    action={
                      <Button size="sm" disabled={workspace.turtleDirty || workspace.rendering} onClick={() => setMarking(true)}>
                        Mark as best
                      </Button>
                    }
                  />
                )}
                <CheckItem
                  ok={unchecked <= 0}
                  warn={unchecked > 0}
                  title={unchecked <= 0 ? `You checked all ${total} components` : unchecked === total ? `None of the ${total} components is checked yet` : `${unchecked} of ${total} components are not checked yet`}
                  text={unchecked > 0 ? 'You can still publish, but every draft deserves a look first.' : 'Marked in the review list.'}
                />
                <CheckItem
                  ok={!workspace.turtleDirty}
                  warn={workspace.turtleDirty && !workspace.turtleError}
                  error={workspace.turtleDirty && Boolean(workspace.turtleError)}
                  title={workspace.turtleDirty ? 'The Turtle has edits the diagram does not show' : 'The Turtle and the diagram match'}
                  text={
                    workspace.turtleDirty && workspace.turtleError
                      ? `The diagram could not be updated: ${workspace.turtleError.message}`
                      : workspace.turtleDirty
                        ? 'Update the diagram first, so you publish what you reviewed.'
                        : 'What you see in the Turtle tab is what is published, with the permanent identifier in place of the draft names.'
                  }
                  action={workspace.turtleDirty ? <Button size="sm" variant="outline" disabled={workspace.rendering} onClick={() => void workspace.applyTurtle()}>Update diagram</Button> : undefined}
                />
                {unlisted.length > 0 && (
                  <CheckItem warn title={unlisted.length === 1 ? 'One variable set is not in the list' : `${unlisted.length} variable sets are not in the list`} text={`${unlisted.join(', ')}. ${NOT_LISTED}`} />
                )}
                {unlinked.length > 0 && (
                  <CheckItem
                    warn
                    title={`${unlinked.length} ${unlinked.length === 1 ? 'component has' : 'components have'} no vocabulary link`}
                    text={`${unlinked.map((item) => item.label).join(', ')}. You can publish without a link.`}
                  />
                )}
                {checkError ? (
                  <CheckItem error title="The Turtle cannot be prepared" text={checkError} />
                ) : missing === null ? (
                  <CheckItem pending title="Checking the nanopublication metadata…" />
                ) : missing.length ? (
                  <CheckItem
                    warn
                    title="Nanopublication metadata is missing"
                    text={`Missing: ${missing.join(', ')}. Adding it may give the variable a new w3id IRI.`}
                    action={
                      <Button
                        size="sm"
                        disabled={applying}
                        onClick={async () => {
                          setApplying(true);
                          try {
                            await workspace.applyNanopubMetadata();
                          } finally {
                            setApplying(false);
                          }
                        }}
                      >
                        {applying && <Spinner />}
                        Add the metadata
                      </Button>
                    }
                  />
                ) : (
                  <CheckItem ok title="Nanopublication metadata is in place" text="dct:conformsTo, dct:identifier, dct:created and pav:createdWith. Your ORCID iD follows in the next step." />
                )}
              </ul>
            </>
          )}

          {step === 'creator' && (
            <>
              <OrcidPicker choice={orcid} idPrefix="publish" describedBy="publish-orcid-help" autoFocus />
              <Callout tone="neutral" id="publish-orcid-help">
                Your iD is written into the variable as <code className="font-mono text-xs">dct:creator</code> and <code className="font-mono text-xs">prov:wasAttributedTo</code>. The service signs the nanopublication with its own key, and the nanopublication itself may name the service as its creator.
              </Callout>
            </>
          )}

          {step === 'confirm' && (
            <>
              <dl className="m-0 grid grid-cols-[112px_minmax(0,1fr)] overflow-hidden rounded-[14px] border border-border text-[13px] leading-[19px]">
                <SummaryRow term="Variable">{variableTitle(workspace.variable)}</SummaryRow>
                {/* The IRIs in the Turtle are draft names: the backend gives the variable its IRI from the first
                    nanopublication's code, and every part named after a variable that IRI with its own fragment, and
                    keeps it for this record's later publications. */}
                {update ? (
                  <>
                    <SummaryRow term="Identifier" mono>{update.variableUri ?? 'Kept from the version it replaces'}</SummaryRow>
                    <SummaryRow term="Replaces" mono>
                      <a href={update.head} target="_blank" rel="noopener noreferrer">{update.head}</a>
                    </SummaryRow>
                  </>
                ) : (
                  <SummaryRow term="Identifier">
                    <span className="break-normal font-normal">Given on publishing, from the nanopublication’s own code, and kept when you publish this record again</span>
                  </SummaryRow>
                )}
                <SummaryRow term="Creator" mono>
                  <span className="flex items-center gap-2">
                    <OrcidMark className="size-[18px] text-[9px]" />
                    {creatorName && <span className="font-sans text-[13px] font-semibold">{creatorName}</span>}
                    {orcid.uri}
                  </span>
                </SummaryRow>
                <SummaryRow term="Signed by" last>The service’s signing key</SummaryRow>
              </dl>
              <Callout tone="warning" title="Publishing is permanent and public">
                Anyone can read the nanopublication, and nobody can edit or delete it. If something turns out wrong, you can publish a retraction, which also stays public.
              </Callout>
              {networkError && (
                <NetworkProblem title={networkTitle(networkError.reason)} message={networkError.message}>
                  {networkAdvice(networkError, 'publication')}
                </NetworkProblem>
              )}
              {publishError && (
                <Callout tone="danger" title="Publishing failed">
                  <span className="block break-words">{publishError.message}</span>
                  <span className="mt-1 block">
                    {publishError.refused
                      ? 'Nothing was published. Fix what the message says, then publish again.'
                      : 'Try again in a moment. If it keeps failing, write to the contacts at the bottom of the start page.'}
                  </span>
                </Callout>
              )}
              <div className="flex items-start gap-2.5 text-sm leading-5">
                <Checkbox id="publish-agree" className="mt-px" checked={agree} onCheckedChange={(value) => setAgree(value === true)} />
                <label htmlFor="publish-agree">I checked the components and links, and I want to publish this variable.</label>
              </div>
            </>
          )}

          {step === 'publishing' && (
            <div role="status" className="flex flex-col items-center gap-3.5 py-8 text-center">
              <Spinner className="size-9 text-primary" />
              <div className="font-semibold">Signing and publishing</div>
              <div className="text-[13px] text-muted-foreground">Sending the nanopublication to the network</div>
            </div>
          )}

          {step === 'done' && result && (
            <>
              <div className="flex items-center gap-3.5">
                <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary">
                  <CheckIcon className="size-6" strokeWidth={2.6} />
                </span>
                <div>
                  <div className="text-base font-semibold">
                    {wasUpdate ? 'The new version is a public nanopublication' : 'Your variable is now a public nanopublication'}
                  </div>
                  <div className="text-[13px] text-muted-foreground">
                    {wasUpdate ? 'It replaces the version before, and the variable keeps its identifier. ' : ''}
                    It is listed under Publications on every device you sign in on. The nanopublication network may take a minute to show it.
                  </div>
                </div>
              </div>
              <div className="flex flex-col overflow-hidden rounded-[14px] border border-border">
                <ResultRow label="Nanopublication" value={result.nanopub_url} href={result.nanopub_url} />
                {result.variable_uri && <ResultRow label="Variable identifier" value={result.variable_uri} href={result.variable_uri} last />}
              </div>
              {result.published_to && <p className="m-0 text-xs text-muted-foreground">Published to {result.published_to}</p>}
            </>
          )}
        </DialogBody>

        <DialogFooter>
          {step === 'check' && (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button disabled={!canContinueCheck} onClick={() => setStep('creator')}>Continue</Button>
            </>
          )}
          {step === 'creator' && (
            <>
              <Button variant="ghost" onClick={() => setStep('check')}>Back</Button>
              <Button
                onClick={() => {
                  if (orcid.require()) setStep('confirm');
                }}
              >
                Continue
              </Button>
            </>
          )}
          {step === 'confirm' && (
            <>
              <Button variant="ghost" onClick={() => setStep('creator')}>Back</Button>
              <Button disabled={!agree || !orcid.uri || busy} onClick={() => void publish()}>Publish nanopublication</Button>
            </>
          )}
          {step === 'done' && result && (
            <>
              <Button variant="outline" asChild>
                <a href={result.nanopub_url} target="_blank" rel="noopener noreferrer" className="text-foreground no-underline">
                  Open nanopublication <ExternalLinkIcon aria-hidden="true" />
                </a>
              </Button>
              <Button
                onClick={() => {
                  onOpenChange(false);
                  navigate('publications');
                }}
              >
                View publications
              </Button>
            </>
          )}
        </DialogFooter>
        {/* Nested in this dialog, so the two stack as one modal layer. */}
        <MarkBestDialog
          open={marking}
          onOpenChange={(next) => {
            setMarking(next);
            if (!next) setRefusal(null);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function CheckItem({
  ok,
  warn,
  error,
  pending,
  title,
  text,
  action,
}: {
  ok?: boolean;
  warn?: boolean;
  error?: boolean;
  pending?: boolean;
  title: string;
  text?: string;
  action?: React.ReactNode;
}) {
  const icon = pending ? <Spinner className="size-5 text-muted-foreground" />
    : error ? <AlertTriangleIcon className="size-5 text-destructive-soft-foreground" aria-hidden="true" />
      : warn ? <AlertTriangleIcon className="size-5 text-warning-foreground" aria-hidden="true" />
        : ok ? <CircleCheckIcon className="size-5 text-primary" aria-hidden="true" />
          : <InfoIcon className="size-5 text-muted-foreground" aria-hidden="true" />;
  return (
    <li className="flex items-start gap-3 py-2.5">
      <span className="shrink-0">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="font-medium">{title}</div>
        {text && <div className="text-[13px] break-words text-muted-foreground">{text}</div>}
        {action && <div className="mt-2">{action}</div>}
      </div>
    </li>
  );
}

function SummaryRow({ term, children, mono, last }: { term: string; children: React.ReactNode; mono?: boolean; last?: boolean }) {
  return (
    <>
      <dt className={cn('bg-surface-2 px-3.5 py-3 text-muted-foreground', !last && 'border-b border-border')}>{term}</dt>
      <dd className={cn('m-0 px-3.5 py-3 break-all', mono ? 'font-mono text-xs' : 'font-semibold', !last && 'border-b border-border')}>{children}</dd>
    </>
  );
}

function ResultRow({ label, value, href, last }: { label: string; value: string; href: string; last?: boolean }) {
  return (
    <div className={cn('flex items-center gap-3 px-3.5 py-3', !last && 'border-b border-border')}>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">{label}</div>
        <a href={href} target="_blank" rel="noopener noreferrer" className="block truncate font-mono text-[12.5px]">{value}</a>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={async () => {
          await navigator.clipboard.writeText(value);
          toast(`${label} copied`);
        }}
      >
        <CopyIcon aria-hidden="true" /> Copy
      </Button>
    </div>
  );
}
