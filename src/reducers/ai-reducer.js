import { history } from '../utils/export';
import { applyOps } from '../ai/apply-ops';
import { APPLY_AI_OPS } from '../constants';

export default function (state, action) {
  switch (action.type) {
    case APPLY_AI_OPS: {
      // A single history push for the whole batch: one prompt, one undo.
      const withHistory = state.merge({
        sceneHistory: history.historyPush(state.sceneHistory, state.scene)
      });

      const { state: next, ok } = applyOps(withHistory, action.ops, {
        mode: action.mode,
        layerID: action.layerID,
        maxOps: action.maxOps
      });

      // Nothing changed (an atomic batch that rolled back): drop the history
      // entry too, so the user is not left with an undo that does nothing.
      if (!ok && next === withHistory) return state;

      return next;
    }

    default:
      return state;
  }
}
