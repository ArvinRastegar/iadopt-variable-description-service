import * as React from 'react';
import { UnplugIcon } from 'lucide-react';

import { Callout } from '@/components/ui/feedback';

/*
 * The nanopublication network's problems, shown apart from this service's errors. The network is where the
 * variables live and has the final say on them; when it does not answer, takes long or refuses something, the page
 * says so in these words and this look, and the service's own failures keep their red callouts.
 */

export function NetworkProblem({
  title = 'The nanopublication network isn’t answering',
  message,
  children,
  action,
  className,
}: {
  title?: string;
  message?: string | null;
  children?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <Callout
      tone="warning"
      icon={false}
      role="status"
      className={className}
      title={(
        <span className="flex items-center gap-2">
          <UnplugIcon aria-hidden="true" className="size-4 shrink-0" />
          {title}
        </span>
      )}
    >
      <span className="block text-xs font-semibold">From the nanopublication network, not from this service</span>
      {message && <span className="mt-1 block break-words">{withLinks(message)}</span>}
      {children && <span className="mt-1 block">{children}</span>}
      {action && <div className="mt-2">{action}</div>}
    </Callout>
  );
}

/** The message with its nanopublication links clickable, so that the person can look. */
function withLinks(message: string): React.ReactNode[] {
  return message.split(/(https:\/\/w3id\.org\/np\/RA[\w-]+)/).map((part, index) => (
    index % 2 ? <a key={index} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part
  ));
}

/** What went wrong, in the network's terms (`reason` of a NetworkError or of a list's network problem). */
export function networkTitle(reason: string | null | undefined): string {
  switch (reason) {
    case 'not_found':
      return 'The nanopublication network doesn’t know this nanopublication';
    case 'missing':
      return 'The nanopublication network doesn’t show it';
    case 'rejected':
      return 'The nanopublication network refused it';
    case 'unconfirmed':
      return 'The nanopublication network didn’t confirm it';
    default:
      return 'The nanopublication network isn’t answering';
  }
}

/**
 * What the person may do after a failed publication, retraction or new variable set. A problem asking which version is
 * current, or which sets there are, comes before anything is signed, so nothing was sent; a refusal means nothing was
 * published; when the registry's answer is lost and the nanopublication cannot be read back, nobody knows, so the
 * person checks before trying again.
 */
export function networkAdvice(problem: { service: string; reason: string | null }, what: 'publication' | 'retraction' | 'variable set'): string {
  const done = what === 'retraction' ? 'retracted' : 'published';
  if (problem.reason === 'unconfirmed') {
    if (what === 'variable set') return 'If the link opens, the set is published: don’t create it again. Press Refresh after a few minutes to see it in the list.';
    return what === 'publication'
      ? 'If the link opens, the variable is published: don’t publish it again. An admin can add it to your Publications.'
      : 'If the link opens, the retraction arrived: don’t retract it again.';
  }
  if (problem.service === 'query') {
    const asked = what === 'variable set' ? 'which sets there are' : 'which version is current';
    return `Nothing was ${done}: this service asks the network ${asked} first. Your work is still here; try again in a moment.`;
  }
  if (problem.reason === 'rejected') return `Nothing was ${done}. Your work is still here; try again in a moment.`;
  return 'Your work is still here. Try again in a moment.';
}

/** A nanopublication link, shortened for a table cell: `w3id.org/np/RAabcdef…wxyz`. */
export function shortNanopub(url: string): string {
  const match = /(RA[\w-]{6})[\w-]*([\w-]{4})$/.exec(url);
  return match ? `w3id.org/np/${match[1]}…${match[2]}` : url;
}
