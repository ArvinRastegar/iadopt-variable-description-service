import * as React from 'react';
import { Parser } from 'n3';
import { toast } from 'sonner';

import { toastError } from '@/components/ui/feedback';
import extract from '@/lib/extract.js';
import mergeCurrentTurtle from '@/lib/mergeCurrentTurtle.js';
import { applyPreNanopubSettingsToTurtle, applyPublishedNames, publishedName } from '@/lib/applyPreNanopubSettingsToTurtle.js';
import { Entity, type Concept, type Variable } from '@/model/models.js';
import { clientInfo } from '@/lib/clientInfo';
import { clip, componentName, recordRole, snapshotComponents, type ComponentState } from '@/lib/iadopt/changes';
import { applyEdit, fieldsOf, type EditedTexts } from '@/lib/iadopt/editing';
import { DEFAULT_ORDER, layoutVariable, type Layout } from '@/lib/iadopt/layout';
import { labelOf, listComponents, stableKey, type ComponentInfo } from '@/lib/iadopt/model';
import { dropTabCopy, readTabCopy, registerWork, saveTabCopy } from '@/lib/leaving';
import { readJson, WORKSPACE_DRAFT_KEY, WORKSPACE_KEPT_DRAFTS_KEY, writeJson, writeString } from '@/lib/storage';
import {
  AuthRequiredError,
  fetchModelOptions,
  fetchPreparationOptions,
  lookupCatalogue,
  streamDecomposition,
  type CatalogueLookup,
  type LatestPublication,
  type ModelOptions,
  type PreparationOptions,
  type PublishResult,
  type VariableSet,
} from '@/shared/api';
import { useAuth } from '@/shared/auth';
import { markStatusOf, restoredRecord, sameTurtle, useRecorder, type MarkResult, type MarkStatus, type RecordState } from './recording';

/*
 * Everything the workspace shows and edits. The visible Turtle is the source of truth for export
 * and publishing, as before; the diagram model is rebuilt from it whenever the user applies it.
 * For a signed-in account, the work is also recorded step by step (see ./recording).
 */

export interface RunSettings {
  provider: string;
  model: string;
}

/** A variable set chosen for the next decomposition, with the name people read. */
export type ChosenSet = Pick<VariableSet, 'uri' | 'label'>;

function readChosenSets(value: unknown): ChosenSet[] {
  return Array.isArray(value) ? value.filter((set) => typeof set?.uri === 'string' && typeof set.label === 'string') : [];
}

export interface RunInfo extends RunSettings {
  finishedAt: string;
}

export interface RenderError {
  phase: 'Parsing' | 'Rendering';
  message: string;
  /** The Turtle that failed, so the error is only shown next to that text. */
  source: string;
}

/**
 * The published variable the workspace makes a new version of: publishing replaces `head`, the version the
 * person opened, and keeps the variable's IRI.
 */
export interface UpdateTarget {
  recordId: string;
  head: string;
  variableUri: string | null;
  label: string | null;
}

function readUpdateTarget(value: unknown): UpdateTarget | null {
  if (!value || typeof value !== 'object') return null;
  const target = value as Partial<UpdateTarget>;
  if (typeof target.recordId !== 'string' || typeof target.head !== 'string') return null;
  return {
    recordId: target.recordId,
    head: target.head,
    variableUri: typeof target.variableUri === 'string' ? target.variableUri : null,
    label: typeof target.label === 'string' ? target.label : null,
  };
}

/**
 * Whether the definition's variable is already in the I-ADOPT catalogue (issue 7): checked alongside every
 * decomposition, or when the person asks. `definition` is the text that was checked.
 */
export type CatalogueCheck =
  | { status: 'idle' }
  | { status: 'checking'; definition: string }
  | { status: 'done'; definition: string; result: CatalogueLookup }
  | { status: 'failed'; definition: string; message: string };

interface Draft {
  definition: string;
  rawOutput: string;
  validationErrors: string[] | null;
  schemaValid: boolean | null;
  turtle: string;
  checks: Record<string, true>;
  run: RunInfo | null;
  savedAt: string;
  /** The record of this work, for the account it belongs to. */
  record?: RecordState | null;
  /** The published variable this work is a new version of. */
  update?: UpdateTarget | null;
  /** The variable sets its next decomposition joins. */
  runSets?: ChosenSet[];
  /** The tab that saved it. */
  tab?: string;
}

/** A draft kept on this device when a variable opened from Similar variables, a shared link or another tab took its place. */
interface KeptDraft {
  id: string;
  /** Its definition, else its variable's label. */
  name: string;
  draft: Draft;
  /** For a draft another tab saved: that tab. */
  from?: string;
}

function readKeptDrafts(): KeptDraft[] {
  const stored = readJson<unknown>(WORKSPACE_KEPT_DRAFTS_KEY, []);
  if (!Array.isArray(stored)) return [];
  // Anything else under the key, such as an entry edited by hand, is left out rather than breaking the page.
  return stored.filter((kept): kept is KeptDraft => (
    typeof kept?.id === 'string' && typeof kept.name === 'string' && typeof kept.draft === 'object' && kept.draft !== null
  ));
}

/** How an opening treats the work it replaces: one from Similar variables keeps the person's. */
export interface OpenOptions {
  keep?: boolean;
}

/** A mark of the work shown, for telling whether it changed (see `contentMark`). */
function markOf(generation: number, decompositions: number, definition: string, turtle: string): string {
  return `${generation}\u0000${decompositions}\u0000${definition}\u0000${turtle}`;
}

interface WorkspaceValue {
  definition: string;
  setDefinition: (value: string) => void;
  rawOutput: string;
  validationErrors: string[] | null;
  schemaValid: boolean | null;
  decomposeError: string | null;
  decomposing: boolean;
  /** A decomposition runs whose result hasn't come yet: until it comes, Stop can end the run. */
  stoppable: boolean;
  decomposeStartedAt: number | null;
  run: RunInfo | null;
  runSettings: RunSettings;
  setRunSettings: (settings: RunSettings) => void;
  modelOptions: ModelOptions | null;
  preparationOptions: PreparationOptions | null;
  preparationError: string | null;

  turtle: string;
  setTurtle: (value: string) => void;
  renderedTurtle: string;
  turtleDirty: boolean;
  variable: Variable | null;
  layout: Layout | null;
  components: ComponentInfo[];
  /** The render error of the Turtle that is visible now, if drawing that text failed. */
  turtleError: RenderError | null;
  rendering: boolean;
  order: string;
  setOrder: (order: string) => void;

  selected: Concept | null;
  /** Select a component. Unsaved edits of another one are asked about first, unless `force` is set. */
  select: (comp: Concept | null, options?: { force?: boolean }) => void;
  /** The inspector sets this while it has unsaved edits: it asks the person, then goes on. */
  setEditsGuard: (ask: ((go: () => void) => void) | null) => void;
  /** Do what would lose or leave out unsaved edits: at once when there are none, else once the person has answered. */
  afterEdits: (go: () => void) => void;
  isChecked: (comp: Concept) => boolean;
  toggleChecked: (comp: Concept) => void;
  checkedCount: number;

