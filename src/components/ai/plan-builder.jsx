import React, { Component } from 'react';
import PropTypes from 'prop-types';

import * as SharedStyle from '../../shared-style';
import { generateFloor } from '../../ai/generate';
import {
  DEFAULT_PROGRAM, FIELDS, defaultUnit,
  normalizeProgram, mergeProgramPatch, programToBrief
} from '../../ai/program';
import { requestProgram } from '../../ai/client';

/**
 * The new-plan path.
 *
 * Kept apart from the chat on purpose. Chat edits what is already drawn, where
 * the plan is the source of truth and a sentence is a change to it. Starting a
 * building is the opposite problem: there is nothing to point at yet, and the
 * decisions — how many units, how big, how many bathrooms, how thick the walls
 * — are a dozen values that want to be seen together and adjusted one at a
 * time. A chat transcript is a bad way to hold twelve numbers.
 *
 * So every value is a field with a real number in it, filled from a brief if
 * you have one and from a sensible default if you do not. Three ways to change
 * anything, in increasing cost:
 *
 *   1. Edit the field. Free and instant — the layout is pure arithmetic, so the
 *      preview updates on the keystroke with no model call at all.
 *   2. Ask for a change in a sentence. One model call, and it returns only the
 *      fields it changes, so nothing you set by hand gets reset behind you.
 *   3. Re-read the brief from scratch.
 *
 * Nothing reaches the plan until **Draw it**, and that lands as a single undo
 * step like everything else the assistant does.
 */

const ROOM_SUGGESTIONS = ['Office', 'Dining', 'Laundry', 'Closet', 'Pantry', 'Entry'];

const STYLE_WRAP = {
  flex: '1 1 auto',
  overflowY: 'auto',
  overflowX: 'hidden',
  padding: '10px',
  fontSize: '12px',
  color: SharedStyle.PRIMARY_COLOR.text_alt
};

const STYLE_SECTION = {
  marginBottom: '14px',
  paddingBottom: '10px',
  borderBottom: '1px solid #333'
};

const STYLE_LEGEND = {
  fontSize: '10px',
  textTransform: 'uppercase',
  letterSpacing: '0.6px',
  opacity: 0.65,
  marginBottom: '8px'
};

const STYLE_ROW = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  marginBottom: '6px'
};

const STYLE_LABEL = { flex: '1 1 auto', minWidth: 0 };

const STYLE_INPUT = {
  flex: '0 0 auto',
  width: '104px',
  boxSizing: 'border-box',
  fontSize: '12px',
  fontFamily: 'inherit',
  padding: '4px 6px',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.PRIMARY_COLOR.input,
  border: '1px solid #555',
  borderRadius: '3px'
};

const STYLE_WIDE = { ...STYLE_INPUT, width: '100%', flex: '1 1 auto' };

const STYLE_TEXTAREA = {
  ...STYLE_WIDE,
  minHeight: '48px',
  resize: 'vertical',
  display: 'block',
  marginBottom: '6px'
};

const STYLE_BUTTON = {
  width: '100%',
  padding: '7px',
  fontSize: '12px',
  cursor: 'pointer',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.SECONDARY_COLOR.alt,
  border: 'none',
  borderRadius: '3px'
};

const STYLE_QUIET = { ...STYLE_BUTTON, backgroundColor: SharedStyle.PRIMARY_COLOR.input };

const STYLE_SMALL = {
  ...STYLE_QUIET,
  width: 'auto',
  padding: '3px 8px',
  fontSize: '11px',
  marginRight: '4px',
  marginBottom: '4px'
};

const STYLE_CHIP = {
  display: 'inline-block',
  padding: '2px 6px 2px 8px',
  marginRight: '4px',
  marginBottom: '4px',
  fontSize: '11px',
  borderRadius: '10px',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.SECONDARY_COLOR.alt
};

const STYLE_HINT = { fontSize: '10.5px', opacity: 0.6, marginTop: '-3px', marginBottom: '6px' };

const STYLE_PREVIEW = {
  padding: '8px 10px',
  borderRadius: '3px',
  backgroundColor: SharedStyle.PRIMARY_COLOR.alt,
  border: '1px solid #333',
  marginBottom: '10px'
};

const STYLE_FOOT = {
  flex: '0 0 auto',
  borderTop: '1px solid #222',
  padding: '8px',
  backgroundColor: SharedStyle.PRIMARY_COLOR.alt
};

