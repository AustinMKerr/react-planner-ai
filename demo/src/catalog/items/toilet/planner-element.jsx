import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

// Cistern at -y (the back, against the wall); the bowl sits in front of it.
export default furnitureElement({
  name: 'toilet',
  title: 'toilet',
  tags: ['furnishings', 'bathroom'],
  description: 'WC',
  width: 40, depth: 65, height: 80,
  color: '#F2F2F2',
  detail2D: ({ w, d, stroke }) => (
    <g>
      <rect x={0} y={0} width={w} height={d * 0.2}
        style={{ fill: '#E4E4E4', stroke, strokeWidth: '1px' }} />
      <ellipse cx={w / 2} cy={d * 0.62} rx={w * 0.36} ry={d * 0.3}
        style={{ fill: 'none', stroke, strokeWidth: '1px' }} />
    </g>
  )
});
