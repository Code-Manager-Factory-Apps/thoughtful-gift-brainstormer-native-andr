import type { GiftIdea, GiftFamily, Refinement } from '../contracts';

export const DEFAULT_REFINEMENT: Refinement = {
  families: [], sustainableOnly: false, noShoppingNeeded: false, tweak: '',
};

export function filterIdeas(ideas: readonly GiftIdea[], refinement: Refinement): GiftIdea[] {
  const tweak = refinement.tweak.trim().toLocaleLowerCase();
  const moreMatch = tweak.match(/\bmore\s+([^,;]+)/u)?.[1]?.trim();
  const lessMatch = tweak.match(/\b(?:less|avoid|skip|no)\s+([^,;]+)/u)?.[1]?.trim();
  const positive = moreMatch?.split(/\s+/u).filter((word) => word.length > 2) ?? [];
  const negative = lessMatch?.split(/\s+/u).filter((word) => word.length > 2) ?? [];
  const general = !moreMatch && !lessMatch ? tweak.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2) : [];
  return ideas.filter((idea) => {
    if (refinement.minimumPricePence !== undefined && idea.maximumPricePence < refinement.minimumPricePence) return false;
    if (refinement.maximumPricePence !== undefined && idea.minimumPricePence > refinement.maximumPricePence) return false;
    if (refinement.families.length && !refinement.families.includes(idea.family)) return false;
    if (refinement.sustainableOnly && !idea.sustainabilityBasis) return false;
    if (refinement.noShoppingNeeded && !idea.diyEligible) return false;
    const text = `${idea.title} ${idea.reason} ${idea.matchedCues.join(' ')} ${idea.family}`.toLocaleLowerCase();
    if (positive.length && !positive.some((word) => text.includes(word))) return false;
    if (negative.some((word) => text.includes(word))) return false;
    if (general.length && !general.some((word) => text.includes(word))) return false;
    return true;
  });
}

export function formatMoney(pence: number): string {
  const pounds = pence / 100;
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 }).format(pounds);
}

export function formatBand(idea: Pick<GiftIdea, 'minimumPricePence' | 'maximumPricePence'>): string {
  return `${formatMoney(idea.minimumPricePence)}–${formatMoney(idea.maximumPricePence)}`;
}

export function toggleFamily(families: readonly GiftFamily[], family: GiftFamily): GiftFamily[] {
  return families.includes(family) ? families.filter((item) => item !== family) : [...families, family];
}

export function comparisonRating(idea: GiftIdea, axis: 'thoughtfulness' | 'practicality'): { score: number; explanation: string } {
  if (axis === 'thoughtfulness') {
    const count = idea.matchedCues.filter(Boolean).length;
    const specific = Math.min(5, Math.max(1, count + (idea.family === 'sentimental' ? 1 : 0)));
    return { score: specific, explanation: count
      ? `Connects to ${idea.matchedCues.slice(0, 3).join(', ')}${idea.matchedCues.length > 3 ? ' and other details' : ''}.`
      : (idea.scoreExplanations[0] ?? 'A personal fit based on the details entered.') };
  }
  const effort = idea.diyEligible ? 1 : 0;
  const usable = idea.family === 'practical' || idea.family === 'next-step' ? 2 : 1;
  const score = Math.min(5, Math.max(1, 3 + usable - effort));
  return { score, explanation: idea.diyEligible
    ? 'Can be made with things already on hand; allow time for the steps.'
    : idea.activitySteps?.length ? 'Includes a clear activity plan and practical details.' : 'Consider how easily it fits their routine and the effort involved.' };
}