export default class PlanBuilder extends Component {

  constructor(props, context) {
    super(props, context);
    this.state = {
      program: normalizeProgram(DEFAULT_PROGRAM),
      brief: props.initialBrief || '',
      refine: '',
      busy: false,
      note: '',
      error: null
    };
  }

  componentDidMount() {
    // Arriving from the chat box with a brief already typed: read it straight
    // away rather than making the user press a button they did not choose.
    if (this.props.initialBrief && this.props.autoRead) this.readBrief();
  }

  /* --- model calls ----------------------------------------------------- */

  readBrief() {
    const prompt = this.state.brief.trim();
    if (!prompt || this.state.busy) return;

    this.setState({ busy: true, error: null });
    requestProgram({ prompt, catalog: this.props.catalog })
      .then(response => {
        const program = normalizeProgram(response.program);
        this.setState({
          program,
          busy: false,
          note: (response.program && response.program.message) || 'Read the brief.'
        });
      })
      .catch(err => this.setState({
        busy: false,
        error: (err && err.message) || 'Could not read that brief.'
      }));
  }

  applyRefinement() {
    const prompt = this.state.refine.trim();
    if (!prompt || this.state.busy) return;

    this.setState({ busy: true, error: null });
    requestProgram({
      prompt,
      catalog: this.props.catalog,
      program: programToBrief(this.state.program)
    })
      .then(response => {
        // Merged, not replaced — see `mergeProgramPatch`.
        const program = mergeProgramPatch(this.state.program, response.program);
        this.setState({
          program,
          refine: '',
          busy: false,
          note: (response.program && response.program.message) || 'Updated.'
        });
      })
      .catch(err => this.setState({
        busy: false,
        error: (err && err.message) || 'Could not apply that change.'
      }));
  }

  /* --- field edits ----------------------------------------------------- */

  setField(key, value) {
    this.setState(prev => ({
      program: normalizeProgram(Object.assign({}, prev.program, { [key]: value }))
    }));
  }

  setUnitField(index, key, value) {
    this.setState(prev => {
      const units = prev.program.units.map((u, i) =>
        (i === index ? Object.assign({}, u, { [key]: value }) : u));
      return { program: normalizeProgram(Object.assign({}, prev.program, { units })) };
    });
  }

  addUnitType() {
    this.setState(prev => ({
      program: normalizeProgram(Object.assign({}, prev.program, {
        units: prev.program.units.concat([defaultUnit({ name: `Unit ${prev.program.units.length + 1}` })])
      }))
    }));
  }

  removeUnitType(index) {
    this.setState(prev => {
      const units = prev.program.units.filter((u, i) => i !== index);
      return {
        program: normalizeProgram(Object.assign({}, prev.program, {
          units: units.length ? units : [defaultUnit()]
        }))
      };
    });
  }

  /* --- layout ---------------------------------------------------------- */

  /**
   * Lay the current program out.
   *
   * Deliberately recomputed on every render rather than cached: it is pure
   * arithmetic over a dozen numbers, and doing it eagerly is what makes an
   * edited field show its consequence immediately instead of after a button.
   */
  preview() {
    try {
      return generateFloor(programToBrief(this.state.program), { origin: this.props.origin });
    } catch (e) {
      return { ok: false, ops: [], warnings: [], reason: e && e.message };
    }
  }

  draw(result) {
    if (!result.ok) return;
    this.props.onDraw(result, this.state.program);
  }

  /* --- rendering ------------------------------------------------------- */

