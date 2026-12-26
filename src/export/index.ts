import type { NativeGateway, ShortlistEntry } from '../contracts';
import { shareShortlistNative } from '../../native-share';
import { createPrintableShortlist, renderPrintableHtml, shareWebPrint } from './shortlist';

export type ExportOutcome = 'shared' | 'printed' | 'cancelled';

/** Native first; standalone web uses Web Share and falls back to the browser PDF print flow. */
export async function exportShortlist(entries: readonly ShortlistEntry[], native: NativeGateway): Promise<ExportOutcome> {
  const projection = createPrintableShortlist(entries);
  if (native.available) {
    const result = await shareShortlistNative(native, projection);
    if (result === 'shared' || result === 'cancelled') return result;
  }
  if (typeof window === 'undefined') return 'cancelled';
  return shareWebPrint(projection, renderPrintableHtml(projection), window);
}

export { createPrintableShortlist, openPrintDialog, printableFilename, renderPrintableHtml, shareWebPrint } from './shortlist';
export type { PrintableGift, PrintableShortlist } from './shortlist';
