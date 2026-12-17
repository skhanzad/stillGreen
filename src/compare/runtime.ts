import type { RuntimeStage } from './engine.ts';

/** A/B/C verification and mock replay (replaced in the runtime task). */
export const compareRuntime: RuntimeStage = async ({ builder }) => {
  builder.checks.original = { state: 'incomplete', reason: 'A/B/C verification is not available in this build.' };
};