  renderControl(field, value, onChange) {
    const common = { disabled: this.state.busy };

    switch (field.type) {
      case 'boolean':
        return (
          <input
            {...common}
            type="checkbox"
            checked={!!value}
            style={{ flex: '0 0 auto', margin: 0 }}
            onChange={e => onChange(e.target.checked)}
          />
        );

      case 'number':
        return (
          <input
            {...common}
            type="number"
            style={STYLE_INPUT}
            value={value}
            min={field.min}
            max={field.max}
            step={field.step || 1}
            onChange={e => {
              const n = parseFloat(e.target.value);
              onChange(isFinite(n) ? n : field.min || 0);
            }}
          />
        );

      case 'select':
        return (
          <select {...common} style={STYLE_INPUT} value={value} onChange={e => onChange(e.target.value)}>
            {field.options.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
        );

      case 'catalog': {
        const options = ((this.props.catalog && this.props.catalog[field.from]) || []).map(o => o.type);
        // The current value first, so a type the catalog no longer carries is
        // visible rather than silently swapped for the first entry.
        const list = options.indexOf(value) === -1 && value ? [value].concat(options) : options;
        return (
          <select {...common} style={STYLE_INPUT} value={value} onChange={e => onChange(e.target.value)}>
            {list.map(o => <option key={o} value={o}>{o}</option>)}
          </select>
        );
      }

      default:
        return (
          <input
            {...common}
            type="text"
            style={STYLE_INPUT}
            value={value || ''}
            onChange={e => onChange(e.target.value)}
          />
        );
    }
  }

  renderField(field, value, onChange) {
    if (field.when && !field.when(this.state.program)) return null;
    return (
      <div key={field.key}>
        <div style={STYLE_ROW}>
          <label style={STYLE_LABEL}>
            {field.label}
            {field.unit ? <span style={{ opacity: 0.5 }}> ({field.unit})</span> : null}
          </label>
          {this.renderControl(field, value, onChange)}
        </div>
        {field.hint ? <div style={STYLE_HINT}>{field.hint}</div> : null}
      </div>
    );
  }

  renderExtraRooms(unit, index) {
    const rooms = unit.extraRooms || [];
    const add = name => {
      const clean = String(name || '').trim();
      if (!clean || rooms.indexOf(clean) !== -1) return;
      this.setUnitField(index, 'extraRooms', rooms.concat([clean]));
    };

    return (
      <div key="extraRooms" style={{ marginBottom: '6px' }}>
        <div style={{ marginBottom: '4px' }}>Additional rooms</div>
        <div>
          {rooms.map((name, i) => (
            <span key={`${name}-${i}`} style={STYLE_CHIP}>
              {name}
              <span
                style={{ cursor: 'pointer', marginLeft: '5px', opacity: 0.75 }}
                title={`Remove ${name}`}
                onClick={() => this.setUnitField(index, 'extraRooms', rooms.filter((r, j) => j !== i))}
              >×</span>
            </span>
          ))}
        </div>
        <div>
          {ROOM_SUGGESTIONS.filter(r => rooms.indexOf(r) === -1).map(r => (
            <button key={r} style={STYLE_SMALL} disabled={this.state.busy} onClick={() => add(r)}>+ {r}</button>
          ))}
        </div>
        <input
          type="text"
          style={{ ...STYLE_WIDE, marginTop: '4px' }}
          placeholder="Another room, then Enter"
          disabled={this.state.busy}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.key !== 'Enter') return;
            e.preventDefault();
            add(e.target.value);
            e.target.value = '';
          }}
        />
      </div>
    );
  }

  renderUnit(unit, index) {
    const { program } = this.state;
    return (
      <div key={index} style={{ ...STYLE_SECTION, borderBottom: '1px dashed #3a3a3a' }}>
        <div style={{ ...STYLE_LEGEND, display: 'flex', justifyContent: 'space-between' }}>
          <span>{`Unit type ${index + 1}`}</span>
          {program.units.length > 1 ? (
            <span
              style={{ cursor: 'pointer' }}
              title="Remove this unit type"
              onClick={() => this.removeUnitType(index)}
            >remove</span>
          ) : null}
        </div>

        {FIELDS.unit.map(field => {
          if (field.key === 'extraRooms') return this.renderExtraRooms(unit, index);

          if (field.key === 'area') {
            return (
              <div key="area" style={STYLE_ROW}>
                <label style={STYLE_LABEL}>Area</label>
                <input
                  type="number"
                  min="1"
                  step="10"
                  disabled={this.state.busy}
                  style={{ ...STYLE_INPUT, width: '62px' }}
                  value={unit.area}
                  onChange={e => {
                    const n = parseFloat(e.target.value);
                    this.setUnitField(index, 'area', isFinite(n) ? n : 1);
                  }}
                />
                <select
                  disabled={this.state.busy}
                  style={{ ...STYLE_INPUT, width: '58px' }}
                  value={unit.areaUnit}
                  onChange={e => this.setUnitField(index, 'areaUnit', e.target.value)}
                >
                  <option value="m2">m²</option>
                  <option value="sqft">sqft</option>
                </select>
              </div>
            );
          }

          return this.renderField(field, unit[field.key], v => this.setUnitField(index, field.key, v));
        })}
      </div>
    );
  }

  renderPreview(result) {
    if (!result.ok) {
      return (
        <div style={{ ...STYLE_PREVIEW, borderColor: SharedStyle.MATERIAL_COLORS[500].red }}>
          {result.reason || 'This program cannot be laid out.'}
        </div>
      );
    }

    const s = result.summary;
    const size = `${(s.footprint.width / 100).toFixed(1)}m × ${(s.footprint.height / 100).toFixed(1)}m`;

    return (
      <div style={STYLE_PREVIEW}>
        <div style={{ color: SharedStyle.COLORS.white }}>
          {`${s.units} unit${s.units === 1 ? '' : 's'} · ${s.rooms} rooms · ${size}`}
        </div>
        <div style={{ fontSize: '11px', opacity: 0.7, marginTop: '3px' }}>
          {`${s.arrangement} · ${s.wallThickness}cm walls · ${s.corridorWidth}cm corridors`}
          {s.core ? ' · central core' : ''}
          {s.furnished ? ' · furnished' : ''}
        </div>
        {result.warnings.length ? (
          <ul style={{ margin: '6px 0 0', paddingLeft: '16px', fontSize: '11px', opacity: 0.85 }}>
            {result.warnings.slice(0, 5).map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        ) : null}
      </div>
    );
  }

  render() {
    const { program, brief, refine, busy, note, error } = this.state;
    const result = this.preview();

    return (
      <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }} className="plan-builder">
        <div style={STYLE_WRAP}>

          <div style={STYLE_SECTION}>
            <div style={STYLE_LEGEND}>Start from a brief</div>
            <textarea
              style={STYLE_TEXTAREA}
              value={brief}
              disabled={busy}
              placeholder="Four 1500 sqft units, one per corner, 3 beds and 2 baths each, central lift core…"
              onChange={e => this.setState({ brief: e.target.value })}
              onKeyDown={e => e.stopPropagation()}
            />
            <button
              style={STYLE_QUIET}
              disabled={busy || !brief.trim()}
              onClick={() => this.readBrief()}
            >
              {busy ? 'Working…' : 'Read the brief into the fields'}
            </button>
            {note ? <div style={{ ...STYLE_HINT, marginTop: '6px' }}>{note}</div> : null}
            {error ? (
              <div style={{ ...STYLE_HINT, color: SharedStyle.MATERIAL_COLORS[500].red, opacity: 1 }}>{error}</div>
            ) : null}
          </div>

          <div style={STYLE_SECTION}>
            <div style={STYLE_LEGEND}>Layout</div>
            {FIELDS.layout.map(f => this.renderField(f, program[f.key], v => this.setField(f.key, v)))}
          </div>

          {program.units.map((unit, i) => this.renderUnit(unit, i))}

          <button
            style={{ ...STYLE_SMALL, marginBottom: '14px' }}
            disabled={busy}
            onClick={() => this.addUnitType()}
          >+ another unit type</button>

          <div style={STYLE_SECTION}>
            <div style={STYLE_LEGEND}>Style</div>
            {FIELDS.style.map(f => this.renderField(f, program[f.key], v => this.setField(f.key, v)))}
          </div>
        </div>

        <div style={STYLE_FOOT}>
          {this.renderPreview(result)}

          <div style={{ display: 'flex', gap: '6px', marginBottom: '6px' }}>
            <input
              type="text"
              style={{ ...STYLE_WIDE, width: 'auto' }}
              value={refine}
              disabled={busy}
              placeholder="Change something — “make the bedrooms bigger”"
              onChange={e => this.setState({ refine: e.target.value })}
              onKeyDown={e => {
                e.stopPropagation();
                if (e.key === 'Enter') { e.preventDefault(); this.applyRefinement(); }
              }}
            />
            <button
              style={{ ...STYLE_QUIET, width: 'auto', padding: '4px 10px' }}
              disabled={busy || !refine.trim()}
              onClick={() => this.applyRefinement()}
            >Update</button>
          </div>

          <button
            style={STYLE_BUTTON}
            disabled={busy || !result.ok}
            onClick={() => this.draw(result)}
          >
            {result.ok ? `Draw it — ${result.summary.rooms} rooms` : 'Nothing to draw'}
          </button>
        </div>
      </div>
    );
  }
}

PlanBuilder.propTypes = {
  catalog: PropTypes.object,
  origin: PropTypes.object,
  initialBrief: PropTypes.string,
  autoRead: PropTypes.bool,
  onDraw: PropTypes.func.isRequired
};
