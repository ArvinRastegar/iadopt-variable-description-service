import * as React from 'react';
import { ClipboardPasteIcon, FileUpIcon } from 'lucide-react';
import { Parser } from 'n3';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label, Textarea } from '@/components/ui/fields';
import { AuthRequiredError, NetworkError, resolvePublication, type ResolvedPublication } from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { navigate } from '../router';
import { useWorkspace } from '../state/workspace';
import { OpenPublishedButton, OpenPublishedDialog, useOpenPublished } from './OpenPublished';

/**
 * A published variable's IRI: made from its first nanopublication's artifact code, or named with a date and time, as
 * variables published before that are. Drafts made then carry such a name too; the network does not know them, so
 * they open as before.
 */
const PUBLISHED_VARIABLE = /^https:\/\/w3id\.org\/iadopt\/variable\/(?:RA[A-Za-z0-9_-]{43}|[0-9]{8}T[0-9]{6}-[0-9]{2})$/;
// Written out: the shared prefix map in extract.js takes on the prefixes of every Turtle that is opened.
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const IOP_VARIABLE = 'https://w3id.org/iadopt/ont/Variable';

/**
 * The published variable the Turtle describes: its subject typed iop:Variable, however the Turtle writes it. A part
 * named after a variable (`<IRI>#hasObjectOfInterest`) does not count: a copy keeps its source's part names until it
 * is published. Turtle that does not parse names none, and opens as before, which says why.
 */
export function publishedVariable(text: string): string | undefined {
  try {
    return new Parser().parse(text).find((quad: Record<'subject' | 'predicate' | 'object', { value: string }>) =>
      quad.predicate.value === RDF_TYPE && quad.object.value === IOP_VARIABLE && PUBLISHED_VARIABLE.test(quad.subject.value),
    )?.subject.value;
  } catch {
    return undefined;
  }
}

/**
 * Open a Turtle file, paste Turtle or open a published variable from a link. Each replaces the workspace content
 * and draws the diagram. Turtle that names one of the account's own published variables asks first whether to make
 * a new version of it or a new variable from it, so a new version does not become a second variable by mistake;
 * when that cannot be checked, it asks whether to try again or open it as it is.
 */
