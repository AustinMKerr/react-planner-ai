import React from 'react';
import PropTypes from 'prop-types';
import * as SharedStyle from '../../shared-style';
import AIOpResult from './ai-op-result';

const BUBBLE = {
  borderRadius: '6px',
  padding: '8px 10px',
  marginBottom: '8px',
  fontSize: '12px',
  lineHeight: '1.45',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word'
};

const USER = {
  ...BUBBLE,
  backgroundColor: SharedStyle.SECONDARY_COLOR.main,
  color: SharedStyle.COLORS.white,
  marginLeft: '28px'
};

const ASSISTANT = {
  ...BUBBLE,
  backgroundColor: SharedStyle.PRIMARY_COLOR.alt,
  color: SharedStyle.PRIMARY_COLOR.text_alt,
  border: SharedStyle.PRIMARY_COLOR.border,
  marginRight: '12px'
};

const ERROR = {
  ...ASSISTANT,
  borderLeft: `3px solid ${SharedStyle.MATERIAL_COLORS[500].red}`
};

const UNDO_BUTTON = {
  marginTop: '8px',
  padding: '4px 10px',
  fontSize: '11px',
  cursor: 'pointer',
  color: SharedStyle.COLORS.white,
  backgroundColor: SharedStyle.SECONDARY_COLOR.alt,
  border: 'none',
  borderRadius: '3px'
};

const NOTE = {
  marginTop: '6px',
  fontSize: '10.5px',
  opacity: 0.75,
  fontStyle: 'italic'
};

export default function AIMessage({ message, onUndo }) {
  if (message.role === 'user') {
    return <div style={USER}>{message.text}</div>;
  }

  const style = message.error ? ERROR : ASSISTANT;
  const results = message.results || [];
  const applied = results.filter(r => r.status === 'ok').length;

  return (
    <div style={style}>
      <div>{message.text}</div>

      {results.length ? (
        <div style={{ marginTop: '6px', borderTop: '1px solid #444', paddingTop: '4px' }}>
          {results.map((result, i) => <AIOpResult key={i} result={result} />)}
        </div>
      ) : null}

      {/* Name-carrying across regenerated rooms is a heuristic, so say when it
          happened rather than letting a room silently take a wrong name. */}
      {message.carried && message.carried.length ? (
        <div style={NOTE}>
          {message.carried.map(c => `Kept the name "${c.name}" on the rebuilt room.`).join(' ')}
        </div>
      ) : null}

      {applied > 0 && onUndo ? (
        <button style={UNDO_BUTTON} onClick={onUndo}>
          Undo this change
        </button>
      ) : null}
    </div>
  );
}

AIMessage.propTypes = {
  message: PropTypes.object.isRequired,
  onUndo: PropTypes.func
};
