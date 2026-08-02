import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

// Headboard at -y (the back), so the generic "front faces into the room" rule
// puts the pillows against the wall the bed is placed on.
export default furnitureElement({
  name: 'bed',
  title: 'single bed',
  tags: ['furnishings', 'bedroom'],
  description: 'Single bed',
  width: 100, depth: 200, height: 50,
  color: '#B7C9D6',
  detail2D: ({ w, d, stroke }) => (
    <rect
      x={w * 0.1} y={d * 0.05}
      width={w * 0.8} height={d * 0.13}
      style={{ fill: '#FFF', stroke, strokeWidth: '1px' }}
    />
  )
});