export function useOpenTurtle() {
  const auth = useAuth();
  const workspace = useWorkspace();
  const published = useOpenPublished();
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [pasteOpen, setPasteOpen] = React.useState(false);
  const [linkOpen, setLinkOpen] = React.useState(false);
  const [ownVariable, setOwnVariable] = React.useState<{ found: ResolvedPublication; text: string } | null>(null);
  const [unchecked, setUnchecked] = React.useState<{ why: string; text: string } | null>(null);

  const { contentMark, openTurtle } = workspace;
  const loads = React.useRef(0);
  // Whether the page that asked is still shown: its questions go with it.
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // `signedIn` for a caller that has just learnt of a sign-in the page did not show yet.
  const load = React.useCallback(async (text: string, signedIn = auth.recorded) => {
    const serial = ++loads.current;
    const iri = signedIn ? publishedVariable(text) : undefined;
    if (iri) {
      const mark = contentMark();
      const checking = toast.loading('Checking whether this is one of your published variables…');
      let found: ResolvedPublication | null = null;
      let why: string | null = null;
      try {
        found = await resolvePublication(iri);
      } catch (error) {
        console.error(error);
        // An IRI the network does not know, such as a draft's name, is nobody's: it opens as any Turtle does.
        if (error instanceof AuthRequiredError) why = 'Your session has ended. Sign in, then try again.';
        else if (!(error instanceof NetworkError && error.service === 'query' && error.reason === 'not_found')) why = error instanceof Error ? error.message : 'The service gave no reason.';
      } finally {
        toast.dismiss(checking);
      }
      // Something else was opened meanwhile: that stays.
      if (serial !== loads.current) return;
      // The work changed while the network was asked: it stays too, and the person is told why nothing opened.
      if (mark !== contentMark()) {
        toast('The Turtle wasn’t opened', { description: 'Your work changed while this was checked, so it stays as it is. Open the Turtle again to replace it.' });
        return;
      }
      const own = found && found.relation === 'yours' && found.record_id && (found.status === 'current' || found.status === 'waiting') ? found : null;
      if ((why || own) && !mounted.current) {
        toast('The Turtle wasn’t opened', { description: 'You left the page while it was being checked. Open it again to go on.' });
        return;
      }
      if (why) {
        setUnchecked({ why, text });
        return;
      }
      if (own) {
        setOwnVariable({ found: own, text });
        return;
      }
    }
    navigate('workspace');
    await openTurtle(text);
  }, [auth.recorded, contentMark, openTurtle]);

  const element = (
    <>
      <input
        ref={fileInput}
        type="file"
        accept=".ttl,.n3,.nt,text/turtle"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) await load(await file.text());
        }}
      />
      <PasteTurtleDialog open={pasteOpen} onOpenChange={setPasteOpen} onSubmit={async (text) => { setPasteOpen(false); await load(text); }} />
      <OpenPublishedDialog open={linkOpen} onOpenChange={setLinkOpen} />
      <OwnVariableDialog
        found={ownVariable?.found ?? null}
        onNewVersion={async () => {
          const recordId = ownVariable?.found.record_id;
          const text = ownVariable?.text;
          setOwnVariable(null);
          // The Turtle the person opened becomes the new version, not the version the network holds.
          if (recordId) await published.edit(recordId, text);
        }}
        onNewVariable={async () => {
          const text = ownVariable?.text ?? '';
          setOwnVariable(null);
          navigate('workspace');
          await openTurtle(text);
        }}
        onCancel={() => setOwnVariable(null)}
      />
      <Dialog open={unchecked !== null} onOpenChange={(open) => !open && setUnchecked(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Couldn’t check whether this variable is yours</DialogTitle>
            <DialogDescription>
              If it is one of your published variables, opening it as it is would make a second variable when you publish it, not a new version.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="m-0 text-[13px] break-words text-muted-foreground">{unchecked?.why}</p>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={async () => {
                const text = unchecked?.text ?? '';
                setUnchecked(null);
                navigate('workspace');
                await openTurtle(text);
              }}
            >
              Open it as it is
            </Button>
            <Button
              onClick={async () => {
                const text = unchecked?.text ?? '';
                // Signed out, the sign-in dialog opens first and this question stays.
                if (!(await auth.requireUser('open your Turtle'))) return;
                setUnchecked(null);
                await load(text, true);
              }}
            >
              Try again
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  return {
    element,
    openFile: () => fileInput.current?.click(),
    openPaste: () => setPasteOpen(true),
    openLink: async () => {
      if (await auth.requireUser('open a published variable')) setLinkOpen(true);
    },
  };
}

/** Turtle of one of the account's own published variables: a new version of it, or a new variable from it? */
function OwnVariableDialog({
  found,
  onNewVersion,
  onNewVariable,
  onCancel,
}: {
  found: ResolvedPublication | null;
  onNewVersion: () => void;
  onNewVariable: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog open={found !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>This is one of your published variables</DialogTitle>
          <DialogDescription>
            {found?.label ? `“${found.label}”` : 'This variable'} is published from your account. A new version starts from the Turtle you opened, keeps the identifier and replaces the current version; a new variable gets an identifier of its own.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <p className="m-0 font-mono text-xs break-all text-muted-foreground">{found?.variable_uri}</p>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onNewVariable}>Start a new variable</Button>
          <Button onClick={onNewVersion}>Make a new version</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PasteTurtleDialog({
  open,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (text: string) => void;
}) {
  const { recorded } = useAuth();
  const [text, setText] = React.useState('');
  React.useEffect(() => {
    if (!open) setText('');
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Paste Turtle</DialogTitle>
          <DialogDescription>
            {recorded
              ? 'Paste an I-ADOPT variable in Turtle. It is drawn in your browser and, because you are signed in, recorded with your account.'
              : 'Paste an I-ADOPT variable in Turtle. It is drawn in your browser; nothing is sent.'}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-1.5">
          <Label htmlFor="paste-turtle">Turtle</Label>
          <Textarea
            id="paste-turtle"
            rows={14}
            spellCheck={false}
            className="font-mono text-[12.5px] leading-5"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={'@prefix iop: <https://w3id.org/iadopt/ont/> .\n…'}
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!text.trim()} onClick={() => onSubmit(text)}>Visualize</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function OpenTurtleButtons({ open }: { open: ReturnType<typeof useOpenTurtle> }) {
  // A decomposition's result would take the place of what they open.
  const { decomposing } = useWorkspace();
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={decomposing} onClick={open.openFile}><FileUpIcon aria-hidden="true" />Open file</Button>
      <Button variant="outline" size="sm" disabled={decomposing} onClick={open.openPaste}><ClipboardPasteIcon aria-hidden="true" />Paste Turtle</Button>
      <OpenPublishedButton disabled={decomposing} onClick={() => void open.openLink()} />
    </div>
  );
}
