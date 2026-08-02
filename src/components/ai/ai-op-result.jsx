import React from 'react';
import PropTypes from 'prop-types';
import * as SharedStyle from '../../shared-style';

const STYLE = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: '6px',
  padding: '4px 0',
  fontSize: '11px',
  lineHeight: '1.4'
};

const MARK = {
  ok: { glyph: '✓', color: SharedStyle.MATERIAL_COLORS[500].green },
  error: { glyph: '✕', color: SharedStyle.MATERIAL_COLORS[500].red },
  skipped: { glyph: '–', color: SharedStyle.MATERIAL_COLORS[500].grey }
};

/** One line per operation, so a batch is never a black box. */
export default function AIOpResult({ result }) {
  const mark = MARK[result.status] || MARK.skipped;

  return (
    <div style={STYLE}>
      <span style={{ color: mark.color, flex: '0 0 auto', fontWeight: 'bold' }}>{mark.glyph}</span>
      <span style={{ flex: '1 1 auto', opacity: result.status === 'ok' ? 1 : 0.85 }}>
        {result.message || result.op}
        {result.op ? <em style={{ opacity: 0.5 }}>{` (${result.op})`}</em> : null}
      </span>
    </div>
  );
}

AIOpResult.propTypes = {
  result: PropTypes.object.isRequired
};
