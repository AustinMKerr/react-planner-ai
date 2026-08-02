import React, { Component } from 'react';
import PropTypes from 'prop-types';

import * as SharedStyle from '../../shared-style';
import AIMessage from './ai-message';
import { buildDigest } from '../../ai/digest';
import { applyOps } from '../../ai/apply-ops';
import { requestEdit } from '../../ai/client';

/**
 * The AI chat drawer.
 *
 * Conversation state lives here in component state, not in the planner's redux
 * State: chat history has no business in the undo stack or in the localStorage
 * autosave, both of which serialise the scene.
 *
 * Per-operation results are produced by running `applyOps` locally as a dry run
 * before dispatching. `applyOps` is pure, so the same input yields the same
 * results the reducer will produce — and the dry run doubles as the preview for
 * batches big enough to warrant confirmation.
 */

const CONFIRM_THRESHOLD = 3;
const DESTRUCTIVE = /^(delete|delete_room)$/;
const HISTORY_TURNS = 8;

/*
 * Words that can only mean "the thing I am pointing at". Deliberately excludes
 * "it", which is usually anaphoric ("move it to the corner" right after
 * creating a room) rather than deictic, and is far too common to block on.
 */
const DEICTIC = /\b(this|that|these|those|here|there)\b/i;

const STYLE_PANEL = {
  display: 'flex',
  flexDirection: 'column',
  backgroundColor: SharedStyle.PRIMARY_COLOR.main,
  borderLeft: '1px solid #222',
  position: 'relative'
};

const STYLE_HEADER = {
  padding: '8px 12px',
  fontSize: '11px',
  textTransform: 'uppercase',
  letterSpacing: '0.5px',
  color: SharedStyle.PRIMARY_COLOR.text_alt,
  backgroundColor: SharedStyle.PRIMARY_COLOR.alt,
  borderBottom: '1px solid #222',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flex: '0 0 auto'
};

const STYLE_LOG = {
  flex: '1 1 auto',
  overflowY: 'auto',
  overflowX: 'hidden',
  padding: '10px'
};

const STYLE_COMPOSER = {
  flex: '0 0 auto',
  borderTop: '1px solid #222',
  padding: '8px',
  backgroundColor: SharedStyle.PRIMARY_COLOR.alt
};

const STYLE_TEXTAREA = {
  width: '100%',
  boxSizing: 'border-box',
  minHeight: '54px',
  resize: 'vertical',
  fontSize: '12px',
  fontFamily: 'inherit',
  padding: '6px 8px',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.PRIMARY_COLOR.input,
  border: '1px solid #555',
  borderRadius: '3px'
};

const STYLE_SEND = {
  marginTop: '6px',
  width: '100%',
  padding: '7px',
  fontSize: '12px',
  cursor: 'pointer',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.SECONDARY_COLOR.alt,
  border: 'none',
  borderRadius: '3px'
};

const STYLE_CHIP = {
  display: 'inline-block',
  padding: '2px 7px',
  marginBottom: '6px',
  fontSize: '10.5px',
  borderRadius: '10px',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.SECONDARY_COLOR.alt
};

const STYLE_HANDLE = {
  position: 'absolute',
  left: 0,
  top: 0,
  bottom: 0,
  width: '5px',
  cursor: 'col-resize',
  zIndex: 2
};

const STYLE_EMPTY = {
  fontSize: '12px',
  lineHeight: '1.6',
  color: SharedStyle.PRIMARY_COLOR.text_alt,
  opacity: 0.7
};

const EXAMPLES = [
  'move this bedroom to the other corner',
  'add a desk against the north wall',
  'put a window in the north wall',
  'make the kitchen 2 metres wider'
];

export default class AIPanel extends Component {

  constructor(props, context) {
    super(props, context);
    this.state = {
      messages: [],
      draft: '',
      busy: false,
      pending: null
    };
    this.logRef = null;
    this.onStartResize = this.onStartResize.bind(this);
    this.onResize = this.onResize.bind(this);
    this.onStopResize = this.onStopResize.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.send = this.send.bind(this);
  }

  componentDidUpdate(prevProps, prevState) {
    if (prevState.messages !== this.state.messages && this.logRef) {
      this.logRef.scrollTop = this.logRef.scrollHeight;
    }
  }

  componentWillUnmount() {
    this.onStopResize();
  }

  /* --- resizing ------------------------------------------------------ */

