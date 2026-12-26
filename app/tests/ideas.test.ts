import assert from 'node:assert/strict';
import test from 'node:test';
import { generateIdeas, parseProfile, type PersonProfile, type Refinement } from '../src/ideas/index.ts';

const profile = (overrides: Partial<PersonProfile> = {}): PersonProfile => ({
  id: 'fixture', description: 'A hiker who just became a new dad', relationship: 'friend', interests: [], traits: [],
  lifeEvents: [], memory: '', exclusions: [], occasion: 'new baby', maximumBudgetPence: 6000, ...overrides,
});
const refine = (overrides: Partial<Refinement> = {}): Refinement => ({
  families: [], sustainableOnly: false, noShoppingNeeded: false, tweak: '', ...overrides,
});

test('new dad hiker budget yields varied, specific ideas including a joint match', () => {
  const ideas = generateIdeas(profile(), refine());
  assert.ok(ideas.length >= 12, `got ${ideas.length}`);
  assert.equal(new Set(ideas.map(i => i.conceptId)).size, ideas.length);
  assert.equal(new Set(ideas.map(i => i.family)).size, 5);
  assert.ok(ideas.some(i => i.matchedCues.some(c => /hik/i.test(c)) && i.matchedCues.some(c => /baby|parent/i.test(c))));
  for (const idea of ideas) {
    assert.ok(idea.matchedCues.length > 0);
    assert.ok(idea.reason.length > 20);
    assert.ok(idea.maximumPricePence <= 6000);
    assert.ok(idea.family);
  }
  assert.ok(ideas.some(i => i.activitySteps?.length));
});

test('description, traits, an unfamiliar hobby and occasion produce visible matching cues', () => {
  const parsed = parseProfile(profile({ description: 'A curious pottery fan', interests: ['pottery'], traits: ['curious'] }));
  assert.ok(parsed.some(c => c.key === 'pottery'));
  const ideas = generateIdeas(profile({ description: 'A curious pottery fan', interests: ['pottery'], traits: ['curious'] }), refine());
  assert.ok(ideas.length >= 5);
  assert.ok(ideas.filter(i => i.matchedCues.includes('pottery')).every(i => i.title.toLowerCase().includes('pottery') || i.reason.toLowerCase().includes('pottery')));
  assert.ok(ideas.some(i => i.matchedCues.includes('curious') && i.reason.includes('curious')));
});

test('memory ideas quote the memory and exclusions remove matching concepts', () => {
  const withMemory = profile({ memory: 'getting lost by the red bridge' });
  const ideas = generateIdeas(withMemory, refine());
  assert.ok(ideas.some(i => i.reason.includes('getting lost by the red bridge')));
  assert.ok(ideas.every(i => i.matchedCues.length));
  const excluded = generateIdeas(profile({ exclusions: ['carrier'] }), refine());
  assert.ok(!excluded.some(i => /carrier/i.test(i.title)));
});

test('budget, sustainability, DIY and family filters narrow the catalogue', () => {
  const all = generateIdeas(profile(), refine());
  const cheaper = generateIdeas(profile(), refine({ maximumPricePence: 1500 }));
  const sustainable = generateIdeas(profile(), refine({ sustainableOnly: true }));
  const diy = generateIdeas(profile(), refine({ noShoppingNeeded: true }));
  const experiences = generateIdeas(profile(), refine({ families: ['experience'] }));
  assert.ok(cheaper.length < all.length && cheaper.every(i => i.minimumPricePence <= 1500));
  assert.ok(sustainable.length < all.length && sustainable.every(i => i.sustainabilityBasis));
  assert.ok(diy.length < all.length && diy.every(i => i.diyEligible));
  assert.ok(experiences.length > 0 && experiences.every(i => i.family === 'experience'));
});

test('outdoors tweak promotes outdoor matches while preserving deterministic order', () => {
  const p = profile({ interests: ['hiking', 'pottery'] });
  const plain = generateIdeas(p, refine());
  const outdoors = generateIdeas(p, refine({ tweak: 'more outdoors, less tech' }));
  assert.deepEqual(outdoors, generateIdeas(p, refine({ tweak: 'more outdoors, less tech' })));
  assert.notDeepEqual(outdoors.map(i => i.id), plain.map(i => i.id));
  assert.ok(outdoors[0].scoreExplanations.some(e => /outdoors/i.test(e)));
});