  hasContent: boolean;
  /** The page was opened with a shared ?ttl= link. */
  openedFromUrl: boolean;
  decompose: (options?: { confirmed?: boolean }) => Promise<void>;
  /** The variable sets the next decomposition's result joins. */
  runSets: ChosenSet[];
  setRunSets: (sets: ChosenSet[]) => void;
  /** Decompose waits on the person: it would make a new variable of the new version shown. */
  confirmingNewVariable: boolean;
  keepNewVersion: () => void;
  /** Stop the running decomposition: its result never comes, and the previous one is shown again. */
  stopDecomposition: () => void;
  /** The latest catalogue check of the definition. */
  catalogue: CatalogueCheck;
  /** Check the definition as it is now against the I-ADOPT catalogue. */
  checkCatalogue: () => void;
  /** "Update diagram": draw the visible Turtle and record it as an applied change. */
  applyTurtle: () => Promise<boolean>;
  /**
   * Open Turtle in place of the work; with `keep`, from Similar variables, the person's work it replaces is kept.
   * Whether it was drawn; null when other work took the workspace before it was.
   */
  openTurtle: (turtle: string, options?: OpenOptions) => Promise<boolean | null>;
  /** Apply an edit to the model; true when it was saved into the Turtle. */
  mutate: (change: () => EditedTexts | void) => Promise<boolean>;
  applyNanopubMetadata: () => Promise<boolean>;

  /** The record of this work, when the signed-in account is recorded. */
  record: RecordState | null;
  /** Whether the version the person sees is the one marked as best. */
  markStatus: MarkStatus;
  /** Mark the drawn version as best, with an optional note. */
  markBest: (note: string) => Promise<MarkResult>;
  /**
   * Make the visible Turtle the one about to be published (with the creator written in), record
   * that metadata step, and resolve with the record id once every step was sent.
   */
  preparePublication: (turtle: string) => Promise<string | null>;
  /** The backend refused a publication: the best mark does not hold, or the record is gone. */
  publicationRefused: (reason: 'outdated' | 'gone') => void;

  /** The published variable this work is a new version of, when it is one. */
  update: UpdateTarget | null;
  /**
   * Carry on with one of the account's published variables: draw the version the network holds and continue its
   * record, so publishing makes a new version that keeps the IRI and replaces the version opened. With `keep`, from
   * Similar variables, the person's work it replaces is kept. Whether it was drawn; null when other work took the
   * workspace before it was.
   */
  continuePublished: (latest: LatestPublication, options?: OpenOptions) => Promise<boolean | null>;
  /** A publication went out: the work gets the published names, and further publications from it are new versions of it. */
  publicationDone: (result: PublishResult, recordId: string) => Promise<void>;
  /**
   * A mark of the work shown now: it changes when other work is opened, a decomposition begins, or the definition or
   * Turtle is edited.
   */
  contentMark: () => string;

  /** The drafts kept on this device while variables opened from Similar variables are worked on, newest first. */
  keptDrafts: { id: string; name: string; savedAt?: string }[];
  /** Whether the work shown now is the person's, which an opening from Similar variables keeps. */
  showsOwnWork: boolean;
  /** Carry on with a kept draft; the work shown now, when it is the person's, is kept in its place. */
  restoreKept: (id: string) => void;
  /** Let a kept draft go; its notice takes it back until the notice is closed. */
  discardKept: (id: string) => void;
}

const WorkspaceContext = React.createContext<WorkspaceValue | null>(null);

export function useWorkspace(): WorkspaceValue {
  const value = React.useContext(WorkspaceContext);
  if (!value) throw new Error('useWorkspace must be used inside WorkspaceProvider');
  return value;
}

function initialTurtleFromUrl(): string | null {
  try {
    const value = new URL(window.location.href).searchParams.get('ttl');
    if (!value?.trim()) return null;
    try {
      return decodeURI(value);
    } catch {
      // A literal % (as in "50% saturation") is not an escape; keep the text as it is.
      return value;
    }
  } catch {
    return null;
  }
}

/** Whether a draft holds other work than another one; when it was saved does not matter. */
function otherWork(draft: Draft, other: Draft): boolean {
  return (draft.definition ?? '') !== (other.definition ?? '')
    || (draft.rawOutput ?? '') !== (other.rawOutput ?? '')
    || !sameTurtle(draft.turtle ?? '', other.turtle ?? '')
    || JSON.stringify(Object.keys(draft.checks ?? {}).sort()) !== JSON.stringify(Object.keys(other.checks ?? {}).sort());
}

/** Everything a draft holds, without when and where it was saved, for telling whether it changed. */
function contentOf(draft: Draft | null): string {
  return JSON.stringify([
    draft?.definition ?? '', draft?.rawOutput ?? '', draft?.validationErrors ?? null, draft?.schemaValid ?? null,
    draft?.turtle ?? '', draft?.checks ?? {}, draft?.run ?? null, draft?.record ?? null, draft?.update ?? null, draft?.runSets ?? [],
  ]);
}

/** What an empty workspace holds, for comparing with a draft where none was stored. */
const NO_WORK = { definition: '', rawOutput: '', turtle: '', checks: {} } as unknown as Draft;

const newId = () => Math.random().toString(36).slice(2, 8);

/** The label a draft's Turtle gives its variable, for naming a draft whose definition box is empty. */
function labelInTurtle(turtle: string): string | undefined {
  try {
    const quads = new Parser().parse(turtle) as Array<Record<'subject' | 'predicate' | 'object', { value: string }>>;
    const variable = quads.find((quad) => quad.object.value === 'https://w3id.org/iadopt/ont/Variable')?.subject;
    return quads.find((quad) => quad.subject.value === variable?.value && quad.predicate.value === 'http://www.w3.org/2000/01/rdf-schema#label')?.object.value;
  } catch {
    return undefined;
  }
}

function holdsWork(draft: Draft): boolean {
  return Boolean(draft.definition?.trim() || draft.rawOutput?.trim() || draft.turtle?.trim());
}

function parsesAsTurtle(text: string): boolean {
  try {
    new Parser().parse(text);
    return true;
  } catch {
    return false;
  }
}