  onStartResize(event) {
    event.preventDefault();
    this.resizeStartX = event.clientX;
    this.resizeStartW = this.props.width;
    document.addEventListener('mousemove', this.onResize);
    document.addEventListener('mouseup', this.onStopResize);
  }

  onResize(event) {
    // The panel is docked on the right, so dragging left widens it.
    const delta = this.resizeStartX - event.clientX;
    this.props.onResize(this.resizeStartW + delta);
  }

  onStopResize() {
    document.removeEventListener('mousemove', this.onResize);
    document.removeEventListener('mouseup', this.onStopResize);
  }

  /* --- conversation --------------------------------------------------- */

  push(message) {
    this.setState(prev => ({ messages: prev.messages.concat(message) }));
  }

  currentSelectionLabel() {
    const { state } = this.props;
    const layerID = state.getIn(['scene', 'selectedLayer']);
    const layer = state.getIn(['scene', 'layers', layerID]);
    if (!layer) return null;

    const selected = layer.selected;
    const areaID = selected.areas.first();
    if (areaID) {
      const area = layer.areas.get(areaID);
      return area ? (area.name || 'a room') : null;
    }
    const itemID = selected.items.first();
    if (itemID) {
      const item = layer.items.get(itemID);
      return item ? (item.name || item.type) : null;
    }
    if (selected.lines.first()) return 'a wall';
    if (selected.holes.first()) return 'an opening';
    return null;
  }

