import React from 'react';
import furnitureElement from '../../utils/furniture-factory';

export default furnitureElement({
  name: 'bathtub',
  title: 'bathtub',
  tags: ['furnishings', 'bathroom'],
  description: 'Bathtub',
  width: 170, depth: 75, height: 55,
  color: '#F2F2F2',
  detail2D: ({ w, d, stroke }) => (
    <rect x={w * 0.06} y={d * 0.12} width={w * 0.88} height={d * 0.76} rx={d * 0.18}
      style={{ fill: 'none', stroke, strokeWidth: '1px' }} />
  )
});