export function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const auth = useAuth();
  const { logEvent, requireUser, runProtected } = auth;

  const urlTurtle = React.useMemo(() => initialTurtleFromUrl(), []);
  const savedDraft = React.useMemo(() => readJson<Draft | null>(WORKSPACE_DRAFT_KEY, null), []);
  // The work this tab left with, for ROHub; it is used once, by this page load.
  const tabCopy = React.useMemo(() => readTabCopy<Draft>(), []);
  // A shared ?ttl= link opens its Turtle; the earlier draft can still be restored from a notice.
  const draft = urlTurtle === null ? tabCopy ?? savedDraft : null;

  const [definition, setDefinition] = React.useState(draft?.definition ?? '');
  const [rawOutput, setRawOutput] = React.useState(draft?.rawOutput ?? '');
  const [validationErrors, setValidationErrors] = React.useState<string[] | null>(draft?.validationErrors ?? null);
  const [schemaValid, setSchemaValid] = React.useState<boolean | null>(draft?.schemaValid ?? null);
  const [decomposeError, setDecomposeError] = React.useState<string | null>(null);
  const [decomposing, setDecomposing] = React.useState(false);
  const [stoppable, setStoppable] = React.useState(false);
  const [decomposeStartedAt, setDecomposeStartedAt] = React.useState<number | null>(null);
  const [run, setRun] = React.useState<RunInfo | null>(draft?.run ?? null);
  const [runSets, setRunSets] = React.useState<ChosenSet[]>(() => readChosenSets(draft?.runSets));
  // Read when a run begins, which may be right after a save changed them.
  const runSetsRef = React.useRef(runSets);
  runSetsRef.current = runSets;
  const [modelOptions, setModelOptions] = React.useState<ModelOptions | null>(null);
  const [runSettings, setRunSettings] = React.useState<RunSettings>({ provider: 'psnc', model: '' });
  const [preparationOptions, setPreparationOptions] = React.useState<PreparationOptions | null>(null);
  const [preparationError, setPreparationError] = React.useState<string | null>(null);

  const [turtle, setTurtle] = React.useState(urlTurtle ?? draft?.turtle ?? '');
  const [renderedTurtle, setRenderedTurtleState] = React.useState('');
  // The Turtle the diagram was drawn from, readable at once after it changes.
  const renderedRef = React.useRef('');
  const setRenderedTurtle = React.useCallback((value: string) => {
    renderedRef.current = value;
    setRenderedTurtleState(value);
  }, []);
  const initialRecord = React.useMemo(() => (draft ? restoredRecord(draft.record, draft.turtle ?? '') : null), [draft]);
  const recorder = useRecorder(auth, initialRecord);
  const [update, setUpdate] = React.useState<UpdateTarget | null>(() => (draft ? readUpdateTarget(draft.update) : null));
  // Another account's record (a draft left in this browser) is not this person's, and a new version is only one of
  // the record this work continues: everything that keeps a published IRI goes by this one value.
  const record = recorder.record;
  const ownRecord = record && auth.user?.id === record.ownerId ? record : null;
  const activeUpdate = update && ownRecord && ownRecord.id === update.recordId ? update : null;
  // Counts what replaced the workspace's work, so a slow lookup can tell that something else was opened meanwhile.
  const generationRef = React.useRef(0);
  // What a variable opened from Similar variables showed, as long as the person has not changed it.
  const openedMark = React.useRef<string | null>(null);
  // The recorder's functions never change, so callbacks can depend on them.
  const {
    opened: recordOpened,
    adopted: recordAdopted,
    restored: recordRestored,
    applied: recordApplied,
    checked: recordChecked,
    markBest: recordBest,
    flush: flushRecord,
    refused: recordRefused,
  } = recorder;
  const [layout, setLayout] = React.useState<Layout | null>(null);
  const [renderError, setRenderError] = React.useState<RenderError | null>(null);
  const [rendering, setRendering] = React.useState(false);
  const [order, setOrderState] = React.useState(DEFAULT_ORDER);
  const [version, setVersion] = React.useState(0);
  const [selected, setSelected] = React.useState<Concept | null>(null);
  // Unsaved inspector edits hold back what would lose them until the person saves or discards them.
  const editsGuard = React.useRef<((go: () => void) => void) | null>(null);
  const setEditsGuard = React.useCallback((ask: ((go: () => void) => void) | null) => {
    editsGuard.current = ask;
  }, []);
  const afterEdits = React.useCallback((go: () => void) => {
    if (editsGuard.current) editsGuard.current(go);
    else go();
  }, []);
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const select = React.useCallback((comp: Concept | null, options?: { force?: boolean }) => {
    if (options?.force) setSelected(comp);
    else if (comp !== selectedRef.current) afterEdits(() => setSelected(comp));
  }, [afterEdits]);
  const [checks, setChecks] = React.useState<Record<string, true>>(draft?.checks ?? {});

  const variableRef = React.useRef<Variable | null>(null);
  const orderRef = React.useRef(order);
  const decomposingRef = React.useRef(false);
  // Stops the running decomposition, if one runs.
  const stopRef = React.useRef<AbortController | null>(null);
  // Counts decompositions begun: one begun while a published variable is read changes the work it would replace.
  const decompositionsRef = React.useRef(0);
  const turtleRef = React.useRef(turtle);
  turtleRef.current = turtle;
  const definitionRef = React.useRef(definition);
  definitionRef.current = definition;
  const checksRef = React.useRef(checks);
  checksRef.current = checks;
  // A drawn diagram counts too: clearing the editor to paste new text keeps the workspace open.
  const hasContent = Boolean(definition.trim() || turtle.trim() || rawOutput.trim() || layout);
  // The work shown now, as last rendered, for the openings and the kept drafts, which run outside rendering.
  const shown = { draft: { definition, rawOutput, validationErrors, schemaValid, turtle, checks, run, record, update, runSets }, hasContent };
  const shownRef = React.useRef(shown);
  shownRef.current = shown;
  /** The components of the drawn variable now, for the record. */
  const currentStates = React.useCallback((): ComponentState[] | null => (variableRef.current ? snapshotComponents(variableRef.current) : null), []);
  // Whether a shared ?ttl= link's record was started or is no longer due (see below).
  const urlRecordHandled = React.useRef(urlTurtle === null);
  // Counts drawings: only the latest one may change what the workspace shows.
  const renderSeq = React.useRef(0);
  // Counts how often the browser was cleared: what began before shows nothing any more.
  const clearings = React.useRef(0);
  // Maps a component of the current model to its review key (set below, once components exist).
  const keyOfRef = React.useRef<(comp: Concept) => string>(stableKey);

  /* ----------------------------- configuration ---------------------------- */

  React.useEffect(() => {
    void fetchModelOptions().then((options) => {
      setModelOptions(options);
      const provider = options.providers[options.defaultProvider];
      setRunSettings((current) => ({
        ...current,
        provider: options.defaultProvider,
        model: provider?.default_model_name ?? current.model,
      }));
    });
    fetchPreparationOptions()
      .then((options) => setPreparationOptions(options))
      .catch((error: Error) => {
        console.error(error);
        setPreparationError(error.message || 'Could not load nanopublication preparation settings.');
      });
  }, []);

  /* -------------------------------- rendering ------------------------------ */

  const relayout = React.useCallback(async (variable: Variable, nextOrder = orderRef.current) => {
    const seq = renderSeq.current;
    const next = await layoutVariable(variable, nextOrder);
    // A newer drawing started meanwhile; it lays out with the current order itself.
    if (seq !== renderSeq.current) return;
    setLayout(next);
    setVersion((value) => value + 1);
  }, []);

  const visualize = React.useCallback(async (source: string, { log = true }: { log?: boolean } = {}) => {
    const seq = ++renderSeq.current;
    const latest = () => seq === renderSeq.current;
    setRendering(true);
    try {
      let variables: Variable[];
      try {
        variables = await extract(source);
      } catch (error) {
        console.error(error);
        if (latest()) setRenderError({ phase: 'Parsing', message: error instanceof Error ? error.message : String(error), source });
        return false;
      }
      if (!latest()) return false;
      const variable = variables[0];
      if (!variable) {
        setRenderError({ phase: 'Parsing', message: 'The Turtle contains no iop:Variable.', source });
        return false;
      }
      try {
        const next = await layoutVariable(variable, orderRef.current);
        if (!latest()) return false;
        variableRef.current = variable;
        setLayout(next);
        setRenderedTurtle(source);
        setRenderError(null);
        setSelected((current) => {
          if (!current) return null;
          const key = keyOfRef.current(current);
          return listComponents(variable).find((item) => item.key === key)?.comp ?? null;
        });
        setVersion((value) => value + 1);
        if (log) logEvent('visualize');
        return true;
      } catch (error) {
        console.error(error);
        if (!latest()) return false;
        const message = error instanceof Error ? error.message : String(error);
        logEvent('visualize_failed', {}, { error: message });
        setRenderError({ phase: 'Rendering', message, source });
        return false;
      }
    } finally {
      if (latest()) setRendering(false);
    }
  }, [logEvent, setRenderedTurtle]);

  const clearDiagram = React.useCallback(() => {
    renderSeq.current += 1;
    variableRef.current = null;
    setRenderedTurtle('');
    setLayout(null);
    setRenderError(null);
    setRendering(false);
    setSelected(null);
    setVersion((value) => value + 1);
  }, [setRenderedTurtle]);

  // Show the Turtle that came from the URL or the restored draft.
  const initialTurtle = React.useRef(turtle);
  React.useEffect(() => {
    if (initialTurtle.current.trim()) void visualize(initialTurtle.current, { log: false });
  }, [visualize]);

  const restoreDraft = React.useCallback((next: Draft) => {
    generationRef.current += 1;
    setDefinition(next.definition ?? '');
    setRawOutput(next.rawOutput ?? '');
    setValidationErrors(next.validationErrors ?? null);
    setSchemaValid(next.schemaValid ?? null);
    setRun(next.run ?? null);
    setRunSets(readChosenSets(next.runSets));
    setChecks(next.checks ?? {});
    setDecomposeError(null);
    setTurtle(next.turtle ?? '');
    urlRecordHandled.current = true;
    recordRestored(restoredRecord(next.record, next.turtle ?? ''));
    setUpdate(readUpdateTarget(next.update));
    clearDiagram();
    if (next.turtle?.trim()) void visualize(next.turtle, { log: false });
  }, [clearDiagram, recordRestored, visualize]);

  /** Offer a draft back that other work replaced; not once the browser was cleared. */
  const offerDraft = React.useCallback((message: string, restore: () => void, id?: string, description?: string) => {
    const seen = clearings.current;
    const notice = toast(message, {
      id,
      description,
      // The only way back to the earlier draft, so it stays until the person closes it.
      duration: Infinity,
      action: {
        label: 'Restore draft',
        onClick: (event) => {
          // It also stays while something else comes first.
          event.preventDefault();
          // A running decomposition's result would take the draft's place.
          if (decomposingRef.current) {
            toast('Restoring waits until the decomposition ends', { description: 'Its result would take the draft’s place. Restore the draft once it has ended.' });
            return;
          }
          afterEdits(() => {
            toast.dismiss(notice);
            if (seen === clearings.current) restore();
          });
        },
      },
    });
  }, [afterEdits]);

  // A shared link: drop ?ttl= from the address, so a reload keeps later edits (they are in the
  // draft), and offer the draft it replaced.
  const urlHandled = React.useRef(false);
  React.useEffect(() => {
    if (urlTurtle === null || urlHandled.current) return;
    urlHandled.current = true;
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('ttl');
      window.history.replaceState(window.history.state, '', url.href);
    } catch {
      // Keeping the parameter only means that a reload opens the link again.
    }
    const earlier = tabCopy ?? savedDraft;
    const replaced = earlier && (
      earlier.definition?.trim() || earlier.rawOutput?.trim() || (earlier.turtle?.trim() && !sameTurtle(earlier.turtle, urlTurtle))
    );
    if (!earlier || !replaced) return;
    const message = 'The shared Turtle replaced the draft you had in this browser.';
    if (!keepReplaced(earlier, message)) offerDraft(message, () => restoreDraft(earlier));
  }, [offerDraft, restoreDraft, savedDraft, tabCopy, urlTurtle]);

  // Back from ROHub: the copy has served, also when the browser shows this page again as it was.
  // Another tab may have saved a draft meanwhile; it is offered back.
  const copyHandled = React.useRef(false);
  React.useEffect(() => {
    dropTabCopy();
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) dropTabCopy();
    };
    window.addEventListener('pageshow', onShow);
    if (!copyHandled.current && urlTurtle === null && tabCopy && savedDraft && holdsWork(savedDraft) && otherWork(tabCopy, savedDraft)) {
      copyHandled.current = true;
      const message = 'The work of this tab replaced a draft that another tab saved meanwhile.';
      if (!keepReplaced(savedDraft, message)) offerDraft(message, () => restoreDraft(savedDraft));
    }
    return () => window.removeEventListener('pageshow', onShow);
  }, [offerDraft, restoreDraft, savedDraft, tabCopy, urlTurtle]);

  // A shared ?ttl= link opens Turtle. For an account signed in when the page loads, its record
  // starts as soon as both the drawing and the sign-in check are done, if nothing changed meanwhile.
  React.useEffect(() => {
    if (urlRecordHandled.current || urlTurtle === null || !auth.ready || !renderedTurtle) return;
    urlRecordHandled.current = true;
    if (auth.recorded && sameTurtle(renderedTurtle, urlTurtle)) recordOpened(urlTurtle, currentStates());
  }, [auth.ready, auth.recorded, currentStates, recordOpened, renderedTurtle, urlTurtle]);

  const setOrder = React.useCallback((next: string) => {
    orderRef.current = next;
    setOrderState(next);
    if (variableRef.current) {
      void relayout(variableRef.current, next);
      // The previous page redrew, and logged, the diagram when the order changed.
      logEvent('visualize');
    }
  }, [logEvent, relayout]);

  /* ------------------------------ the kept drafts ----------------------------- */

  // One list per browser: every tab shows the stored list and follows what other tabs change in it.
  const [keptDrafts, setKeptDrafts] = React.useState<KeptDraft[]>(readKeptDrafts);
  // The list as this tab holds it, also when the browser refuses to store it.
  const keptRef = React.useRef(keptDrafts);
  const changeKept = React.useCallback((change: (drafts: KeptDraft[]) => KeptDraft[]) => {
    const next = change(keptRef.current);
    keptRef.current = next;
    // Stored also when empty: only a clear removes the list, which tells the other tabs that the browser was cleared.
    const stored = writeJson(WORKSPACE_KEPT_DRAFTS_KEY, next);
    setKeptDrafts(next);
    return stored;
  }, []);
  // The clears of this browser that other tabs made.
  const clearedElsewhere = React.useRef(0);
  React.useEffect(() => {
    const follow = (event: StorageEvent) => {
      // No key: the whole storage was emptied.
      if (event.key !== null && event.key !== WORKSPACE_KEPT_DRAFTS_KEY) return;
      if (event.newValue === null) clearedElsewhere.current += 1;
      const next = readKeptDrafts();
      keptRef.current = next;
      setKeptDrafts(next);
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);

  // Unsaved inspector edits count: what began before them must not take their place.
  const contentMark = React.useCallback(
    () => markOf(generationRef.current, decompositionsRef.current, definitionRef.current, turtleRef.current) + (editsGuard.current ? '\u0000unsaved' : ''),
    [],
  );
  // The person's own work: anything but a variable opened from Similar variables and left as it opened, without a
  // "Looks right" or a best mark either.
  const ownWorkShown = React.useCallback(() => {
    const { draft, hasContent: holdsWork } = shownRef.current;
    return holdsWork && (contentMark() !== openedMark.current || Object.keys(draft.checks).length > 0);
  }, [contentMark]);
  const shownWork = React.useCallback((): KeptDraft | null => {
    if (!ownWorkShown()) return null;
    const { draft } = shownRef.current;
    const savedAt = new Date().toISOString();
    return {
      id: `${savedAt}-${newId()}`,
      name: draft.definition.trim() || variableTitle(variableRef.current),
      draft: { ...draft, savedAt },
    };
  }, [ownWorkShown]);
  // Kept in the step that replaces it, so that no reload, clear or other opening comes in between.
  const keepShownWork = React.useCallback(() => {
    const work = shownWork();
    if (work) changeKept((drafts) => [work, ...drafts]);
  }, [changeKept, shownWork]);
  const restoreKept = (id: string) => {
    const target = keptRef.current.find((kept) => kept.id === id);
    if (!target) return;
    // The work shown takes its place when it is the person's.
    const current = shownWork();
    restoreDraft(target.draft);
    openedMark.current = null;
    changeKept((drafts) => [...(current ? [current] : []), ...drafts.filter((kept) => kept.id !== id)]);
    if (current) toast(`Opened “${target.name}”`, { description: 'The work it replaced is kept under Publications.' });
  };
  /**
   * A draft that this tab's work takes the place of: kept apart and offered back. False when the browser refuses to
   * store it, which leaves the offer to the caller.
   */
  const keepReplaced = (theirs: Draft, message: string): boolean => {
    const name = theirs.definition?.trim() || theirs.update?.label || labelInTurtle(theirs.turtle ?? '') || 'Untitled draft';
    // A later draft of the same record from the same tab takes the earlier one's place, so switching tabs adds no rows.
    const previous = keptRef.current.find((kept) => theirs.tab && theirs.record && kept.from === theirs.tab && kept.draft.record?.id === theirs.record.id);
    const entry: KeptDraft = { id: previous?.id ?? `${theirs.savedAt}-${newId()}`, name, draft: theirs, from: theirs.tab };
    if (!changeKept((drafts) => [entry, ...drafts.filter((kept) => kept.id !== entry.id)])) return false;
    offerDraft(message, () => restoreKept(entry.id), entry.id, 'Publications lists it when you are signed in.');
    return true;
  };
  const discardKept = (id: string) => {
    const target = keptRef.current.find((kept) => kept.id === id);
    if (!target) return;
    changeKept((drafts) => drafts.filter((kept) => kept.id !== id));
    const seen = clearings.current;
    const seenElsewhere = clearedElsewhere.current;
    toast('Kept draft discarded', {
      description: target.name,
      // A toast with an action stays until it is closed.
      duration: Infinity,
      action: {
        label: 'Undo',
        onClick: () => {
          // Not once the browser was cleared, in this tab or another.
          if (seen === clearings.current && seenElsewhere === clearedElsewhere.current) {
            changeKept((drafts) => [target, ...drafts.filter((kept) => kept.id !== id)]);
          }
        },
      },
    });
  };

  /**
   * Open a file, pasted Turtle or the example: like a new document, it replaces the workspace.
   * For a signed-in account it starts a record, with the opened Turtle as version 0.
   */
  const openTurtle = React.useCallback(async (text: string, { keep = false }: OpenOptions = {}) => {
    if (keep) keepShownWork();
    generationRef.current += 1;
    const generation = generationRef.current;
    openedMark.current = keep ? markOf(generation, decompositionsRef.current, '', text) : null;
    setDefinition('');
    setRawOutput('');
    setValidationErrors(null);
    setSchemaValid(null);
    setRun(null);
    setChecks({});
    setDecomposeError(null);
    setTurtle(text);
    setRunSets([]);
    setUpdate(null);
    clearDiagram();
    const drawn = await visualize(text);
    // Other work took the workspace meanwhile: what this opening would record or say no longer applies.
    if (generation !== generationRef.current) return null;
    // Turtle that cannot be drawn is no variable description yet; its record starts once it is.
    recordOpened(drawn ? text : null, drawn ? currentStates() : null);
    return drawn;
  }, [clearDiagram, currentStates, keepShownWork, recordOpened, visualize]);

  const continuePublished = React.useCallback(async (latest: LatestPublication, { keep = false }: OpenOptions = {}) => {
    const accountId = auth.user?.id;
    if (typeof accountId !== 'number') return false;
    if (keep) keepShownWork();
    generationRef.current += 1;
    const generation = generationRef.current;
    openedMark.current = keep ? markOf(generation, decompositionsRef.current, '', latest.turtle) : null;
    setDefinition('');
    setRawOutput('');
    setValidationErrors(null);
    setSchemaValid(null);
    setRun(null);
    setChecks({});
    setDecomposeError(null);
    setTurtle(latest.turtle);
    setRunSets([]);
    clearDiagram();
    // The record carries on from its latest version as this service stored it, with its best mark.
    recordRestored({
      id: latest.record_id,
      ownerId: accountId,
      version: latest.version,
      turtle: latest.stored_turtle,
      markedVersion: latest.marked_version,
      markHolds: latest.mark_holds,
    });
    setUpdate({ recordId: latest.record_id, head: latest.head, variableUri: latest.variable_uri, label: latest.label });
    const drawn = await visualize(latest.turtle);
    // Other work took the workspace meanwhile: what this opening would record or say no longer applies.
    if (generation !== generationRef.current) return null;
    // What is drawn becomes the record's next version: the network's version, which differs from the stored one in
    // its IRI at most, or Turtle the person opened, which the recorder sends as an edit when it changes more.
    if (drawn && !sameTurtle(latest.stored_turtle, latest.turtle)) {
      void recordApplied({ type: 'metadata', beforeTurtle: latest.stored_turtle, before: null, afterTurtle: latest.turtle, after: currentStates() });
    }
    return drawn;
  }, [auth.user?.id, clearDiagram, currentStates, keepShownWork, recordApplied, recordRestored, visualize]);

  const publicationDone = React.useCallback(async (result: PublishResult, recordId: string) => {
    // A decomposition begun just before may have put its result in the work's place, which keeps its own names.
    if (shownRef.current.draft.record?.id !== recordId) return;
    setUpdate((current) => ({
      recordId,
      head: result.nanopub_url,
      variableUri: result.variable_uri || current?.variableUri || null,
      label: current?.label ?? (variableRef.current ? labelOf(variableRef.current) || null : null),
    }));
    const variableUri = result.variable_uri;
    if (!variableUri) return;
    // The draft names become the published ones, so that an export names the variable that was published.
    const draft = turtleRef.current;
    const published = await applyPublishedNames(draft, variableUri);
    const variable = variableRef.current;
    // An edit that is not saved yet stays as it is: the next publication names the work.
    if (!variable || published === draft || turtleRef.current !== draft || editsGuard.current) return;
    // Renamed in place, so that what is selected and checked stays.
    const draftUri = variable.getIri();
    const before = listComponents(variable);
    // The list leaves out the parts of a property or a statistical modifier.
    const parts = before.flatMap(({ comp }) => (comp instanceof Entity ? Object.values(comp.getComponents()).flat() : []));
    for (const comp of [...before.map((item) => item.comp), ...parts]) {
      if (!comp.isBlank()) comp.setIri(publishedName(comp.getIri(), draftUri, variableUri));
    }
    const keys = new Map(listComponents(variable).map(({ key }, index) => [before[index].key, key]));
    setTurtle(published);
    turtleRef.current = published;
    setRenderedTurtle(published);
    void recordApplied({ type: 'metadata', beforeTurtle: draft, before: null, afterTurtle: published, after: currentStates() });
    await relayout(variable);
    setChecks((current) => Object.fromEntries(Object.keys(current).map((key) => [keys.get(key) ?? key, true])));
  }, [currentStates, recordApplied, relayout, setRenderedTurtle]);

  /* --------------------------------- edits -------------------------------- */

  const mutate = React.useCallback(async (change: () => EditedTexts | void) => {
    const variable = variableRef.current;
    if (!variable) return false;
    const before = turtleRef.current;
    const beforeTurtle = renderedRef.current;
    const beforeStates = snapshotComponents(variable);
    let edited: EditedTexts | void;
    try {
      edited = change();
    } catch (error) {
      toastError('Could not make the change, so nothing was changed. Check the values you entered and try again.', {
        id: 'change-failed',
        description: error instanceof Error ? error.message : String(error),
      });
      // The change may have stopped halfway: rebuild the model from the Turtle, the source of truth.
      await visualize(before, { log: false });
      return false;
    }
    const seen = clearings.current;
    const merged = await mergeCurrentTurtle(before, variable, edited || undefined);
    if (seen !== clearings.current) return false;
    if (!parsesAsTurtle(merged)) {
      toastError('Your change was not saved, because the Turtle it produced did not parse. Try again, or make the change in the Turtle tab.', { id: 'change-not-saved' });
      await visualize(before, { log: false });
      return false;
    }
    setTurtle(merged);
    setRenderedTurtle(merged);
    // One applied change, one recorded step with its component changes.
    void recordApplied({ type: 'edit', beforeTurtle, before: beforeStates, afterTurtle: merged, after: snapshotComponents(variable) });
    await relayout(variable);
    return true;
  }, [recordApplied, relayout, setRenderedTurtle, visualize]);

  const applyTurtle = React.useCallback(async () => {
    const source = turtleRef.current;
    const beforeTurtle = renderedRef.current;
    const beforeStates = currentStates();
    const drawn = await visualize(source);
    if (drawn && !sameTurtle(beforeTurtle, source)) {
      void recordApplied({ type: 'edit', beforeTurtle, before: beforeStates, afterTurtle: source, after: currentStates() });
    }
    return drawn;
  }, [currentStates, recordApplied, visualize]);

  const applyNanopubMetadata = React.useCallback(async () => {
    if (!preparationOptions) {
      toastError('Could not load the nanopublication settings from the server. Reload the page to try again; your draft is kept on this device.', {
        id: 'nanopub-settings',
        description: preparationError || undefined,
      });
      return false;
    }
    const input = turtleRef.current;
    const beforeTurtle = renderedRef.current;
    const beforeStates = currentStates();
    const settings = {
      conformsToUri: preparationOptions.conforms_to_uri,
      createdWithLabel: preparationOptions.created_with_label,
      // A new version keeps its variable's IRI.
      keepVariableUri: activeUpdate?.variableUri ?? null,
    };
    const seen = clearings.current;
    try {
      const output = await applyPreNanopubSettingsToTurtle(input, settings);
      if (seen !== clearings.current) return false;
      setTurtle(output);
      logEvent('apply_pre_nanopub_settings', { settings });
      // Redraw for a new IRI; the previous page logged only the apply event here.
      const drawn = await visualize(output, { log: false });
      if (drawn && !sameTurtle(beforeTurtle, output)) {
        // Only metadata, unless it was added to Turtle edits that had not been drawn yet.
        void recordApplied({
          type: sameTurtle(input, beforeTurtle) ? 'metadata' : 'edit',
          beforeTurtle,
          before: beforeStates,
          afterTurtle: output,
          after: currentStates(),
        });
      }
      return true;
    } catch (error) {
      // A parser may quote a long run of the Turtle, and the log takes small events only.
      const message = clip(error instanceof Error ? error.message : String(error), 1000);
      logEvent('apply_pre_nanopub_settings_failed', { settings }, { error: message });
      toastError('Could not add the nanopublication metadata. Check that the Turtle parses in the Turtle tab, then try again.', {
        id: 'nanopub-metadata',
        description: message || undefined,
      });
      return false;
    }
  }, [activeUpdate?.variableUri, currentStates, logEvent, preparationError, preparationOptions, recordApplied, visualize]);

  const preparePublication = React.useCallback(async (next: string) => {
    const beforeTurtle = renderedRef.current;
    if (!sameTurtle(beforeTurtle, next)) {
      // Publishing writes the creator into the Turtle: the diagram does not change, the record gets a metadata step.
      setTurtle(next);
      setRenderedTurtle(next);
      const states = currentStates();
      void recordApplied({ type: 'metadata', beforeTurtle, before: states, afterTurtle: next, after: states });
    }
    const current = await flushRecord();
    return current?.id ?? null;
  }, [currentStates, recordApplied, flushRecord, setRenderedTurtle]);

  /* -------------------------------- catalogue ------------------------------- */

  const [catalogue, setCatalogue] = React.useState<CatalogueCheck>({ status: 'idle' });
  // Only the latest check may show its answer; clearing the browser ends what an earlier one may still show.
  const catalogueChecks = React.useRef(0);
  // A side request: a 401 here changes nothing about the session, the decomposition beside it asks for a sign-in.
  const lookUp = React.useCallback(async (text: string) => {
    const check = ++catalogueChecks.current;
    const current = () => check === catalogueChecks.current;
    setCatalogue({ status: 'checking', definition: text });
    try {
      const result = await lookupCatalogue(text);
      if (current()) setCatalogue({ status: 'done', definition: text, result });
    } catch (error) {
      if (!current()) return;
      const message = error instanceof AuthRequiredError
        ? 'Sign in to check the catalogue.'
        : error instanceof Error && error.message ? error.message : 'Could not check the catalogue.';
      setCatalogue({ status: 'failed', definition: text, message });
    }
  }, []);
  const checkCatalogue = React.useCallback(() => {
    const text = definition.trim();
    if (text) void lookUp(text);
  }, [definition, lookUp]);

  /* ------------------------------ decomposition ---------------------------- */

  const [confirmingNewVariable, setConfirmingNewVariable] = React.useState(false);
  const keepNewVersion = React.useCallback(() => setConfirmingNewVariable(false), []);
  React.useEffect(() => setConfirmingNewVariable(false), [update]);
  const decompose = React.useCallback(async ({ confirmed = false }: { confirmed?: boolean } = {}) => {
    if (decomposingRef.current) return;
    if (!(await requireUser('decompose a variable'))) return;
    // What was typed in the inspector meanwhile is asked about too: a run takes the inspector away.
    await new Promise<void>((go) => afterEdits(go));
    if (decomposingRef.current) return;
    const text = definition.trim();
    if (!text) {
      setDecomposeError('Enter a variable definition first.');
      return;
    }
    // A decomposition starts a new record, so its result is a new variable, never the next version of the one shown.
    // Also asked while the page showed signed out: a sign-in made in another tab is only learnt just above.
    const versionShown = update && record?.id === update.recordId && (!auth.user || auth.user.id === record.ownerId);
    if (versionShown && !confirmed) {
      setConfirmingNewVariable(true);
      return;
    }

    const provider = modelOptions?.providers[runSettings.provider] ? runSettings.provider : modelOptions?.defaultProvider ?? runSettings.provider;
    const model = runSettings.model || modelOptions?.providers[provider]?.default_model_name || '';
    const settings: RunSettings = { provider, model };
    const joined = runSetsRef.current.map((set) => set.uri);

    decomposingRef.current = true;
    decompositionsRef.current += 1;
    setDecomposing(true);
    setStoppable(true);
    setDecomposeError(null);
    setDecomposeStartedAt(Date.now());
    // Side by side with the decomposition, which never waits for it.
    void lookUp(text);
    // Clearing the browser ends what this run may still show.
    const started = clearings.current;
    const cleared = () => started !== clearings.current;
    const stop = new AbortController();
    stopRef.current = stop;
    try {
      const result = await runProtected(() => streamDecomposition(
        // Always without reasoning, the default setup; the page offers no switch for it. The
        // device and screen go with the run's record.
        { definition: text, model_provider: provider, model_name: model, disable_thinking: true, client: clientInfo() },
        {
          onStart: () => {
            if (cleared()) return;
            setRawOutput('');
            setValidationErrors(null);
            setSchemaValid(null);
          },
          onDelta: (delta) => {
            if (delta && !cleared()) setRawOutput((current) => current + delta);
          },
        },
        stop.signal,
      ), 'decompose a variable');
      // The result has come: from here on Stop could not keep it out of the page, so it goes.
      stopRef.current = null;
      setStoppable(false);
      if (cleared()) return;

      setRawOutput((current) => result.raw_llm_output || current);
      setValidationErrors(result.validation_errors ?? []);
      setSchemaValid(Boolean(result.schema_valid));
      // The model that answered, which is the fallback's when PSNC could not; else the one asked for.
      setRun({
        provider: result.model_provider || settings.provider,
        model: result.model_name || settings.model,
        finishedAt: new Date().toISOString(),
      });
      setChecks({});
      setSelected(null);
      const ttl = result.ttl || '';
      generationRef.current += 1;
      setTurtle(ttl);
      // For the change below, which may come before the next rendering.
      turtleRef.current = ttl;
      setUpdate(null);
      // The backend started the run's record, with this draft as version 0. The previous diagram
      // goes, so that nothing of the earlier work is shown, checked or recorded under this record.
      recordAdopted(result.record_id ?? null, ttl);
      clearDiagram();
      if (!ttl.trim() || !(await visualize(ttl)) || !joined.length) return;
      // The model knows nothing of variable sets: the result joins them as the person's first change to its draft.
      const drawn = variableRef.current;
      if (drawn) await mutate(() => applyEdit(drawn, { ...fieldsOf(drawn), sets: joined }));
    } catch (error) {
      // Stopped: nothing failed, and the previous result is shown again, as after a failure.
      if (stop.signal.aborted) {
        if (!cleared()) toast('Decomposition stopped', { description: 'Your definition stays. Decompose it again when you’re ready.' });
        return;
      }
      console.error(error);
      if (!(error instanceof AuthRequiredError) && !cleared()) {
        const message = error instanceof Error ? error.message : 'Unknown backend error.';
        setDecomposeError(message || 'Unknown backend error.');
      }
    } finally {
      stopRef.current = null;
      decomposingRef.current = false;
      setDecomposing(false);
      setStoppable(false);
      setDecomposeStartedAt(null);
    }
  }, [afterEdits, auth.user, clearDiagram, definition, lookUp, modelOptions, mutate, record, recordAdopted, requireUser, runProtected, runSettings, update, visualize]);

  const stopDecomposition = React.useCallback(() => stopRef.current?.abort(), []);

  /* --------------------------------- review -------------------------------- */

  // `version` changes whenever the model or its layout changes, so it is the dependency here.
  const components = React.useMemo(
    () => (variableRef.current ? listComponents(variableRef.current) : []),
    [version],
  );
  const keyByComp = React.useMemo(() => new Map(components.map((item) => [item.comp, item.key])), [components]);
  const keyOf = React.useCallback((comp: Concept) => keyByComp.get(comp) ?? stableKey(comp), [keyByComp]);
  keyOfRef.current = keyOf;

  const isChecked = React.useCallback((comp: Concept) => Boolean(checks[keyOf(comp)]), [checks, keyOf]);
  const toggleChecked = React.useCallback((comp: Concept) => {
    const key = keyOf(comp);
    const checked = !checksRef.current[key];
    setChecks((current) => {
      const next = { ...current };
      if (next[key]) delete next[key];
      else next[key] = true;
      return next;
    });
    // "Looks right" and its Undo are steps of the record, on the version the diagram shows.
    recordChecked({
      checked,
      role: recordRole(comp),
      component: componentName({
        iri: comp.isBlank() ? null : comp.getIri() ?? null,
        label: comp.getLabel() ?? '',
        group: components.find((item) => item.comp === comp)?.relation ?? comp.getRole(),
      }),
      turtle: renderedRef.current,
      states: currentStates(),
    });
  }, [components, currentStates, keyOf, recordChecked]);
  const checkedCount = components.filter((item) => checks[item.key]).length;

  const markBest = React.useCallback(async (note: string) => {
    const generation = generationRef.current;
    const result = await recordBest({
      note,
      unchecked: components.length - components.filter((item) => checksRef.current[item.key]).length,
      turtle: renderedRef.current,
      states: currentStates(),
    });
    // Marked as best, a variable opened from Similar variables is the person's work, which the next opening keeps.
    if (result.ok && generation === generationRef.current) openedMark.current = null;
    return result;
  }, [components, currentStates, recordBest]);

  /* --------------------------------- drafts -------------------------------- */

  const clearRef = React.useRef(() => {});
  // The stored draft as this tab last read, wrote or removed it: every tab of the browser saves to the same place.
  const syncedRef = React.useRef(savedDraft);
  const tabId = React.useMemo(newId, []);
  React.useEffect(() => {
    const seen = clearings.current;
    const currentDraft = (): Draft => ({
      definition, rawOutput, validationErrors, schemaValid, turtle, checks, run, savedAt: new Date().toISOString(), record, update, runSets, tab: tabId,
    });
    const sayNotSaved = () => {
      toastError('Your draft could not be saved in this browser', { id: 'draft-not-saved', description: 'Export the Turtle to keep your work.' });
    };
    const save = () => {
      // What this render still holds was cleared meanwhile.
      if (seen !== clearings.current) return;
      const mine = currentDraft();
      // Nothing new here: a tab left open must not put its old work over what was saved since.
      if (contentOf(mine) === contentOf(syncedRef.current)) return;
      const stored = readJson<Draft | null>(WORKSPACE_DRAFT_KEY, null);
      if (stored && contentOf(stored) !== contentOf(syncedRef.current)) {
        // Another tab saved meanwhile. Its draft stays unless this tab has new work, which then keeps it apart.
        if (!hasContent || !otherWork(mine, syncedRef.current ?? NO_WORK)) return;
        // Saved over only once it is kept.
        const message = 'This tab was saved over a draft from another tab. That one is kept on this device.';
        if (holdsWork(stored) && otherWork(stored, mine) && !keepReplaced(stored, message)) return sayNotSaved();
      }
      if (!hasContent) writeString(WORKSPACE_DRAFT_KEY, null);
      else if (!writeJson(WORKSPACE_DRAFT_KEY, mine)) return sayNotSaved();
      syncedRef.current = mine;
    };
    const handle = window.setTimeout(save, 600);
    // Leaving the page within the delay still keeps the latest edit.
    window.addEventListener('pagehide', save);
    // Leaving for ROHub keeps the work in this tab.
    const withdraw = registerWork({
      save: () => {
        if (hasContent && seen === clearings.current) return saveTabCopy(currentDraft());
        dropTabCopy();
        return true;
      },
      clear: () => clearRef.current(),
    });
    return () => {
      window.clearTimeout(handle);
      window.removeEventListener('pagehide', save);
      withdraw();
    };
  }, [checks, definition, hasContent, rawOutput, record, run, runSets, schemaValid, turtle, update, validationErrors]);

  const reset = React.useCallback(() => {
    generationRef.current += 1;
    syncedRef.current = null;
    setDefinition('');
    setRawOutput('');
    setValidationErrors(null);
    setSchemaValid(null);
    setDecomposeError(null);
    setRun(null);
    setTurtle('');
    setChecks({});
    setRunSets([]);
    setUpdate(null);
    catalogueChecks.current += 1;
    setCatalogue({ status: 'idle' });
    recordOpened(null, null);
    clearDiagram();
    writeString(WORKSPACE_DRAFT_KEY, null);
  }, [clearDiagram, recordOpened]);

  // "Sign out and clear this browser": nothing of the work stays on the page or is saved again.
  clearRef.current = () => {
    clearings.current += 1;
    reset();
    changeKept(() => []);
    // Removed, not emptied: the other tabs take that for a clear.
    writeString(WORKSPACE_KEPT_DRAFTS_KEY, null);
  };

  const value: WorkspaceValue = {
    definition,
    setDefinition,
    rawOutput,
    validationErrors,
    schemaValid,
    decomposeError,
    decomposing,
    stoppable,
    decomposeStartedAt,
    run,
    runSettings,
    setRunSettings,
    modelOptions,
    preparationOptions,
    preparationError,
    turtle,
    setTurtle,
    renderedTurtle,
    turtleDirty: !sameTurtle(turtle, renderedTurtle),
    variable: variableRef.current,
    layout,
    components,
    turtleError: renderError && sameTurtle(renderError.source, turtle) ? renderError : null,
    rendering,
    order,
    setOrder,
    selected,
    select,
    setEditsGuard,
    afterEdits,
    isChecked,
    toggleChecked,
    checkedCount,
    hasContent,
    openedFromUrl: urlTurtle !== null,
    decompose,
    runSets,
    setRunSets,
    confirmingNewVariable,
    keepNewVersion,
    stopDecomposition,
    catalogue,
    checkCatalogue,
    applyTurtle,
    openTurtle,
    mutate,
    applyNanopubMetadata,
    // Another account's record (a draft left in this browser) is not this person's.
    record: ownRecord,
    markStatus: markStatusOf(ownRecord, renderedTurtle, recorder.pendingMetadata),
    markBest,
    preparePublication,
    publicationRefused: recordRefused,
    update: activeUpdate,
    contentMark,
    continuePublished,
    publicationDone,
    keptDrafts: keptDrafts.map(({ id, name, draft }) => ({ id, name, savedAt: draft.savedAt })),
    showsOwnWork: ownWorkShown(),
    restoreKept,
    discardKept,
  };

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

/** The variable's label for headings, falling back to a neutral name. */
export function variableTitle(variable: Variable | null): string {
  return (variable && labelOf(variable)) || 'Untitled variable';
}
