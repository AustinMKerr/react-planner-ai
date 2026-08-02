import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

// Backrest on the south edge, so a chair at rotation 0 faces north.
export default furnitureElement({
  name: 'dining chair',
  title: 'dining chair',
  tags: ['furnishings', 'seating'],
  description: 'Dining chair',
  width: 45, depth: 45, height: 90,
  color: '#A8926F',
  detail2D: ({ w, d, stroke }) => (
    <rect x={0} y={0} width={w} height={d * 0.18}
      style={{ fill: 'none', stroke, strokeWidth: '2px' }} />
  )
});
