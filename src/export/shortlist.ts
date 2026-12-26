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

function printableStyles(fontUrl: string): string {
  const safeFontUrl = fontUrl.replace(/["\\)\n\r]/g, (char) => encodeURIComponent(char));
  return `@font-face{font-family:DejaVu;src:url("${safeFontUrl}") format("truetype");font-weight:400}
    :root{font-family:DejaVu,"Arial",sans-serif;color:#25251f;background:#fff}body{max-width:760px;margin:36px auto;padding:0 28px;line-height:1.55}
    h1{font-size:28px;margin:0 0 4px}h2{font-size:18px;margin:0 0 4px}.date,.meta{color:#55554d;font-size:13px}.gift{padding:16px 0;border-bottom:1px solid #d6d3c8;break-inside:avoid;page-break-inside:avoid}.gift p{margin:4px 0}.notice{margin-top:24px;padding:12px 14px;background:#f4f1e8;border-left:3px solid #55705a;font-size:13px}.empty{padding:24px 0}@page{size:auto;margin:16mm} @media print{body{margin:0;max-width:none;padding:0}.gift{break-inside:avoid}}`;
}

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
    ${printableStyles(fontUrl)}
    </style></head><body><header><h1>${escapeHtml(list.heading)}</h1><p class="date">${escapeHtml(list.createdAt)}</p></header><main>${entries}</main><footer class="notice">${PRICE_NOTICE}</footer></body></html>`;
}

export function printableFilename(date = new Date()): string {
  return `thoughtful-gift-shortlist-${date.toISOString().slice(0, 10)}.pdf`;
}

function createDocElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function populatePrintDocument(doc: Document, list: PrintableShortlist): void {
  const fontUrl = new URL('./assets/DejaVuSans.ttf', import.meta.url).href;
  if (doc.documentElement) doc.documentElement.lang = 'en';
  doc.title = list.heading;

  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const viewport = doc.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width,initial-scale=1';
  const style = createDocElement(doc, 'style', undefined, printableStyles(fontUrl));
  doc.head?.replaceChildren(charset, viewport, style);

  const header = createDocElement(doc, 'header');
  header.append(
    createDocElement(doc, 'h1', undefined, list.heading),
    createDocElement(doc, 'p', 'date', list.createdAt),
  );

  const main = createDocElement(doc, 'main');
  if (list.items.length) {
    list.items.forEach((item, index) => {
      const headingId = `gift-${index + 1}`;
      const article = createDocElement(doc, 'article', 'gift');
      article.setAttribute('aria-labelledby', headingId);
      const h2 = createDocElement(doc, 'h2', undefined, item.title);
      h2.id = headingId;
      const meta = createDocElement(
        doc,
        'p',
        'meta',
        `${categoryLabel[item.category]} · ${pounds(item.minimumPricePence)}–${pounds(item.maximumPricePence)}`,
      );
      const reason = createDocElement(doc, 'p', undefined, item.reason);
      article.append(h2, meta, reason);
      main.append(article);
    });
  } else {
    main.append(createDocElement(doc, 'p', 'empty', 'No starred gifts yet. Star a few ideas to make a shortlist.'));
  }

  const footer = createDocElement(doc, 'footer', 'notice', PRICE_NOTICE);
  doc.body?.replaceChildren(header, main, footer);
}

function populatePlainTextDocument(doc: Document, text: string): void {
  if (doc.documentElement) doc.documentElement.lang = 'en';
  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const style = createDocElement(
    doc,
    'style',
    undefined,
    'body{font-family:sans-serif;max-width:760px;margin:36px auto;padding:0 28px;line-height:1.55}pre{white-space:pre-wrap;font:inherit}',
  );
  doc.head?.replaceChildren(charset, style);
  doc.body?.replaceChildren(createDocElement(doc, 'pre', undefined, text));
}

/** Opens a browser print surface using safe DOM APIs. Browsers can print directly or save a valid PDF. */
export function openPrintDialog(
  content: PrintableShortlist | string,
  browserWindow: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  const printWindow = browserWindow?.open('', '_blank');
  if (!printWindow) return false;
  printWindow.opener = null;
  if (typeof content === 'string') {
    populatePlainTextDocument(printWindow.document, content);
  } else {
    populatePrintDocument(printWindow.document, content);
  }
  const triggerPrint = (): void => { printWindow.print(); };
  if (printWindow.document.fonts?.ready) {
    void printWindow.document.fonts.ready.then(triggerPrint);
  } else {
    triggerPrint();
  }
  return true;
}

export async function shareWebPrint(
  list: PrintableShortlist,
  htmlOrWindow?: string | Window,
  browserWindow?: Window,
): Promise<'shared' | 'printed' | 'cancelled'> {
  const targetWindow = typeof htmlOrWindow === 'string' || htmlOrWindow === undefined
    ? (browserWindow ?? (typeof window !== 'undefined' ? window : undefined))
    : htmlOrWindow;
  if (typeof navigator !== 'undefined' && navigator.share) {
    const text = list.items.map((item) => `${item.title}\n${categoryLabel[item.category]} · ${pounds(item.minimumPricePence)}–${pounds(item.maximumPricePence)}\n${item.reason}`).join('\n\n');
    try { await navigator.share({ title: list.heading, text: `${text || 'No starred gifts yet.'}\n\n${PRICE_NOTICE}` }); return 'shared'; }
    catch (error) { if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'; }
  }
  if (!targetWindow) return 'cancelled';
  return openPrintDialog(list, targetWindow) ? 'printed' : 'cancelled';
}
