import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

export default furnitureElement({
  name: 'shower',
  title: 'shower',
  tags: ['furnishings', 'bathroom'],
  description: 'Shower enclosure',
  width: 90, depth: 90, height: 200,
  color: '#DCE9EF',
  detail2D: ({ w, d, stroke }) => (
    <g style={{ stroke, strokeWidth: '1px' }}>
      <line x1={0} y1={0} x2={w} y2={d} />
      <line x1={0} y1={d} x2={w} y2={0} />
    </g>
  )
});
