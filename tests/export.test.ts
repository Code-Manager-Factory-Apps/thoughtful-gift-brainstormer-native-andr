import type { GiftIdea, NativeGateway, ShortlistEntry } from '../src/contracts';
import { createPrintableShortlist, openPrintDialog, renderPrintableHtml } from '../src/export/shortlist';
import { shareShortlistNative } from '../native-share';

/** Browser-run export acceptance checks; no test framework is required by the app. */
export async function runExportAcceptanceTests(): Promise<void> {
  const check = (condition: unknown, message: string): void => { if (!condition) throw new Error(message); };
  const makeEntry = (title: string, note: string): ShortlistEntry => {
    const idea: GiftIdea = {
      id: title, conceptId: title, title, family: 'sentimental', matchedCues: ['shared memory'],
      reason: 'A keepsake of the bridge walk; made for the person, with care.', minimumPricePence: 2500,
      maximumPricePence: 4800, diyEligible: false, scoreExplanations: [],
    };
    return { idea, personalNote: note, savedAt: '2026-12-27T00:00:00.000Z' };
  };

  const entries = [makeEntry('A hand-drawn map — café & bridge', 'PRIVATE: surprise location')];
  const list = createPrintableShortlist(entries, new Date('2026-12-27T00:00:00Z'));
  const html = renderPrintableHtml(list);
  check(list.items.length === 1, 'Export must contain exactly the starred entries provided.');
  check(list.items[0]?.reason.includes('bridge walk'), 'Export must include the reason.');
  check(html.includes('Sentimental') && html.includes('£25') && html.includes('£48'), 'Export must include category and a GBP price band.');
  check(html.includes('rough estimates') && html.includes('availability yourself'), 'Export must include the rough-price notice.');
  check(html.includes('café') && html.includes('—'), 'Unicode title characters should survive HTML rendering.');
  check(!html.includes('PRIVATE') && !html.includes('surprise location'), 'Private notes must not be exported.');

  const longList = createPrintableShortlist(Array.from({ length: 40 }, (_, index) => makeEntry(`Gift ${index + 1}`, 'omit')));
  const longHtml = renderPrintableHtml(longList);
  check((longHtml.match(/<article class="gift"/g) ?? []).length === 40, 'Long shortlists should keep all entries for multiple pages.');
  check(longHtml.includes('break-inside:avoid'), 'Gift cards should not split across printed pages.');
  const emptyHtml = renderPrintableHtml(createPrintableShortlist([]));
  check(emptyHtml.includes('No starred gifts yet'), 'An empty shortlist should have a useful empty state.');
  const escapedHtml = renderPrintableHtml(createPrintableShortlist([makeEntry('<script>hello</script>', 'omitted')]));
  check(!escapedHtml.includes('<script>hello</script>') && escapedHtml.includes('&lt;script&gt;'), 'Gift text should be escaped before rendering.');

  const deniedWindow = { open: () => null } as unknown as Window;
  check(!openPrintDialog(html, deniedWindow), 'A blocked print window should report failure for fallback handling.');
  check(!openPrintDialog(list, deniedWindow), 'A blocked print window should report failure when given a shortlist.');

  interface MockNode {
    tag: string;
    className: string;
    id: string;
    name: string;
    content: string;
    textContent: string;
    attrs: Record<string, string>;
    children: MockNode[];
    setAttribute(name: string, value: string): void;
    append(...nodes: MockNode[]): void;
    replaceChildren(...nodes: MockNode[]): void;
  }
  const makeNode = (tag: string): MockNode => {
    const node: MockNode = {
      tag, className: '', id: '', name: '', content: '', textContent: '', attrs: {}, children: [],
      setAttribute(name: string, value: string) { node.attrs[name] = value; },
      append(...nodes: MockNode[]) { node.children.push(...nodes); },
      replaceChildren(...nodes: MockNode[]) { node.children = [...nodes]; },
    };
    return node;
  };
  let printed = false;
  const mockHead = makeNode('head');
  const mockBody = makeNode('body');
  const mockDoc = {
    documentElement: { lang: '' },
    title: '',
    head: mockHead,
    body: mockBody,
    fonts: { ready: Promise.resolve() },
    createElement: (tag: string) => makeNode(tag),
    write: () => { throw new Error('document.write must never be called'); },
  };
  const mockPrintWindow = {
    opener: {} as Window | null,
    document: mockDoc,
    print: () => { printed = true; },
  };
  const xssList = createPrintableShortlist([makeEntry('<script>alert(1)</script>', 'PRIVATE')]);
  const opened = openPrintDialog(xssList, { open: () => mockPrintWindow } as unknown as Window);
  await mockDoc.fonts.ready;
  check(opened, 'A permitted print window should succeed.');
  check(mockPrintWindow.opener === null, 'Print window must sever opener reference.');
  check(printed, 'Print dialog should invoke print() once fonts are ready.');
  const flatten = (node: MockNode): MockNode[] => [node, ...node.children.flatMap(flatten)];
  const bodyNodes = flatten(mockBody);
  check(!bodyNodes.some((node) => node.tag.toLowerCase() === 'script'), 'Print DOM must never create script elements.');
  check(bodyNodes.some((node) => node.tag === 'h2' && node.textContent === '<script>alert(1)</script>'), 'Untrusted titles must be assigned via textContent.');
  check(!bodyNodes.some((node) => node.textContent.includes('PRIVATE')), 'Print DOM must exclude private notes.');
  let nativePayload = '';
  const cancelledNative: NativeGateway = {
    available: true,
    async invoke<T>(_command: string, args?: Record<string, unknown>): Promise<T> {
      nativePayload = JSON.stringify(args ?? {}) ?? '';
      return 'cancelled' as T;
    },
  };
  check(await shareShortlistNative(cancelledNative, list) === 'cancelled', 'Native share cancellation should be preserved.');
  check(!nativePayload.includes('PRIVATE') && !nativePayload.includes('personalNote'), 'Native share payload must exclude private notes.');
  const browserNative: NativeGateway = { available: false, async invoke<T>(): Promise<T> { throw new Error('must not invoke'); } };
  check(await shareShortlistNative(browserNative, list) === 'unavailable', 'Browser export must not invoke native commands.');
}
