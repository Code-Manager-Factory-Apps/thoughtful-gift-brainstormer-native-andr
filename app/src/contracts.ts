/** Shared frontend contracts. Prices are integer GBP pence, never live quotes. */
export type GiftFamily = 'practical' | 'experience' | 'handmade' | 'sentimental' | 'next-step';

export interface PersonProfile {
  id: string;
  description: string;
  relationship: string;
  interests: string[];
  traits: string[];
  lifeEvents: string[];
  memory: string;
  exclusions: string[];
  occasion: string;
  maximumBudgetPence: number;
}

export interface Refinement {
  minimumPricePence?: number;
  maximumPricePence?: number;
  families: GiftFamily[];
  sustainableOnly: boolean;
  noShoppingNeeded: boolean;
  tweak: string;
}

export interface GiftIdea {
  id: string;
  conceptId: string;
  title: string;
  family: GiftFamily;
  matchedCues: string[];
  reason: string;
  minimumPricePence: number;
  maximumPricePence: number;
  sustainabilityBasis?: string;
  diyEligible: boolean;
  activitySteps?: string[];
  scoreExplanations: string[];
}

export interface ShortlistEntry {
  idea: GiftIdea;
  personalNote: string;
  savedAt: string;
}

export interface BoardSnapshot {
  profile: PersonProfile;
  refinement: Refinement;
  ideas: GiftIdea[];
  shortlist: ShortlistEntry[];
  updatedAt: string;
}

export interface StorageAdapter {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  subscribe(listener: (key: string) => void): () => void;
}

export interface NativeGateway {
  readonly available: boolean;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

export interface PlatformPorts {
  readonly native: NativeGateway;
  readonly storage: StorageAdapter;
  shareText(title: string, text: string): Promise<'shared' | 'copied' | 'cancelled'>;
}

export type RouteId = 'discover' | 'shortlist' | 'about';

export interface AppActions {
  navigate(route: RouteId): void;
  announce(message: string): void;
}