  onKeyDown(event) {
    // Enter sends, Shift+Enter makes a new line. Keystrokes must not reach the
    // planner's keyboard plugin, or typing "z" would trigger undo.
    event.stopPropagation();
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.send();
    }
  }

  /** Turn a response into results without touching the plan. */
  dryRun(ops) {
    const { state } = this.props;
    try {
      return applyOps(state, ops, { mode: 'atomic' });
    } catch (e) {
      return { ok: false, results: [{ status: 'error', message: e.message }], carried: [] };
    }
  }

  commit(ops, message, dry) {
    this.props.aiActions.applyAIOps(ops, { mode: 'atomic' });
    this.push({
      role: 'assistant',
      text: message,
      results: dry.results,
      carried: dry.carried,
      applied: true
    });
  }

  send() {
    const prompt = this.state.draft.trim();
    if (!prompt || this.state.busy) return;

    const { state } = this.props;
    const selectionLabel = this.currentSelectionLabel();

    // Cheap client-side guard: "move this over there" as an opening line, with
    // nothing selected, is unanswerable — asking here is instant and free.
    // Once there is conversation history the referent may well be in it, so the
    // model gets to try rather than being second-guessed.
    if (DEICTIC.test(prompt) && !selectionLabel && this.state.messages.length === 0) {
      this.push({ role: 'user', text: prompt });
      this.push({
        role: 'assistant',
        error: true,
        text:
          'Which one do you mean? Select a room or an item in the plan first, ' +
          'or name it — for example "move the bedroom to the north-west corner".'
      });
      this.setState({ draft: '' });
      return;
    }

    const digest = buildDigest(state);
    const history = this.state.messages
      .slice(-HISTORY_TURNS)
      .map(m => ({ role: m.role === 'user' ? 'user' : 'model', text: m.text }));

    this.push({ role: 'user', text: prompt });
    this.setState({ draft: '', busy: true, pending: null });

    requestEdit({ prompt, digest, history })
      .then(response => {
        const ops = response.ops || [];
        const text = response.message || (ops.length ? 'Done.' : 'No changes were needed.');

        if (!ops.length) {
          this.push({
            role: 'assistant',
            text,
            results: (response.rejected || []).map(e => ({ status: 'error', message: e.message }))
          });
          this.setState({ busy: false });
          return;
        }

        const dry = this.dryRun(ops);

        if (!dry.ok) {
          this.push({ role: 'assistant', error: true, text, results: dry.results });
          this.setState({ busy: false });
          return;
        }

        const destructive = ops.some(op => DESTRUCTIVE.test(op.op));
        if (ops.length > CONFIRM_THRESHOLD || destructive) {
          // Big or destructive batches get a look before they land.
          this.push({ role: 'assistant', text, results: dry.results, awaitingConfirm: true });
          this.setState({ busy: false, pending: { ops, text, dry } });
          return;
        }

        this.commit(ops, text, dry);
        this.setState({ busy: false });
      })
      .catch(err => {
        this.push({
          role: 'assistant',
          error: true,
          text: err && err.message ? err.message : 'Something went wrong.'
        });
        this.setState({ busy: false });
      });
  }

  confirmPending() {
    const pending = this.state.pending;
    if (!pending) return;
    // The plan may have changed while the confirmation sat there, so re-run.
    const dry = this.dryRun(pending.ops);
    if (!dry.ok) {
      this.push({
        role: 'assistant',
        error: true,
        text: 'The plan changed since this was proposed, so it no longer applies cleanly.',
        results: dry.results
      });
      this.setState({ pending: null });
      return;
    }
    this.setState(prev => ({
      pending: null,
      messages: prev.messages.map(m => (m.awaitingConfirm ? { ...m, awaitingConfirm: false } : m))
    }));
    this.commit(pending.ops, 'Applied.', dry);
  }

  discardPending() {
    this.setState(prev => ({
      pending: null,
      messages: prev.messages
        .map(m => (m.awaitingConfirm ? { ...m, awaitingConfirm: false } : m))
        .concat({ role: 'assistant', text: 'Discarded — nothing was changed.' })
    }));
  }

  renderEmpty() {
    return (
      <div style={STYLE_EMPTY}>
        <p style={{ marginTop: 0 }}>
          Describe a change and it will be applied to the plan. Try:
        </p>
        <ul style={{ paddingLeft: '18px', margin: 0 }}>
          {EXAMPLES.map(e => (
            <li key={e} style={{ marginBottom: '4px' }}>
              <span
                style={{ cursor: 'pointer', textDecoration: 'underline dotted' }}
                onClick={() => this.setState({ draft: e })}
              >{e}</span>
            </li>
          ))}
        </ul>
        <p style={{ marginBottom: 0, marginTop: '12px', fontSize: '11px' }}>
          Each request is one undo step.
        </p>
      </div>
    );
  }

  render() {
    const { width, height, onClose, projectActions } = this.props;
    const { messages, draft, busy, pending } = this.state;
    const selectionLabel = this.currentSelectionLabel();

    return (
      <aside
        style={{ ...STYLE_PANEL, width, height }}
        className="ai-panel"
        onKeyDown={e => e.stopPropagation()}
        onKeyUp={e => e.stopPropagation()}
      >
        <div style={STYLE_HANDLE} onMouseDown={this.onStartResize} />

        <div style={STYLE_HEADER}>
          <span>AI Assistant</span>
          <span
            style={{ cursor: 'pointer', fontSize: '14px', lineHeight: 1 }}
            title="Close"
            onClick={onClose}
          >×</span>
        </div>

        <div style={STYLE_LOG} ref={ref => { this.logRef = ref; }}>
          {messages.length === 0 ? this.renderEmpty() : null}
          {messages.map((message, i) => (
            <AIMessage
              key={i}
              message={message}
              onUndo={message.applied ? () => projectActions.undo() : null}
            />
          ))}

          {pending ? (
            <div style={{ marginRight: '12px' }}>
              <button
                style={{ ...STYLE_SEND, marginTop: 0, width: 'auto', padding: '5px 12px' }}
                onClick={() => this.confirmPending()}
              >Apply</button>
              <button
                style={{
                  ...STYLE_SEND,
                  marginTop: 0,
                  marginLeft: '6px',
                  width: 'auto',
                  padding: '5px 12px',
                  backgroundColor: SharedStyle.PRIMARY_COLOR.input
                }}
                onClick={() => this.discardPending()}
              >Discard</button>
            </div>
          ) : null}

          {busy ? (
            <div style={{ ...STYLE_EMPTY, fontStyle: 'italic' }}>Thinking…</div>
          ) : null}
        </div>

        <div style={STYLE_COMPOSER}>
          {selectionLabel ? (
            <div style={STYLE_CHIP}>{`"this" = ${selectionLabel}`}</div>
          ) : null}
          <textarea
            style={STYLE_TEXTAREA}
            value={draft}
            placeholder="Describe a change…"
            disabled={busy}
            onChange={e => this.setState({ draft: e.target.value })}
            onKeyDown={this.onKeyDown}
          />
          <button style={STYLE_SEND} onClick={this.send} disabled={busy || !draft.trim()}>
            {busy ? 'Working…' : 'Send'}
          </button>
        </div>
      </aside>
    );
  }
}

AIPanel.propTypes = {
  state: PropTypes.object.isRequired,
  width: PropTypes.number.isRequired,
  height: PropTypes.number.isRequired,
  onClose: PropTypes.func.isRequired,
  onResize: PropTypes.func.isRequired,
  aiActions: PropTypes.object.isRequired,
  projectActions: PropTypes.object.isRequired
};
