import type { GiftFamily, GiftIdea, PersonProfile, Refinement } from '../contracts';

type Cue = { label: string; key: string; kind: 'interest' | 'trait' | 'event' | 'memory' | 'occasion' };
type Concept = {
  key: string; family: GiftFamily; title: string; for: string[]; avoids?: string[];
  price: [number, number]; sustainable?: string; diy?: boolean; steps?: string[];
  reason: (names: string[]) => string; outdoor?: number; tech?: number;
};

const concepts: Concept[] = [
  { key: 'trail-baby-carrier', family: 'practical', title: 'Trail-ready baby carrier kit', for: ['hiking', 'new-baby'], price: [4200, 5900], reason: n => `It lets ${n[0]} keep taking gentle walks while making room for the new baby.`, outdoor: 3 },
  { key: 'trail-morning', family: 'experience', title: 'First family trail morning', for: ['hiking', 'new-baby'], price: [800, 2200], sustainable: 'Use a nearby route, reusable snacks and kit already owned.', diy: true, steps: ['Choose a short, buggy- or carrier-friendly route.', 'Plan two rest stops and a flexible turnaround point.', 'Pack a picnic in containers you already own.'], reason: n => `A low-pressure first outing brings ${n[0]}’s love of hiking into the new family routine.`, outdoor: 4, tech: -1 },
  { key: 'trail-memory-map', family: 'sentimental', title: 'Little family trail map', for: ['hiking', 'new-baby'], price: [0, 1200], sustainable: 'Draw it on reclaimed paper or reuse a map already at home.', diy: true, steps: ['Sketch a favourite gentle route by hand.', 'Mark a rest spot and a place for a future family photo.', 'Add the date and a note welcoming the baby.'], reason: n => `It turns ${n[0]}’s favourite kind of day into a keepsake for this new chapter.`, outdoor: 2, tech: -2 },
  { key: 'trail-snack-pouch', family: 'handmade', title: 'Trail-day snack and reset pouch', for: ['hiking', 'new-baby'], price: [0, 1500], sustainable: 'Make it from spare fabric and refillable containers already owned.', diy: true, steps: ['Sew or fold a small pouch from spare sturdy fabric.', 'Add a handwritten checklist for a short outing.', 'Include a few pantry snacks and a note offering to come along.'], reason: n => `A small practical bundle helps ${n[0]} enjoy an easier first walk with baby.`, outdoor: 2, tech: -2 },
  { key: 'new-dad-rest', family: 'next-step', title: 'New-parent trail reset afternoon', for: ['hiking', 'new-baby'], price: [0, 1800], sustainable: 'Plan a local walk and home-made food with existing gear.', diy: true, steps: ['Offer a specific afternoon of help with the baby.', 'Let the parents choose a short walk or a quiet rest at home.', 'Bring a simple meal in reusable containers.'], reason: n => `It makes space for ${n[0]} to recover and return to the outdoors at their own pace.`, outdoor: 2, tech: -1 },
  { key: 'hiking-route', family: 'practical', title: 'Pocket route notes for favourite walks', for: ['hiking'], price: [0, 1600], sustainable: 'Reuse paper maps or make a compact guide from scrap paper.', diy: true, steps: ['Write down three favourite routes and what makes each special.', 'Add a weather, water and rest-stop note.', 'Fold the guide into a pocket-sized keepsake.'], reason: n => `It gives ${n[0]} a useful reminder of the routes they most enjoy.`, outdoor: 3, tech: -2 },
  { key: 'hiking-picnic', family: 'experience', title: 'A slow picnic on a new path', for: ['hiking'], price: [1200, 3200], sustainable: 'Pack home-made food and use reusable bottles and containers.', diy: true, steps: ['Pick an easy local route neither of you has tried.', 'Bring a small picnic in reusable containers.', 'Leave the timing open for pauses and views.'], reason: n => `It pairs ${n[0]}’s interest in hiking with an unhurried shared day.`, outdoor: 4, tech: -1 },
  { key: 'hiking-repair', family: 'handmade', title: 'Hand-sewn gear repair afternoon', for: ['hiking'], price: [0, 900], sustainable: 'Repair and extend the life of outdoor gear they already own.', diy: true, steps: ['Bring a basic needle, thread and patches from home.', 'Ask which pack or clothing item needs a small repair.', 'Work together and label the repair date inside.'], reason: n => `It supports ${n[0]}’s time outside while caring for the gear they already trust.`, outdoor: 3, tech: -2 },
  { key: 'hiking-photo', family: 'sentimental', title: 'Three-view trail memory cards', for: ['hiking'], price: [0, 1100], sustainable: 'Use existing photos and reclaimed card or paper.', diy: true, steps: ['Choose three photos from walks you shared.', 'Write one specific moment on the back of each.', 'Tie them with spare string or place them in an envelope.'], reason: n => `It gives ${n[0]} a personal record of the moments behind their favourite walks.`, outdoor: 2, tech: -2 },
  { key: 'baby-helper', family: 'practical', title: 'A meal-and-baby-help pass', for: ['new-baby'], price: [0, 1800], sustainable: 'Make a useful meal at home and give time rather than buying new goods.', diy: true, steps: ['Write down two dates you can genuinely help.', 'Offer a meal, laundry, or a quiet hour with the baby.', 'Let the new parents pick the most useful option.'], reason: n => `It gives ${n[0]} useful support while they find their rhythm with the baby.`, outdoor: 0, tech: -2 },
  { key: 'baby-welcome', family: 'sentimental', title: 'A welcome-to-the-world letter set', for: ['new-baby'], price: [0, 800], sustainable: 'Use paper and an envelope already at home.', diy: true, steps: ['Write a short note to the baby for a future birthday.', 'Add one kind observation about their parent.', 'Seal and label it with the date to open.'], reason: n => `It celebrates ${n[0]} becoming a parent with a keepsake that costs little and means a lot.`, outdoor: 0, tech: -2 },
  { key: 'baby-next-step', family: 'next-step', title: 'First-year tiny adventures calendar', for: ['new-baby'], price: [0, 1400], diy: true, steps: ['List six gentle, free outings for the first year.', 'Leave dates blank so the parents can choose.', 'Add a note that skipping or changing plans is always fine.'], reason: n => `It offers ${n[0]} small ideas for making memories when the family is ready.`, outdoor: 1, tech: -2 },
  { key: 'memory-keepsake', family: 'sentimental', title: 'A keepsake of “{memory}”', for: ['memory'], price: [0, 1800], sustainable: 'Make a drawing or note using materials already on hand.', diy: true, steps: ['Choose one detail from the memory to represent.', 'Draw, write or assemble it with materials at home.', 'Add the date and a short note about why it stayed with you.'], reason: n => `It refers directly to “{memory}”, a moment you shared with ${n[0]}.`, outdoor: 0, tech: -2 },
  { key: 'general-note', family: 'handmade', title: 'A tiny “things I notice” booklet', for: ['general'], price: [0, 1000], sustainable: 'Use scrap paper and a reused cover.', diy: true, steps: ['Fold a few sheets into a small booklet.', 'Write three specific things you appreciate about them.', 'Add a small drawing or a shared in-joke.'], reason: n => `It turns details you notice about ${n[0]} into a personal handmade gift.`, outdoor: 0, tech: -2 },
];

