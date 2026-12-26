import type { NativeGateway } from '../src/contracts';
import type { PrintableShortlist } from '../src/export/shortlist';

export type ShareResult = 'shared' | 'cancelled' | 'unavailable';

/** Scoped Tauri extension: only the printable projection crosses into the native layer. */
export async function shareShortlistNative(native: NativeGateway, shortlist: PrintableShortlist): Promise<ShareResult> {
  if (!native.available) return 'unavailable';
  try {
    return await native.invoke<ShareResult>('share_shortlist', {
      shortlist: {
        heading: shortlist.heading,
        createdAt: shortlist.createdAt,
        items: shortlist.items.map(({ title, reason, category, minimumPricePence, maximumPricePence }) => ({
          title, reason, category, minimumPricePence, maximumPricePence,
        })),
      },
    });
  } catch (error) {
    if (error instanceof Error && /cancel|abort/i.test(error.message)) return 'cancelled';
    throw error;
  }
}
