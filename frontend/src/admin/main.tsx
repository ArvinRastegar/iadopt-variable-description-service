import * as React from 'react';
import { createRoot } from 'react-dom/client';
import {
  AlertTriangleIcon, ArrowLeftIcon, CircleCheckIcon, CircleDashedIcon, DownloadIcon, LogOutIcon, PlusIcon, RefreshCwIcon, SendIcon,
} from 'lucide-react';

import '@/styles/globals.css';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Callout, Pill, Toaster } from '@/components/ui/feedback';
import { Input, Label } from '@/components/ui/fields';
import { downloadBlob } from '@/lib/download';
import { navigation } from '@/lib/leaving';
import { cn } from '@/lib/utils';
import {
  ADMIN_PAGE_CAPABILITIES, adminApi, allows, ApiError, AuthRequiredError, fetchSession, NetworkError, retractNanopub, signOut,
  type Account, type AdminStats, type AuditEvent, type Capabilities, type ModelCheckResult, type ModelCheckStatus, type MonitorCheck,
  type MonitoringState, type SignInMethod, type User,
} from '@/shared/api';
import { NetworkProblem, networkAdvice, networkTitle } from '@/app/components/NetworkProblem';
import { normalizeOrcid } from '@/lib/applyPreNanopubSettingsToTurtle.js';
import { Brand } from '@/shared/AppHeader';
import { displayName } from '@/shared/auth';
import { ThemeProvider, ThemeToggle, useTheme } from '@/shared/theme';
import { AccountsTable, formatTime, waitingAccounts } from './accounts';
import { NewPasswordFields } from './NewPasswordFields';

/*
 * Admin dashboard over the admin API: statistics, readiness, monitoring with the owner's model check and test alert,
 * accounts, the records export and the audit log. Each part shows when the capabilities of the session allow it.
 */

const CHECK_LABELS: Record<string, string> = {
  schema_exists: 'JSON schema file',
  prompt_dir_exists: 'Prompt templates',
  five_shot_dir_exists: 'Few-shot examples',
  enabled_provider_keys_set: 'Provider API keys',
  wikidata_reranker_ready: 'Entity linking model',
};

function toLogin() {
  window.location.href = `./login.html?redirect=${encodeURIComponent(window.location.pathname)}`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-US').format(value);
}

