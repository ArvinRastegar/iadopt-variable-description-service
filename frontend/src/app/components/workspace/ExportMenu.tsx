import * as React from 'react';
import { ChevronDownIcon, DownloadIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { toastError } from '@/components/ui/feedback';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/menus';
import { downloadBlob } from '@/lib/download';
import toTurtle from '@/model/toTurtle.js';
import { useAuth } from '@/shared/auth';
import { diagramPngBlob, diagramSvgBlob, exportFileName } from '../diagram/exportDiagram';
import { useWorkspace, variableTitle } from '../../state/workspace';

type Format = 'svg' | 'png' | 'ttl';

/** Local exports, open to everyone: SVG and PNG of the diagram, and the visible Turtle. */
export function useExport() {
  const workspace = useWorkspace();
  const { logEvent } = useAuth();

  async function run(format: Format) {
    try {
      const iri = workspace.variable?.getIri();
      const filename = exportFileName(iri, format);
      // The visible Turtle is what download and publishing use, as before.
      const ttl = workspace.turtle.trim() || (workspace.variable ? toTurtle(workspace.variable) : '');
      let blob: Blob;
      if (format === 'ttl') {
        blob = new Blob([ttl], { type: 'text/turtle;charset=utf-8' });
      } else {
        if (!workspace.layout) throw new Error('There is no diagram to export yet.');
        const title = variableTitle(workspace.variable);
        blob = format === 'svg' ? await diagramSvgBlob(workspace.layout, title) : await diagramPngBlob(workspace.layout, title);
      }
      downloadBlob(blob, filename);
      logEvent('export', { format, filename });
    } catch (error) {
      console.error(error);
      const message = error instanceof Error ? error.message : String(error);
      logEvent('export_failed', {}, { error: message });
      toastError('Could not export the file. Try again; if it keeps failing, reload the page. Your draft is kept on this device.', {
        id: 'export-failed',
        description: message || undefined,
      });
    }
  }

  // Unsaved edits may be saved first, and then belong into the file.
  const latest = React.useRef(run);
  latest.current = run;
  return (format: Format) => workspace.afterEdits(() => void latest.current(format));
}

export function ExportMenu() {
  const workspace = useWorkspace();
  const run = useExport();

  const disabled = !workspace.layout && !workspace.turtle.trim();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          <DownloadIcon aria-hidden="true" /> Export <ChevronDownIcon className="text-muted-foreground" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem disabled={!workspace.layout} onSelect={() => run('svg')}>
          <span className="flex-1">Diagram as SVG</span><span className="font-mono text-xs text-muted-foreground">.svg</span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!workspace.layout} onSelect={() => run('png')}>
          <span className="flex-1">Diagram as PNG</span><span className="font-mono text-xs text-muted-foreground">.png</span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!workspace.turtle.trim() && !workspace.variable} onSelect={() => run('ttl')}>
          <span className="flex-1">Turtle</span><span className="font-mono text-xs text-muted-foreground">.ttl</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="font-normal">Exports stay on your device and need no account.</DropdownMenuLabel>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
