/**
 * In memory, for one hand-over: onboarding's "Set up sync" adds the child, which swaps the route guard to the tabs,
 * so onboarding can't navigate on its own; Home opens the Sync screen when it mounts.
 */
export const afterOnboarding = { openSync: false };
