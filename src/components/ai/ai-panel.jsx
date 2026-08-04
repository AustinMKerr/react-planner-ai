import React, { Component } from 'react';
import PropTypes from 'prop-types';

import * as SharedStyle from '../../shared-style';
import AIMessage from './ai-message';
import PlanBuilder from './plan-builder';
import { buildDigest, buildCatalogSummary, visibleRect } from '../../ai/digest';
import { applyOps } from '../../ai/apply-ops';
import { traceToOps } from '../../ai/trace';
import { looksLikeGeneration } from '../../ai/intent';
import { describeProgram } from '../../ai/program';
import { requestEdit, requestTrace, readImageFile } from '../../ai/client';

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

// Tracing a real floorplan legitimately needs far more operations than a chat
// turn. The chat path keeps its own much lower cap.
const TRACE_MAX_OPS = 500;

/*
 * Words that can mean "the thing I am pointing at". Excludes "it", which is
 * usually anaphoric ("move it to the corner" right after creating a room)
 * rather than deictic, and far too common to block on.
 *
 * Only consulted for SHORT prompts. "Move this over there" is unanswerable with
 * nothing selected; "This is modern and minimalist, I need one floor with four
 * units…" is a design brief that merely happens to start with "This", and
 * blocking it was worse than useless.
 */
const DEICTIC = /\b(this|that|these|those|here|there)\b/i;
const DEICTIC_MAX_WORDS = 10;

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

const STYLE_TABS = {
  display: 'flex',
  flex: '0 0 auto',
  borderBottom: '1px solid #222',
  backgroundColor: SharedStyle.PRIMARY_COLOR.alt
};

const styleTab = active => ({
  flex: '1 1 0',
  padding: '7px 4px',
  fontSize: '11.5px',
  textAlign: 'center',
  cursor: 'pointer',
  color: active ? SharedStyle.COLORS.white : SharedStyle.PRIMARY_COLOR.text_alt,
  backgroundColor: active ? SharedStyle.PRIMARY_COLOR.main : 'transparent',
  borderBottom: active ? `2px solid ${SharedStyle.SECONDARY_COLOR.alt}` : '2px solid transparent'
});

const EXAMPLES = [
  'four 1500 sqft units, one per corner, 3 beds and 2 baths each, central lift core',
  'move this bedroom to the other corner',
  'add a desk against the north wall',
  'put a window in the north wall',
  'make the kitchen 2 metres wider'
];

export default class AIPanel extends Component {