const normal = (s: string) => s.toLocaleLowerCase().normalize('NFKD').replace(/[’']/g, '').replace(/[^a-z0-9£ ]/g, ' ').replace(/\s+/g, ' ').trim();
const contains = (text: string, terms: string[]) => terms.some(term => new RegExp(`(^|\\b)${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es)?\\b`, 'i').test(text));
const interestLexicon: Array<[string, string[]]> = [
  ['hiking', ['hiker', 'hiking', 'hike', 'trail', 'walking', 'outdoors']], ['pottery', ['pottery', 'ceramics', 'clay']],
  ['gardening', ['gardening', 'garden', 'plants', 'growing']], ['cooking', ['cooking', 'cook', 'baking', 'baker']],
  ['reading', ['reading', 'books', 'book']], ['music', ['music', 'guitar', 'singing']], ['cycling', ['cycling', 'biking', 'bike']],
  ['art', ['painting', 'drawing', 'sketching', 'art']], ['gaming', ['gaming', 'games', 'game']], ['birdwatching', ['birdwatching', 'birds']],
];
const eventLexicon: Array<[string, string[]]> = [['new-baby', ['new dad', 'new father', 'new parent', 'new baby', 'became a dad', 'became a parent', 'baby']]];

/** Parse explicit fields and free text into stable, human-readable cues. */
export function parseProfile(profile: PersonProfile): Cue[] {
  const text = normal([profile.description, profile.relationship, profile.occasion, ...profile.interests, ...profile.traits, ...profile.lifeEvents].join(' '));
  const cues: Cue[] = [];
  for (const [key, words] of interestLexicon) if (contains(text, words)) cues.push({ key, label: key === 'hiking' ? 'hiking' : key, kind: 'interest' });
  for (const [key, words] of eventLexicon) if (contains(text, words)) cues.push({ key, label: key === 'new-baby' ? 'new baby / new parent' : key, kind: 'event' });
  for (const value of [...profile.interests, ...profile.traits, ...profile.lifeEvents]) {
    const label = value.trim(); if (!label) continue;
    const key = normal(label).replace(/ /g, '-');
    if (!cues.some(c => c.key === key || normal(c.label) === normal(label))) cues.push({ key, label, kind: profile.lifeEvents.includes(value) ? 'event' : profile.interests.includes(value) ? 'interest' : 'trait' });
  }
  if (profile.memory.trim()) cues.push({ key: 'memory', label: `shared memory: ${profile.memory.trim()}`, kind: 'memory' });
  if (profile.occasion.trim()) cues.push({ key: 'occasion', label: profile.occasion.trim(), kind: 'occasion' });
  return cues;
}

function displayName(profile: PersonProfile): string {
  const raw = profile.relationship.trim() || 'them';
  return /^(a|an|the)\s/i.test(raw) ? raw : `your ${raw}`;
}

function matchesConcept(concept: Concept, cues: Cue[]): Cue[] {
  const matched = cues.filter(c => concept.for.includes(c.key));
  if (concept.for.includes('general') && !matched.length) return cues.filter(c => c.kind !== 'occasion').slice(0, 1);
  return matched;
}

/** Create, rank and refine personal ideas deterministically from the built-in catalogue. */
export function generateIdeas(profile: PersonProfile, refinement: Refinement): GiftIdea[] {
  const cues = parseProfile(profile);
  const interests = cues.filter(c => c.kind === 'interest');
  const memory = cues.some(c => c.kind === 'memory');
  const selected = refinement.families.length ? new Set(refinement.families) : undefined;
  const text = normal(refinement.tweak);
  const wantsOutdoors = /outdoors?|outside|nature|trail|hiking/.test(text);
  const lessTech = /less tech|no tech|avoid tech/.test(text);
  const moreTech = /more tech|gadgets?/.test(text);
  const supportedInterestKeys = new Set(concepts.flatMap(c => c.for));
  const unknownInterests = interests.filter(c => !supportedInterestKeys.has(c.key));
  const adapted: Concept[] = unknownInterests.flatMap((cue, index) => {
    const make = (suffix: string, family: GiftFamily, title: string, reason: string, steps: string[]): Concept => ({
      key: `adapt-${index}-${suffix}`, family, title, for: [cue.key], price: [0, 1600], sustainable: 'Use or reuse supplies already at home.', diy: true, steps, reason: () => reason,
    });
    const about = `their interest in ${cue.label}`;
    return [
      make('practical', 'practical', `${cue.label} day kit from home`, `It gives ${about} a useful, personal boost for ${displayName(profile)}.`, ['Ask which part of the hobby they are enjoying lately.', 'Gather one useful item or make a small organizer from things at home.', 'Add a note offering to join them or lend a hand.']),
      make('experience', 'experience', `A shared ${cue.label} session`, `It makes time for ${displayName(profile)} to enjoy ${cue.label} with you.`, ['Let them choose a beginner-friendly activity connected to this interest.', 'Set aside an unhurried time to do it together.', 'Bring supplies you already have where possible.']),
      make('handmade', 'handmade', `A made-for-them ${cue.label} prompt deck`, `It turns ${about} into a playful handmade gift for ${displayName(profile)}.`, ['Cut a few cards from scrap paper.', `Write a small prompt or challenge about ${cue.label} on each.`, 'Bundle them with reused string or an envelope.']),
      make('sentimental', 'sentimental', `A keepsake of their ${cue.label} story`, `It preserves a specific story from ${displayName(profile)}’s ${cue.label} interest.`, [`Ask them about a favourite moment connected to ${cue.label}.`, 'Draw or write down one detail from the story.', 'Add the date and why you remember hearing it.']),
      make('next', 'next-step', `Their next small ${cue.label} milestone`, `It encourages ${displayName(profile)}’s next step with ${cue.label}, based on what they already enjoy.`, [`Ask what they would like to try next with ${cue.label}.`, 'Break it into one small, achievable first step.', 'Offer a date to help or cheer them on.']),
    ];
  });
  const result: Array<{ idea: GiftIdea; score: number; sequence: number }> = [];
  [...concepts, ...adapted].forEach((concept, sequence) => {
    const matched = matchesConcept(concept, cues);
    if (concept.for.includes('memory') && !memory) return;
    if (concept.for.includes('general') && interests.length) return;
    if (!matched.length && !concept.for.includes('general')) return;
    for (const contextualCue of cues.filter(c => c.kind === 'trait' || c.kind === 'occasion')) {
      if (!matched.some(c => c.key === contextualCue.key)) matched.push(contextualCue);
    }
    // Unknown interests still receive fully tailored ideas in every family.
    const authoredCue = matched.find(c => c.kind === 'interest' && !interestLexicon.some(([key]) => key === c.key));
    let title = concept.title;
    let reason = concept.reason([displayName(profile)]);
    let family = concept.family;
    let steps = concept.steps;
    let sustainable = concept.sustainable;
    let price = concept.price;
    if (authoredCue) {
      title = title.replace(/trail|hiking/gi, authoredCue.label);
      reason = `It adapts ${concept.family === 'experience' ? 'a shared outing' : 'a personal idea'} around ${displayName(profile)}’s interest in ${authoredCue.label}.`;
    }
    if (concept.for.includes('memory')) reason = reason.replaceAll('{memory}', profile.memory.trim());
    if (matched.some(c => c.kind === 'trait')) reason += ` It also suits their ${matched.find(c => c.kind === 'trait')!.label} side.`;
    if (matched.some(c => c.kind === 'occasion')) reason += ` It fits the ${matched.find(c => c.kind === 'occasion')!.label} occasion.`;
    if (matched.length >= 2 && concept.for.length >= 2) reason = reason.replace(/It /, 'It brings both details together: ');
    const budget = Math.max(0, profile.maximumBudgetPence);
    if (price[0] > budget) return;
    price = [price[0], Math.min(price[1], budget)];
    const [minFilter, maxFilter] = [refinement.minimumPricePence, refinement.maximumPricePence];
    if (maxFilter !== undefined && price[0] > maxFilter) return;
    if (minFilter !== undefined && price[1] < minFilter) return;
    if (selected && !selected.has(family)) return;
    if (refinement.sustainableOnly && !sustainable) return;
    if (refinement.noShoppingNeeded && !concept.diy) return;
    if (profile.exclusions.some(exclusion => exclusion.trim() && (normal(title).includes(normal(exclusion)) || normal(reason).includes(normal(exclusion))))) return;
    const cueLabels = matched.map(c => c.label);
    const score = matched.length * 10 + (concept.for.length > 1 && matched.length > 1 ? 12 : 0) + (concept.for.includes('memory') ? 30 : 0) + (wantsOutdoors ? (concept.outdoor ?? 0) * 3 : 0) + (lessTech ? (concept.tech ?? 0) * -2 : 0) + (moreTech ? (concept.tech ?? 0) * 2 : 0);
    const idea: GiftIdea = {
      id: concept.key, conceptId: concept.key, title, family, matchedCues: cueLabels,
      reason, minimumPricePence: price[0], maximumPricePence: price[1], sustainabilityBasis: sustainable,
      diyEligible: !!concept.diy, activitySteps: steps, scoreExplanations: [`Matched ${cueLabels.length} personal cue${cueLabels.length === 1 ? '' : 's'}.`, ...(concept.for.length > 1 && matched.length > 1 ? ['Combines two personal details.'] : []), ...(wantsOutdoors && (concept.outdoor ?? 0) > 0 ? ['Raised by the outdoors preference.'] : []), ...(lessTech && (concept.tech ?? 0) < 0 ? ['Lower technology fit raised by the tweak.'] : [])],
    };
    result.push({ idea, score, sequence });
  });
  result.sort((a, b) => b.score - a.score || a.sequence - b.sequence);
  const unique = new Map<string, GiftIdea>();
  for (const item of result) unique.set(normal(item.idea.title), item.idea);
  return [...unique.values()];
}

export { type GiftFamily, type GiftIdea, type PersonProfile, type Refinement };
