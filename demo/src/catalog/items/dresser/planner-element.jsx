import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

// Drawer fronts at +y, so they open into the room rather than into the wall.
export default furnitureElement({
  name: 'dresser',
  title: 'dresser',
  tags: ['furnishings', 'bedroom'],
  description: 'Chest of drawers',
  width: 120, depth: 50, height: 80,
  color: '#C8B79B',
  detail2D: ({ w, d, stroke }) => (
    <line x1={0} y1={d * 0.75} x2={w} y2={d * 0.75} style={{ stroke, strokeWidth: '1px' }} />
  )
});
