import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

// Headboard at -y — see the orientation note in furniture-factory.
export default furnitureElement({
  name: 'double bed',
  title: 'double bed',
  tags: ['furnishings', 'bedroom'],
  description: 'Double bed',
  width: 160, depth: 200, height: 50,
  color: '#B7C9D6',
  detail2D: ({ w, d, stroke }) => (
    <g>
      <rect x={w * 0.06} y={d * 0.05} width={w * 0.4} height={d * 0.13}
        style={{ fill: '#FFF', stroke, strokeWidth: '1px' }} />
      <rect x={w * 0.54} y={d * 0.05} width={w * 0.4} height={d * 0.13}
        style={{ fill: '#FFF', stroke, strokeWidth: '1px' }} />
    </g>
  )
});
