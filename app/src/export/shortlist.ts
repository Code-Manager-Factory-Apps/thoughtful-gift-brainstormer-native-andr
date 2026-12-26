import type { GiftFamily, ShortlistEntry } from '../contracts';

export const PRICE_NOTICE = 'Price ranges are rough estimates. Please check availability yourself.';

export interface PrintableGift {
  title: string;
  reason: string;
  category: GiftFamily;
  minimumPricePence: number;
  maximumPricePence: number;
}

export interface PrintableShortlist {
  heading: string;
  createdAt: string;
  items: PrintableGift[];
}

/** Projects only public shortlist fields; personalNote is intentionally excluded. */
export function createPrintableShortlist(entries: readonly ShortlistEntry[], now = new Date()): PrintableShortlist {
  return {
    heading: 'A thoughtful gift shortlist',
    createdAt: now.toLocaleDateString('en-GB', { year: 'numeric', month: 'long', day: 'numeric' }),
    items: entries.map(({ idea }) => ({
      title: idea.title,
      reason: idea.reason,
      category: idea.family,
      minimumPricePence: idea.minimumPricePence,
      maximumPricePence: idea.maximumPricePence,
    })),
  };
}

const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => htmlEntities[char] ?? char);

const pounds = (pence: number): string => new Intl.NumberFormat('en-GB', {
  style: 'currency', currency: 'GBP', maximumFractionDigits: 0,
}).format(pence / 100);

const categoryLabel: Record<GiftFamily, string> = {
  practical: 'Practical', experience: 'Experience', handmade: 'Handmade',
  sentimental: 'Sentimental', 'next-step': 'Next step',
};

export function renderPrintableHtml(list: PrintableShortlist): string {
  const fontUrl = new URL('./assets/DejaVuSans.ttf', import.meta.url).href;
  const entries = list.items.length
    ? list.items.map((item, index) => `<article class="gift" aria-labelledby="gift-${index + 1}">
        <h2 id="gift-${index + 1}">${escapeHtml(item.title)}</h2>
        <p class="meta">${categoryLabel[item.category]} · ${pounds(item.minimumPricePence)}–${pounds(item.maximumPricePence)}</p>
        <p>${escapeHtml(item.reason)}</p>
      </article>`).join('\n')
    : '<p class="empty">No starred gifts yet. Star a few ideas to make a shortlist.</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${escapeHtml(list.heading)}</title><style>
    @font-face{font-family:DejaVu;src:url("${fontUrl}") format("truetype");font-weight:400}
    :root{font-family:DejaVu,"Arial",sans-serif;color:#25251f;background:#fff}body{max-width:760px;margin:36px auto;padding:0 28px;line-height:1.55}
    h1{font-size:28px;margin:0 0 4px}h2{font-size:18px;margin:0 0 4px}.date,.meta{color:#55554d;font-size:13px}.gift{padding:16px 0;border-bottom:1px solid #d6d3c8;break-inside:avoid;page-break-inside:avoid}.gift p{margin:4px 0}.notice{margin-top:24px;padding:12px 14px;background:#f4f1e8;border-left:3px solid #55705a;font-size:13px}.empty{padding:24px 0}@page{size:auto;margin:16mm} @media print{body{margin:0;max-width:none;padding:0}.gift{break-inside:avoid}}
    </style></head><body><header><h1>${escapeHtml(list.heading)}</h1><p class="date">${escapeHtml(list.createdAt)}</p></header><main>${entries}</main><footer class="notice">${PRICE_NOTICE}</footer></body></html>`;
}

export function printableFilename(date = new Date()): string {
  return `thoughtful-gift-shortlist-${date.toISOString().slice(0, 10)}.pdf`;
}

/** Opens a browser print surface. Browsers can print directly or save a valid PDF. */
export function openPrintDialog(html: string, browserWindow: Window = window): boolean {
  const printWindow = browserWindow.open('', '_blank');
  if (!printWindow) return false;
  printWindow.opener = null;
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
  void printWindow.document.fonts.ready.then(() => printWindow.print());
  return true;
}

export async function shareWebPrint(list: PrintableShortlist, html: string, browserWindow: Window = window): Promise<'shared' | 'printed' | 'cancelled'> {
  if (typeof navigator !== 'undefined' && navigator.share) {
    const text = list.items.map((item) => `${item.title}\n${categoryLabel[item.category]} · ${pounds(item.minimumPricePence)}–${pounds(item.maximumPricePence)}\n${item.reason}`).join('\n\n');
    try { await navigator.share({ title: list.heading, text: `${text || 'No starred gifts yet.'}\n\n${PRICE_NOTICE}` }); return 'shared'; }
    catch (error) { if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'; }
  }
  return openPrintDialog(html, browserWindow) ? 'printed' : 'cancelled';
}
