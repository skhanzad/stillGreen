import type { PlaywrightInstall } from '../runner/playwright.ts';
import type { CompareContext } from './engine.ts';

export interface ReplaySettings {
  configRel: string;
  install: PlaywrightInstall;
  project: string | null;
  stopped: string | null;
}

/** Opt-in mock dependency replay (filled in with containment in the next step). */
export async function runMockExperiments(context: CompareContext, settings: ReplaySettings): Promise<void> {
  void settings;
  context.builder.checks.mocks = { state: 'incomplete', reason: 'Mock replay is not available in this build.' };
}