  constructor(props, context) {
    super(props, context);
    this.state = {
      /*
       * Two panes, because they are two jobs. `chat` changes the plan that
       * exists; `build` starts one that does not. A conversation is the right
       * shape for the first and the wrong shape for the second — a new
       * building is a dozen decisions that want to be seen at once and
       * adjusted one at a time, not recited in a sentence.
       */
      tab: 'chat',
      builderBrief: '',
      builderAutoRead: false,
      builderKey: 0,

      messages: [],
      draft: '',
      busy: false,
      pending: null,
      // A trace whose scale could not be read waits here for a width, so the
      // description can be re-converted without another vision call.
      awaitingScale: null,
      scaleDraft: ''
    };
    this.logRef = null;
    this.fileRef = null;
    this.onBuilderDraw = this.onBuilderDraw.bind(this);
    this.onPickImage = this.onPickImage.bind(this);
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

  commit(ops, message, dry, options = {}) {
    this.props.aiActions.applyAIOps(ops, {
      mode: options.mode || 'atomic',
      maxOps: options.maxOps
    });
    this.push({
      role: 'assistant',
      text: message,
      // A trace produces hundreds of lines; showing every one buries the point.
      results: dry.results.length > 12
        ? dry.results.filter(r => r.status !== 'ok').slice(0, 8)
        : dry.results,
      carried: dry.carried,
      applied: true
    });
  }

  /* --- blueprint tracing ---------------------------------------------- */

  /** Where a traced plan should land: the top-left of what the user is looking at. */
  traceOrigin() {
    const view = visibleRect(this.props.state);
    if (!view) return { x: 100, y: 100 };
    const inset = Math.min((view.maxX - view.minX) * 0.08, 100);
    return { x: view.minX + inset, y: view.minY + inset };
  }

  catalogTypeSets() {
    const catalog = buildCatalogSummary(this.props.state.get('catalog'));
    return {
      items: new Set((catalog.items || []).map(i => i.type)),
      openings: new Set((catalog.openings || []).map(o => o.type))
    };
  }

  /** Convert a description into ops and either apply or ask for a scale. */
  convertTrace(description, overallWidthCm) {
    const result = traceToOps(description, {
      origin: this.traceOrigin(),
      catalogTypes: this.catalogTypeSets(),
      overallWidthCm
    });

    if (!result.ok && result.needsScale) {
      this.push({
        role: 'assistant',
        text:
          `${description.message || ''} ${result.reason} ` +
          'How wide is the whole plan, roughly? Give me metres and I will scale it.'.trim()
      });
      this.setState({ busy: false, awaitingScale: { description }, scaleDraft: '' });
      return;
    }

    if (!result.ok) {
      this.push({ role: 'assistant', error: true, text: result.reason });
      this.setState({ busy: false, awaitingScale: null });
      return;
    }

    const dry = (() => {
      try {
        return applyOps(this.props.state, result.ops, {
          mode: 'best_effort', maxOps: TRACE_MAX_OPS
        });
      } catch (e) {
        return { ok: false, results: [{ status: 'error', message: e.message }], carried: [] };
      }
    })();

    const applied = dry.results.filter(r => r.status === 'ok').length;
    if (!applied) {
      this.push({
        role: 'assistant',
        error: true,
        text: 'I read the plan but none of it could be drawn.',
        results: dry.results.slice(0, 8)
      });
      this.setState({ busy: false, awaitingScale: null });
      return;
    }

    const roomCount = result.ops.filter(o => o.op === 'create_room').length;
    const detail = [
      `${roomCount} room${roomCount === 1 ? '' : 's'}`,
      `${result.ops.filter(o => o.op === 'add_opening').length} doors/windows`,
      `${result.ops.filter(o => o.op === 'add_item').length} items`
    ].join(', ');

    const scaleNote = result.scale.note
      ? ` Scale: ${result.scale.note}`
      : ` Scale from ${result.scale.source}.`;

    // Always confirm a trace — it is a big change, and the scale may be wrong
    // in a way only the user can see.
    this.push({
      role: 'assistant',
      text:
        `${description.message || 'Traced the plan.'} I can draw ${detail}.${scaleNote}` +
        (description.confidence === 'low'
          ? ' Confidence is low on this image, so check it carefully.'
          : ''),
      results: dry.results.filter(r => r.status !== 'ok').slice(0, 8),
      warnings: result.warnings,
      awaitingConfirm: true
    });

    this.setState({
      busy: false,
      awaitingScale: null,
      pending: {
        ops: result.ops,
        text: 'Traced the floorplan.',
        dry,
        maxOps: TRACE_MAX_OPS,
        mode: 'best_effort'
      }
    });
  }

  onPickImage(event) {
    const file = event.target.files && event.target.files[0];
    // Reset so picking the same file twice still fires a change event.
    event.target.value = '';
    if (!file) return;

    this.push({ role: 'user', text: `📐 Trace this floorplan: ${file.name}` });
    this.setState({ busy: true, pending: null, awaitingScale: null });

    readImageFile(file)
      .then(({ image, imageWidth, imageHeight }) =>
        requestTrace({
          image,
          imageWidth,
          imageHeight,
          catalog: buildCatalogSummary(this.props.state.get('catalog')),
          hint: this.state.draft.trim() || undefined
        })
      )
      .then(response => {
        const description = response.description || {};
        if (!description.rooms || !description.rooms.length) {
          this.push({
            role: 'assistant',
            error: true,
            text: description.message || 'I could not find a floorplan in that image.'
          });
          this.setState({ busy: false });
          return;
        }
        this.setState({ draft: '' });
        this.convertTrace(description);
      })
      .catch(err => {
        this.push({
          role: 'assistant',
          error: true,
          text: err && err.message ? err.message : 'Could not read that image.'
        });
        this.setState({ busy: false });
      });
  }

  submitScale() {
    const metres = parseFloat(this.state.scaleDraft);
    if (!isFinite(metres) || metres <= 0) return;
    const pending = this.state.awaitingScale;
    if (!pending) return;

    this.push({ role: 'user', text: `${metres} m wide` });
    this.setState({ busy: true, scaleDraft: '' });
    // No second model call — the description is still in hand.
    this.convertTrace(pending.description, metres * 100);
  }


  /* --- floorplan generation ------------------------------------------- */

  /**
   * Draw what the builder laid out.
   *
   * The builder has already produced and previewed the operations, so there is
   * nothing left to confirm — a second "are you sure" after a panel showing the
   * room count and footprint would only be in the way. It goes straight in as
   * one undo step, and the transcript keeps an Undo button on it.
   */
  onBuilderDraw(result, program) {
    const dry = (() => {
      try {
        return applyOps(this.props.state, result.ops, {
          mode: 'best_effort', maxOps: TRACE_MAX_OPS
        });
      } catch (e) {
        return { ok: false, results: [{ status: 'error', message: e.message }], carried: [] };
      }
    })();

    this.setState({ tab: 'chat' });

    if (!dry.results.some(r => r.status === 'ok')) {
      this.push({
        role: 'assistant',
        error: true,
        text: 'The layout came out but none of it could be drawn.',
        results: dry.results.slice(0, 8)
      });
      return;
    }

    const s = result.summary;
    const size = `${(s.footprint.width / 100).toFixed(1)}m × ${(s.footprint.height / 100).toFixed(1)}m`;

    this.push({ role: 'user', text: `🏢 ${describeProgram(program)}` });
    this.commit(
      result.ops,
      `Drew ${s.units} unit${s.units === 1 ? '' : 's'}, ${s.rooms} rooms, ${size} overall — ` +
      `${s.arrangement} arrangement, ${s.wallThickness}cm walls` +
      `${s.core ? ', with a central core' : ''}${s.furnished ? ', furnished' : ''}.`,
      dry,
      { mode: 'best_effort', maxOps: TRACE_MAX_OPS }
    );
    // Warnings are already on screen in the builder's preview, where they were
    // visible before the button was pressed. Repeating them here would be
    // reporting a decision back to the person who made it.
    this.setState({ busy: false, pending: null });
  }

  /**
   * A message in the chat box.
   *
   * Two engines sit behind this one input. Most sentences are edits against the
   * plan that already exists, but "3 bed 2 bath, 2000 sqft" is a building to be
   * built, and the edit path has no way to build one — asked directly, it used
   * to reply that it could not, which is true of that path and false of the
   * application. So the routing decision happens here, before anything is sent.
   */
  send() {
    const prompt = this.state.draft.trim();
    if (!prompt || this.state.busy) return;

    const selectionLabel = this.currentSelectionLabel();
    const building = looksLikeGeneration(prompt, { hasSelection: !!selectionLabel });

    // Cheap client-side guard: a SHORT opening line like "move this over there"
    // with nothing selected is unanswerable, so asking here is instant and free.
    // Anything longer is a real brief and goes to the model untouched, as does
    // anything once there is history to resolve the referent against.
    // A build request outranks it: "make this 3 bed 2 bath" points at nothing,
    // it describes what to build.
    const isShort = prompt.split(/\s+/).length <= DEICTIC_MAX_WORDS;
    if (!building && isShort && DEICTIC.test(prompt) && !selectionLabel && this.state.messages.length === 0) {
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

    this.push({ role: 'user', text: prompt });
    this.setState({ draft: '' });

    if (building) {
      this.openBuilder(prompt);
      return;
    }

    this.sendEdit(prompt);
  }

  /**
   * Hand a build request over to the builder, with the brief already in it.
   *
   * Not answered here, because chat is the wrong instrument for it — but not
   * refused either, which is what used to happen. The brief carries across and
   * is read straight away, so the cost of having typed it in the wrong box is
   * one glance at a different pane.
   */
  openBuilder(brief) {
    this.push({
      role: 'assistant',
      text:
        'That reads as a new plan rather than a change to this one, so I have opened it ' +
        'in New plan — every value is a field you can adjust before anything is drawn.'
    });
    this.setState(prev => ({
      tab: 'build',
      builderBrief: brief,
      builderAutoRead: true,
      // Remounts the builder, so a second brief starts from defaults rather
      // than from the last one's numbers.
      builderKey: prev.builderKey + 1
    }));
  }

  /** Merge a change into the plan that already exists. */
  sendEdit(prompt) {
    // `push` is asynchronous, so this prompt may or may not already be in
    // `messages` depending on the path in. Drop it either way — the request
    // carries it as `prompt`, and repeating it as history invites the model to
    // answer the previous turn.
    const prior = this.state.messages.slice();
    const last = prior[prior.length - 1];
    if (last && last.role === 'user' && last.text === prompt) prior.pop();

    const digest = buildDigest(this.props.state);
    const history = prior
      .slice(-HISTORY_TURNS)
      .map(m => ({ role: m.role === 'user' ? 'user' : 'model', text: m.text }));

    this.setState({ busy: true, pending: null });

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
    const dry = (() => {
      try {
        return applyOps(this.props.state, pending.ops, {
          mode: pending.mode || 'atomic',
          maxOps: pending.maxOps
        });
      } catch (e) {
        return { ok: false, results: [{ status: 'error', message: e.message }], carried: [] };
      }
    })();

    // A traced batch runs best-effort, so partial success is a success.
    const usable = pending.mode === 'best_effort'
      ? dry.results.some(r => r.status === 'ok')
      : dry.ok;

    if (!usable) {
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
    this.commit(pending.ops, pending.text || 'Applied.', dry, {
      mode: pending.mode,
      maxOps: pending.maxOps
    });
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
          Each request is one undo step. To start a building from nothing, use{' '}
          <span
            style={{ cursor: 'pointer', textDecoration: 'underline dotted' }}
            onClick={() => this.setState({ tab: 'build' })}
          >New plan</span>.
        </p>
      </div>
    );
  }

  renderChat() {
    const { projectActions } = this.props;
    const { messages, draft, busy, pending, awaitingScale, scaleDraft } = this.state;
    const selectionLabel = this.currentSelectionLabel();

    return [
      <div style={STYLE_LOG} key="log" ref={ref => { this.logRef = ref; }}>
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
      </div>,

      <div style={STYLE_COMPOSER} key="composer">
        {awaitingScale ? (
          <div style={{ marginBottom: '8px' }}>
            <div style={{ ...STYLE_CHIP, backgroundColor: SharedStyle.MATERIAL_COLORS[500].orange }}>
              How wide is the plan?
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input
                style={{ ...STYLE_TEXTAREA, minHeight: 0, height: '28px', flex: '1 1 auto' }}
                type="number"
                min="0"
                step="0.1"
                placeholder="metres"
                value={scaleDraft}
                onChange={e => this.setState({ scaleDraft: e.target.value })}
                onKeyDown={e => {
                  e.stopPropagation();
                  if (e.key === 'Enter') { e.preventDefault(); this.submitScale(); }
                }}
              />
              <button
                style={{ ...STYLE_SEND, marginTop: 0, width: 'auto', padding: '5px 12px' }}
                onClick={() => this.submitScale()}
              >Scale</button>
            </div>
          </div>
        ) : null}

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
    ];
  }

  renderBuilder() {
    const { busy } = this.state;

    return [
      <PlanBuilder
        key={`builder-${this.state.builderKey}`}
        catalog={buildCatalogSummary(this.props.state.get('catalog'))}
        origin={this.traceOrigin()}
        initialBrief={this.state.builderBrief}
        autoRead={this.state.builderAutoRead}
        onDraw={this.onBuilderDraw}
      />,

      <div style={STYLE_COMPOSER} key="trace">
        <input
          ref={ref => { this.fileRef = ref; }}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          style={{ display: 'none' }}
          onChange={this.onPickImage}
        />
        <button
          style={{
            ...STYLE_SEND,
            marginTop: 0,
            backgroundColor: SharedStyle.PRIMARY_COLOR.input
          }}
          title="Read a floorplan image and rebuild it as walls and rooms"
          disabled={busy}
          onClick={() => this.fileRef && this.fileRef.click()}
        >
          …or trace a floorplan image
        </button>
      </div>
    ];
  }

  render() {
    const { width, height, onClose } = this.props;
    const { tab } = this.state;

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

        <div style={STYLE_TABS}>
          <div
            style={styleTab(tab === 'chat')}
            title="Change the plan that is already drawn"
            onClick={() => this.setState({ tab: 'chat' })}
          >Chat</div>
          <div
            style={styleTab(tab === 'build')}
            title="Start a new floorplan from a brief"
            onClick={() => this.setState({ tab: 'build' })}
          >New plan</div>
        </div>

        {tab === 'build' ? this.renderBuilder() : this.renderChat()}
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
