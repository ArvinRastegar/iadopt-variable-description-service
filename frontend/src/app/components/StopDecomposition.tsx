import { SquareIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useWorkspace } from '../state/workspace';

/** Stop the decomposition that runs; shown only until its result has come. */
export function StopDecompositionButton({ size = 'default' }: { size?: 'default' | 'sm' | 'lg' }) {
  const { stoppable, stopDecomposition } = useWorkspace();
  if (!stoppable) return null;
  return (
    // Never a form's submit button: on the start page it sits beside Decompose.
    <Button type="button" variant="outline" size={size} aria-label="Stop the decomposition" onClick={stopDecomposition}>
      <SquareIcon className="fill-current" aria-hidden="true" />Stop
    </Button>
  );
}

/** Says, where openings wait for a running decomposition, that they do: its result would take their place. */
export function OpeningWaits({ className }: { className?: string }) {
  const { decomposing } = useWorkspace();
  if (!decomposing) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-muted-foreground', className)}>
      Opening waits until the decomposition ends.
      <StopDecompositionButton size="sm" />
    </div>
  );
}
