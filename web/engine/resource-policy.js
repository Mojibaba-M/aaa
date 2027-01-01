// Adaptive CPU pacing for Puzzle140's dedicated Kangaroo Worker.
// Batch sizing targets a short active slice, then yields for the profile's idle delay.
// Target times are scheduling goals, not guaranteed CPU percentages.

export const RESOURCE_PROFILES = Object.freeze({
  low: Object.freeze({
    label: 'Low',
    targetSliceMs: 3,
    idleDelayMs: 120,
    initialBatchJumps: 64,
    minBatchJumps: 32,
    maxBatchJumps: 1024
  }),
  balanced: Object.freeze({
    label: 'Balanced',
    targetSliceMs: 6,
    idleDelayMs: 35,
    initialBatchJumps: 128,
    minBatchJumps: 32,
    maxBatchJumps: 2048
  }),
  maximum: Object.freeze({
    label: 'Maximum',
    targetSliceMs: 8,
    idleDelayMs: 0,
    initialBatchJumps: 256,
    minBatchJumps: 64,
    maxBatchJumps: 4096
  })
});

export function normalizeResourceProfile(value) {
  return Object.prototype.hasOwnProperty.call(RESOURCE_PROFILES, value)
    ? value
    : 'balanced';
}

export function nextBatchSize(currentBatch, elapsedMs, profileValue) {
  const profileName = normalizeResourceProfile(profileValue);
  const profile = RESOURCE_PROFILES[profileName];
  const current = Number.isInteger(currentBatch) && currentBatch > 0
    ? currentBatch
    : profile.initialBatchJumps;
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0
    ? elapsedMs
    : 0.05;

  // Limit each adjustment to 2x in either direction to avoid oscillation.
  const rawScale = profile.targetSliceMs / elapsed;
  const scale = Math.max(0.5, Math.min(2, rawScale));
  const next = Math.round(current * scale);
  return Math.max(profile.minBatchJumps, Math.min(profile.maxBatchJumps, next));
}