function formatLatency(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

function AdminPage() {
  const { theme } = useTheme();
  const [me, setMe] = React.useState<User | null>(null);
  const [capabilities, setCapabilities] = React.useState<Capabilities>({});
  const [methods, setMethods] = React.useState<SignInMethod[]>(['password']);
  const [stats, setStats] = React.useState<AdminStats | null>(null);
  const [accounts, setAccounts] = React.useState<Account[] | null>(null);
  const [events, setEvents] = React.useState<AuditEvent[]>([]);
  const [monitoring, setMonitoring] = React.useState<MonitoringState | null>(null);
  const [monitoringError, setMonitoringError] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<{ text: string; error?: boolean } | null>({ text: 'Loading…' });
  const [creating, setCreating] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);

  const loads = React.useRef(0);

  const load = React.useCallback(async () => {
    loads.current += 1;
    const serial = loads.current;
    // A slow answer must not replace what a later load already shows.
    const outdated = () => serial !== loads.current;
    setStatus({ text: 'Loading…' });
    try {
      const session = await fetchSession();
      if (outdated()) return;
      if (!session.user) {
        toLogin();
        return;
      }
      setMe(session.user);
      setCapabilities(session.capabilities);
      setMethods(session.methods);
      const seesActivity = allows(session.capabilities, 'view_activity');
      const seesAccounts = allows(session.capabilities, 'manage_users');
      // The checks fill their card when they come: a slow or failing monitor holds up nothing else.
      if (seesActivity) {
        adminApi.monitoring().then((state) => {
          if (outdated()) return;
          setMonitoring(state);
          setMonitoringError(null);
        }, (error: unknown) => {
          if (outdated()) return;
          if (error instanceof AuthRequiredError) return toLogin();
          setMonitoring(null);
          setMonitoringError(error instanceof Error ? error.message : 'Could not read the checks.');
        });
      } else {
        setMonitoring(null);
        setMonitoringError(null);
      }
      const [nextStats, nextAccounts, nextAudit] = await Promise.all([
        seesActivity ? adminApi.stats() : null,
        seesAccounts ? adminApi.users() : null,
        seesActivity ? adminApi.audit(100) : null,
      ]);
      if (outdated()) return;
      setStats(nextStats);
      setAccounts(nextAccounts ? nextAccounts.users ?? [] : null);
      setEvents(nextAudit?.events ?? []);
      setStatus(null);
    } catch (error) {
      if (outdated()) return;
      if (error instanceof AuthRequiredError) {
        toLogin();
        return;
      }
      setStatus({ text: error instanceof Error ? error.message : 'Could not load the dashboard.', error: true });
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const seesActivity = allows(capabilities, 'view_activity');
  const managesAccounts = allows(capabilities, 'manage_users');
  const managesAdmins = allows(capabilities, 'manage_admins');
  const waiting = managesAccounts && accounts ? waitingAccounts(accounts).length : 0;
  const denied = me !== null && !ADMIN_PAGE_CAPABILITIES.some((name) => allows(capabilities, name));

  async function downloadRecords() {
    setExporting(true);
    setStatus(null);
    try {
      const { blob, fileName } = await adminApi.exportRecords();
      downloadBlob(blob, fileName);
    } catch (error) {
      if (error instanceof AuthRequiredError) return toLogin();
      setStatus({ text: error instanceof Error ? error.message : 'Could not export the records.', error: true });
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border bg-surface px-3 sm:px-5">
        <Brand href="./index.html#/" compact />
        <Pill>Admin</Pill>
        <div className="flex-1" />
        <Button variant="ghost" asChild>
          <a href="./index.html#/" className="no-underline"><ArrowLeftIcon aria-hidden="true" /><HeaderLabel>Back to the app</HeaderLabel></a>
        </Button>
        <ThemeToggle />
        {me && (
          <Button
            variant="outline"
            onClick={async () => {
              try {
                navigation.leave((await signOut()) ?? './login.html');
              } catch (error) {
                setStatus({ text: error instanceof Error ? error.message : 'Could not sign out. Please try again.', error: true });
              }
            }}
          >
            <LogOutIcon aria-hidden="true" /><HeaderLabel>Sign out</HeaderLabel>
          </Button>
        )}
      </header>

      <main id="main" className="mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-5 px-4 pt-7 pb-12 sm:px-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h1 className="m-0 text-[26px] leading-8 font-[650] tracking-[-0.02em]">Overview</h1>
            <p className="m-0 text-muted-foreground">{me ? `Signed in as ${displayName(me)}. ` : ''}Figures cover the audit retention window.</p>
          </div>
          <Button variant="outline" onClick={() => void load()}><RefreshCwIcon aria-hidden="true" />Refresh</Button>
        </div>

        {status && (
          <div role="status" aria-live="polite">
            {status.error ? <Callout tone="danger">{status.text}</Callout> : <p className="m-0 text-sm text-muted-foreground">{status.text}</p>}
          </div>
        )}

        {denied && <Callout tone="warning" title="Admin access required">This account cannot open the admin dashboard.</Callout>}

        {waiting > 0 && (
          <Callout tone="warning" title={waiting === 1 ? '1 account waits for approval' : `${waiting} accounts wait for approval`}>
            <a href="#waiting-for-approval">Go to {waiting === 1 ? 'it' : 'them'}</a>
          </Callout>
        )}

        {seesActivity && stats && (
          <>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(190px,100%),1fr))] gap-3">
              <StatTile label="Readiness">
                <span className="flex items-center gap-2">
                  {stats.readiness.status === 'ready'
                    ? <CircleCheckIcon className="size-[22px] text-primary" aria-hidden="true" />
                    : <AlertTriangleIcon className="size-[22px] text-destructive-soft-foreground" aria-hidden="true" />}
                  {stats.readiness.status === 'ready' ? 'Ready' : 'Not ready'}
                </span>
                <Sub>{Object.values(stats.readiness.checks).filter(Boolean).length} of {Object.keys(stats.readiness.checks).length} checks pass</Sub>
              </StatTile>
              <StatTile label="Active users">{formatNumber(stats.active_users)}<Sub>of {formatNumber(stats.total_users)} accounts</Sub></StatTile>
              <StatTile label="Events">{formatNumber(stats.event_count_30d)}<Sub>{stats.active_usernames_30d.length === 1 ? '1 person active' : `${stats.active_usernames_30d.length} people active`}</Sub></StatTile>
              <StatTile label="Failures">
                <span className="flex items-center gap-2">
                  {formatNumber(stats.failures_30d)}
                  {stats.failures_30d > 0 && <Pill tone="warning"><AlertTriangleIcon aria-hidden="true" />Review</Pill>}
                </span>
                <Sub>{stats.event_count_30d ? `${((stats.failures_30d / stats.event_count_30d) * 100).toFixed(1)}% of events` : 'No events'}</Sub>
              </StatTile>
              <StatTile label="Average latency">{formatLatency(stats.average_latency_ms_30d)}<Sub>recent actions count most</Sub></StatTile>
            </div>

            <div className="flex flex-wrap items-start gap-4">
              <Card title="Events by action" subtitle="Count of audit events" className="flex-[1_1_420px]">
                <Bars data={stats.events_by_action_30d} />
              </Card>
              <Card title="Decompositions by model" subtitle="Provider and model" className="flex-[1_1_360px]">
                <Bars data={stats.model_usage_30d} />
              </Card>
              <Card title="Readiness checks" subtitle="From /api/readyz" className="flex-[1_1_280px]">
                <ul className="m-0 flex list-none flex-col p-0">
                  {Object.entries(stats.readiness.checks).map(([name, ok]) => (
                    <li key={name} className="flex items-center gap-2.5 py-2">
                      {ok
                        ? <CircleCheckIcon className="size-4 shrink-0 text-primary" aria-label="Passing" />
                        : <AlertTriangleIcon className="size-4 shrink-0 text-destructive-soft-foreground" aria-label="Failing" />}
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium">{CHECK_LABELS[name] ?? name}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{name}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          </>
        )}

        {(seesActivity || managesAdmins) && (
          <Monitoring reads={seesActivity} state={monitoring} readError={monitoringError} owner={managesAdmins} />
        )}

        {managesAccounts && accounts && (
          <Card
            title="Users"
            subtitle="Roles, approvals, blocks and sign-in of every account"
            action={<Button size="sm" onClick={() => setCreating(true)}><PlusIcon aria-hidden="true" />Create user</Button>}
          >
            <AccountsTable
              accounts={accounts}
              viewer={{ id: me?.id, role: me?.role, capabilities, passwordSignIn: methods.includes('password') }}
              onChanged={load}
              onSignInNeeded={toLogin}
            />
          </Card>
        )}

        {allows(capabilities, 'export_research') && (
          <Card
            title="Decomposition records"
            subtitle="Every record, for analysis offline"
            action={
              <Button size="sm" variant="outline" disabled={exporting} onClick={() => void downloadRecords()}>
                <DownloadIcon aria-hidden="true" />{exporting ? 'Preparing…' : 'Download records'}
              </Button>
            }
          >
            <p className="m-0 max-w-[80ch] text-[13px] text-muted-foreground">
              A ZIP with summary.csv (one row per record), edits.csv (one row per change) and records.jsonld (every
              record in full, as linked data). It includes each person&apos;s name, username and email, so keep it as
              carefully as the user list. Read the CSV files with pandas or R; in Excel, use Data &gt; From Text/CSV.
            </p>
          </Card>
        )}

        {allows(capabilities, 'retract_any') && (
          <Card title="Retract by link" subtitle="For a nanopublication no account holds; owners retract their own from Publications">
            <RetractByLink />
          </Card>
        )}

        {seesActivity && stats && (
          <Card title="Recent audit events" subtitle="Latest 100">
            <AuditTable events={events} />
          </Card>
        )}
      </main>

      <CreateUserDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={async () => {
          setCreating(false);
          await load();
        }}
      />
      <Toaster theme={theme} />
    </div>
  );
}

/**
 * An admin's retraction by a pasted reference (D-059). Only a nanopublication signed with this service's key can be
 * retracted at all: a retraction counts only when the key that signed the original signs it too, so variables made
 * in Nanodash, with their creator's own key, are retracted there.
 */
function RetractByLink() {
  const [reference, setReference] = React.useState('');
  const [creator, setCreator] = React.useState('');
  const [sure, setSure] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{ retraction: string; retracted: string } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [networkError, setNetworkError] = React.useState<NetworkError | null>(null);

  async function retract() {
    setResult(null);
    setError(null);
    setNetworkError(null);
    // The retraction names its creator for good: only a valid ORCID iD will do.
    let orcid: string;
    try {
      orcid = normalizeOrcid(creator);
    } catch (invalid) {
      setError(invalid instanceof Error ? invalid.message : 'Enter a valid ORCID iD.');
      return;
    }
    setBusy(true);
    try {
      const answer = await retractNanopub(reference.trim(), orcid);
      setResult({ retraction: answer.retraction_url, retracted: answer.retracted_nanopub_url });
      setReference('');
      setSure(false);
    } catch (caught) {
      if (caught instanceof AuthRequiredError) return toLogin();
      if (caught instanceof NetworkError) setNetworkError(caught);
      else setError(caught instanceof Error ? caught.message : 'The retraction failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex max-w-[80ch] flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (sure) void retract();
      }}
    >
      <p className="m-0 text-[13px] text-muted-foreground">
        Paste a w3id.org/np/RA… link, a raw RA identifier or a Nanodash link. Only a nanopublication signed with this service’s key can be retracted here; one made in Nanodash is retracted there, by its creator.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="admin-retract-reference">Nanopublication</Label>
          <Input id="admin-retract-reference" className="font-mono text-[13px]" placeholder="https://w3id.org/np/RA…" value={reference} onChange={(event) => setReference(event.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="admin-retract-orcid">Your ORCID iD, as the retraction’s creator</Label>
          <Input id="admin-retract-orcid" className="font-mono text-[13px]" placeholder="0000-0000-0000-0000" value={creator} onChange={(event) => setCreator(event.target.value)} />
        </div>
      </div>
      <label className="flex items-start gap-2.5 text-sm leading-5">
        <input type="checkbox" className="mt-1" checked={sure} onChange={(event) => setSure(event.target.checked)} />
        A retraction is public and cannot be undone. I want to retract this nanopublication.
      </label>
      {networkError && (
        <NetworkProblem title={networkTitle(networkError.reason)} message={networkError.message}>
          {networkAdvice(networkError, 'retraction')}
        </NetworkProblem>
      )}
      {error && <Callout tone="danger" title="Retraction failed">{error}</Callout>}
      {result && (
        <Callout tone="success" title="Retracted">
          Retracted <a href={result.retracted} target="_blank" rel="noopener noreferrer" className="font-mono break-all">{result.retracted}</a>
          {' '}(a link to a replaced version retracts the variable’s current version). The retraction is published:{' '}
          <a href={result.retraction} target="_blank" rel="noopener noreferrer" className="font-mono break-all">{result.retraction}</a>
        </Callout>
      )}
      <div>
        <Button type="submit" variant="destructive" size="sm" disabled={busy || !sure || !reference.trim() || !creator.trim()}>
          {busy ? 'Retracting…' : 'Publish retraction'}
        </Button>
      </div>
    </form>
  );
}

const PROVIDER_LABELS: Record<string, string> = { psnc: 'PSNC', openrouter: 'OpenRouter' };
const MEASUREMENT_LABELS: Record<string, string> = {
  connection: 'Connection',
  chat: 'Chat model',
  embedding: 'Embedding model',
  fallback: 'Fallback model',
};
const CHECK_STATUS: Record<ModelCheckStatus, { tone: 'success' | 'warning' | 'danger'; text: string }> = {
  pass: { tone: 'success', text: 'Passing' },
  warn: { tone: 'warning', text: 'Slow' },
  fail: { tone: 'danger', text: 'Failing' },
};

/** `psnc:chat` as "PSNC · Chat model". */
function checkLabel(key: string): string {
  const [provider, measurement = ''] = key.split(':');
  return `${PROVIDER_LABELS[provider] ?? provider} · ${MEASUREMENT_LABELS[measurement] ?? measurement}`;
}

/**
 * Monitoring, in one place (D-062). Gatus checks the site, the backend and the outside services every few minutes,
 * runs tell it when they go to the fallback or fail there, and it alone posts to the team's chat: when a check fails
 * and again when it passes. Admins see each check with its latest result, which the backend reads in the cluster, so
 * nobody needs the VPN. The owner also checks the models live and sends a test alert.
 */
function Monitoring({ reads, state, readError, owner }: {
  reads: boolean;
  state: MonitoringState | null;
  readError: string | null;
  owner: boolean;
}) {
  const reading = reads && !state && !readError;
  const checks = state?.checks ?? [];
  const down = checks.filter((check) => check.up === false).length;
  const summary = down
    ? <Pill tone="danger">{down} down</Pill>
    : checks.length && checks.every((check) => check.up) ? <Pill tone="success">All up</Pill> : undefined;
  return (
    <Card title="Monitoring" subtitle="Checked by Gatus, which tells the team’s chat when a check fails and when it passes again" action={summary}>
      <div className="flex flex-col gap-3">
        {reading && <p className="m-0 text-[13px] text-muted-foreground">Reading Gatus’s checks…</p>}
        {readError && <Callout tone="warning" title="Could not read the checks">{readError}</Callout>}
        {state?.problem && <Callout tone="warning" title="Could not read the checks">{state.problem}</Callout>}
        {state && !state.configured && (
          <p className="m-0 text-[13px] text-muted-foreground">The monitor is not set up: MONITOR_URL is not set.</p>
        )}
        {checks.length > 0 && <MonitorChecks checks={checks} />}
        {owner && <ModelCheck />}
        {owner && (state ? state.configured : !reading) && <TestAlert />}
      </div>
    </Card>
  );
}

/** Gatus's checks by group, in its order: each with its state and, where its latest result failed, what went wrong. */
function MonitorChecks({ checks }: { checks: MonitorCheck[] }) {
  const groups = [...new Set(checks.map((check) => check.group))];
  return (
    <div className="flex flex-col gap-2">
      {groups.map((group) => (
        <div key={group}>
          <h3 className="m-0 text-xs font-semibold text-muted-foreground">{group}</h3>
          <ul className="m-0 flex list-none flex-col p-0">
            {checks.filter((check) => check.group === group).map((check) => {
              const state = check.up === null ? null : check.up ? 'Up' : 'Down';
              const when = [
                state && (check.since ? `${state} since ${formatTime(check.since)}` : state),
                check.checked && `last result ${formatTime(check.checked)}`,
              ].filter(Boolean).join(' · ');
              return (
                <li key={check.key} className="flex items-start gap-2.5 py-2">
                  {check.up === null
                    ? <CircleDashedIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    : check.up
                      ? <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                      : <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive-soft-foreground" aria-hidden="true" />}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="text-[13px] font-medium">{check.name}</span>
                      {check.duration_ms !== null && (
                        <span className="text-xs text-muted-foreground tabular-nums">{formatLatency(check.duration_ms)}</span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">{when || 'No result yet'}</div>
                    {check.errors.map((error) => <p key={error} className="m-0 mt-1 max-w-[80ch] text-[13px] break-words">{error}</p>)}
                    {check.failed_conditions.map((condition) => (
                      <div key={condition} className="font-mono text-[11px] break-all text-muted-foreground">{condition}</div>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/**
 * The owner's live model check. Readiness says only that the keys are set; this connects to each provider in use and
 * asks each model one small question, so a blocked network path, a refused key or a slow model shows here. Each run
 * costs a few tokens and is audited.
 */
function ModelCheck() {
  const [result, setResult] = React.useState<ModelCheckResult | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function check() {
    setBusy(true);
    setError(null);
    try {
      setResult(await adminApi.checkModels());
    } catch (caught) {
      if (caught instanceof AuthRequiredError) return toLogin();
      setError(caught instanceof Error ? caught.message : 'The model check failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="m-0 max-w-[80ch] text-[13px] text-muted-foreground">
          Ask each model in use one small question now. Each check costs a few tokens.
        </p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void check()}>
          <RefreshCwIcon aria-hidden="true" className={cn(busy && 'animate-spin')} />{busy ? 'Checking…' : 'Check models'}
        </Button>
      </div>
      <div role="status" aria-live="polite">
        {error && <Callout tone="danger" title="Check failed">{error}</Callout>}
        {result && (
          <p className="m-0 flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
            <Pill tone={CHECK_STATUS[result.status].tone}>{CHECK_STATUS[result.status].text}</Pill>
            Checked {formatTime(result.time)}
          </p>
        )}
      </div>
      {result && (
        <ul className="m-0 flex list-none flex-col p-0">
          {Object.entries(result.checks).flatMap(([key, entries]) => entries.map((entry, index) => (
            <li key={`${key}-${index}`} className="flex items-start gap-2.5 py-2">
              <CheckIcon status={entry.status} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-[13px] font-medium">{checkLabel(key)}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">{formatLatency(entry.observedValue)}</span>
                </div>
                <div className="font-mono text-[11px] break-all text-muted-foreground">{entry.componentId}</div>
                {entry.output && <p className="m-0 mt-1 max-w-[80ch] text-[13px]">{entry.output}</p>}
              </div>
            </li>
          )))}
        </ul>
      )}
    </div>
  );
}

/** The owner's test alert: Gatus fails its test check and passes it again, so the team's chat gets two posts. */
function TestAlert() {
  const [busy, setBusy] = React.useState(false);
  const [outcome, setOutcome] = React.useState<{ sent: boolean; text: string } | null>(null);

  async function sendTest() {
    setBusy(true);
    setOutcome(null);
    try {
      const answer = await adminApi.testAlert();
      setOutcome(answer.sent
        ? { sent: true, text: 'Look for two posts in the channel: the alert, then that it is resolved.' }
        : { sent: false, text: answer.detail ?? 'Gatus did not take it.' });
    } catch (caught) {
      if (caught instanceof AuthRequiredError) return toLogin();
      setOutcome({ sent: false, text: caught instanceof Error ? caught.message : 'The test alert failed.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="m-0 max-w-[80ch] text-[13px] text-muted-foreground">Send a test alert to the team’s chat through Gatus.</p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void sendTest()}>
          <SendIcon aria-hidden="true" />{busy ? 'Sending…' : 'Send test alert'}
        </Button>
      </div>
      <div role="status" aria-live="polite">
        {outcome?.sent && (
          <p className="m-0 flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
            <Pill tone="success">Test alert sent</Pill>{outcome.text}
          </p>
        )}
        {outcome && !outcome.sent && <Callout tone="danger" title="Test alert not sent">{outcome.text}</Callout>}
      </div>
    </div>
  );
}

function CheckIcon({ status }: { status: ModelCheckStatus }) {
  if (status === 'pass') return <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-label="Passing" />;
  const tone = status === 'warn' ? 'text-warning-foreground' : 'text-destructive-soft-foreground';
  return <AlertTriangleIcon className={cn('mt-0.5 size-4 shrink-0', tone)} aria-label={CHECK_STATUS[status].text} />;
}

/** The text of a button in the header; a phone shows only the icon. */
function HeaderLabel({ children }: { children: React.ReactNode }) {
  return <span className="sr-only sm:not-sr-only">{children}</span>;
}

function StatTile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-[14px] border border-border bg-surface p-4">
      <span className="text-[13px] text-text-2">{label}</span>
      <div className="flex flex-col gap-2 text-[26px] leading-8 font-semibold">{children}</div>
    </div>
  );
}

function Sub({ children }: { children: React.ReactNode }) {
  return <span className="text-xs leading-4 font-normal text-muted-foreground">{children}</span>;
}

function Card({ title, subtitle, action, className, children }: { title: string; subtitle?: string; action?: React.ReactNode; className?: string; children: React.ReactNode }) {
  return (
    <section className={cn('min-w-0 overflow-hidden rounded-[14px] border border-border bg-surface', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-[18px] py-3.5">
        <div>
          <h2 className="m-0 text-[15px] leading-[22px] font-semibold">{title}</h2>
          {subtitle && <p className="m-0 text-[13px] text-muted-foreground">{subtitle}</p>}
        </div>
        {action}
      </div>
      <div className="px-[18px] py-3">{children}</div>
    </section>
  );
}

/** Single-series horizontal bars: one hue, value at the tip, label in text colour. */
function Bars({ data }: { data: Record<string, number> }) {
  const rows = Object.entries(data).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...rows.map(([, value]) => value));
  const total = rows.reduce((sum, [, value]) => sum + value, 0);
  if (!rows.length) return <p className="m-0 py-2 text-[13px] text-muted-foreground">No events yet.</p>;
  return (
    <ul className="m-0 -mx-2 flex list-none flex-col gap-0.5 p-0">
      {rows.map(([name, value]) => (
        <li
          key={name}
          title={`${name}: ${formatNumber(value)} (${((value / Math.max(1, total)) * 100).toFixed(1)}% of all)`}
          className="grid h-8 grid-cols-[minmax(0,180px)_minmax(0,1fr)] items-center gap-3 rounded-lg px-2 hover:bg-surface-2"
        >
          <span className="truncate font-mono text-xs text-text-2">{name}</span>
          <span className="flex min-w-0 items-center gap-2">
            <span className="h-4 shrink-0 rounded-r-[4px] bg-series-1" style={{ width: `${Math.max(2, (value / max) * 82)}%` }} />
            <span className="text-xs font-semibold tabular-nums">{formatNumber(value)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function CreateUserDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: () => Promise<void> }) {
  const empty = { username: '', password: '', display_name: '', email: '' };
  const [fields, setFields] = React.useState(empty);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    if (open) {
      setFields(empty);
      setError('');
    }
    // Reset when the dialog opens.
  }, [open]); // eslint-disable-line

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    try {
      await adminApi.createUser({
        username: fields.username.trim(),
        password: fields.password,
        display_name: fields.display_name.trim(),
        email: fields.email.trim(),
      });
      await onCreated();
    } catch (caught) {
      if (caught instanceof AuthRequiredError) return toLogin();
      setError(caught instanceof ApiError || caught instanceof Error ? caught.message : 'Could not create user.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>Create user</DialogTitle>
            <DialogDescription>Creates a local account with a username and password. It is an ordinary user; the owner can make it an admin.</DialogDescription>
          </DialogHeader>
          <DialogBody className="grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-username">Username</Label>
              <Input id="new-username" required autoComplete="off" value={fields.username} onChange={(event) => setFields({ ...fields, username: event.target.value })} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-display-name">Display name</Label>
              <Input id="new-display-name" value={fields.display_name} onChange={(event) => setFields({ ...fields, display_name: event.target.value })} />
            </div>
            {/* Password and confirmation sit side by side in the two-column grid. */}
            <NewPasswordFields
              idPrefix="new-password"
              password={fields.password}
              onPasswordChange={(password) => setFields({ ...fields, password })}
              passwordLabel="Password, at least 8 characters"
              confirmationLabel="Confirm password"
            />
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-email">Email</Label>
              <Input id="new-email" type="email" value={fields.email} onChange={(event) => setFields({ ...fields, email: event.target.value })} />
            </div>
            {error && <div className="col-span-full"><Callout tone="danger">{error}</Callout></div>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit">Create</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AuditTable({ events }: { events: AuditEvent[] }) {
  if (!events.length) return <p className="m-0 py-2 text-[13px] text-muted-foreground">No audit events yet.</p>;
  return (
    <div className="-mx-[18px] overflow-x-auto">
      <table className="w-full min-w-[860px] border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th scope="col" className="px-[18px] py-2 font-semibold">Time</th>
            <th scope="col" className="px-2 py-2 font-semibold">User</th>
            <th scope="col" className="px-2 py-2 font-semibold">Action</th>
            <th scope="col" className="px-2 py-2 font-semibold">Status</th>
            <th scope="col" className="px-2 py-2 text-right font-semibold">Latency</th>
            <th scope="col" className="px-[18px] py-2 font-semibold">Details</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => {
            const code = event.status_code ?? 0;
            const tone = code >= 500 ? 'danger' : code >= 400 ? 'warning' : 'success';
            return (
              <tr key={event.id} className="border-b border-border align-top last:border-b-0">
                <td className="px-[18px] py-2 whitespace-nowrap text-text-2">{formatTime(event.created_at)}</td>
                <td className="px-2 py-2">{event.username || '—'}</td>
                <td className="px-2 py-2 font-mono text-xs">{event.action}</td>
                <td className="px-2 py-2">{event.status_code ? <Pill tone={tone} className="font-mono">{event.status_code}</Pill> : '—'}</td>
                <td className="px-2 py-2 text-right whitespace-nowrap tabular-nums text-text-2">{event.latency_ms ? `${formatNumber(event.latency_ms)} ms` : ''}</td>
                <td className="px-[18px] py-2">
                  <details>
                    <summary className="cursor-pointer font-semibold text-link">View</summary>
                    <pre className="mt-2 max-h-64 max-w-[min(900px,80vw)] overflow-auto rounded-lg border border-border bg-surface-2 p-2.5 font-mono text-xs whitespace-pre-wrap">
                      {JSON.stringify({
                        path: event.path,
                        error: event.error,
                        metadata: event.metadata_json,
                        request_payload: event.request_payload,
                        response_payload: event.response_payload,
                      }, null, 2)}
                    </pre>
                  </details>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const element = document.getElementById('root');
if (element) {
  createRoot(element).render(
    <React.StrictMode>
      <ThemeProvider>
        <AdminPage />
      </ThemeProvider>
    </React.StrictMode>,
  );
}
