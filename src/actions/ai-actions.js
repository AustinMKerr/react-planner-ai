import { APPLY_AI_OPS } from '../constants';

/**
 * Apply a batch of AI-produced edit operations.
 *
 * One dispatch per prompt, deliberately: the reducer pushes history exactly
 * once, so the whole batch collapses into a single undo step no matter how many
 * operations it contained.
 *
 * @param {Array}  ops     validated edit operations
 * @param {Object} [options] { mode: 'atomic' | 'best_effort', layerID, maxOps }
 */
export function applyAIOps(ops, options = {}) {
  return {
    type: APPLY_AI_OPS,
    ops,
    mode: options.mode,
    layerID: options.layerID,
    maxOps: options.maxOps
  };
}
