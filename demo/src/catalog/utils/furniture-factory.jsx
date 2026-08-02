import React from 'react';
import { BoxGeometry, MeshLambertMaterial, Mesh, BoxHelper } from 'three';
import { ReactPlannerSharedStyle } from 'react-planner';

/**
 * Builds a simple residential furniture element.
 *
 * The stock demo catalog is office and school furniture — there is no bed,
 * nightstand, toilet or bath in it — so the assistant has nothing to place when
 * asked to furnish a home. These fill that gap with plain geometry rather than
 * .obj assets, which keeps the repo free of new binaries and keeps the bundle
 * small.
 *
 * Sizes are declared as `properties`, not hardcoded in render2D like most stock
 * elements. That matters: `src/ai/digest.js` reads declared sizes straight from
 * the catalog, so these types can never drift out of sync with the AI's idea of
 * how big they are.
 *
 * ORIENTATION CONVENTION — worth getting right, because the assistant relies on
 * it. `src/ai/resolve.js` places furniture against a wall facing into the room,
 * and emits rotation 0 for "facing north (+y)". So at rotation 0 an element's
 * FRONT must be drawn on its +y side and its BACK on its -y side: a bed's
 * headboard at -y, a dresser's drawers at +y, a chair's backrest at -y. Get this
 * backwards and a bed placed against the north wall ends up with its pillows in
 * the middle of the room.
 *
 * @param spec.name        catalog type string — must match src/ai/item-sizes.js
 * @param spec.detail2D    optional extra SVG drawn inside the footprint,
 *                         receiving ({w, d, stroke}) with the origin at the
 *                         south-west corner of the footprint
 */
export default function furnitureElement(spec) {
  const {
    name, title, tags, description,
    width, depth, height,
    color = '#C8B79B',
    detail2D = null
  } = spec;

  return {
    name,
    prototype: 'items',

    info: {
      title: title || name,
      tag: tags,
      description,
      // An inline SVG keeps the thumbnail out of the asset pipeline; the
      // catalog renders info.image as a CSS background-image URL.
      image: thumbnail(color)
    },

    properties: {
      width: {
        label: 'Width',
        type: 'length-measure',
        defaultValue: { length: width, unit: 'cm' }
      },
      depth: {
        label: 'Depth',
        type: 'length-measure',
        defaultValue: { length: depth, unit: 'cm' }
      },
      height: {
        label: 'Height',
        type: 'length-measure',
        defaultValue: { length: height, unit: 'cm' }
      },
      color: {
        label: 'Color',
        type: 'color',
        defaultValue: color
      }
    },

    render2D: function (element) {
      const w = element.properties.getIn(['width', 'length']);
      const d = element.properties.getIn(['depth', 'length']);
      const fill = element.properties.get('color');
      const stroke = element.selected
        ? ReactPlannerSharedStyle.MESH_SELECTED
        : ReactPlannerSharedStyle.LINE_MESH_COLOR.unselected;

      const style = { stroke, strokeWidth: '2px', fill };
      const angle = element.rotation + 90;
      const textRotation = Math.sin(angle * Math.PI / 180) < 0 ? 180 : 0;

      return (
        <g transform={`translate(${-w / 2}, ${-d / 2})`}>
          <rect x="0" y="0" width={w} height={d} style={style} />
          {detail2D ? detail2D({ w, d, stroke }) : null}
          <text
            x="0"
            y="0"
            transform={`translate(${w / 2}, ${d / 2}) scale(1,-1) rotate(${textRotation})`}
            style={{
              textAnchor: 'middle',
              fontSize: '11px',
              fill: '#000',
              pointerEvents: 'none'
            }}
          >
            {element.type}
          </text>
        </g>
      );
    },

    render3D: function (element) {
      const w = element.properties.getIn(['width', 'length']);
      const d = element.properties.getIn(['depth', 'length']);
      const h = element.properties.getIn(['height', 'length']);

      const mesh = new Mesh(
        new BoxGeometry(w, h, d),
        new MeshLambertMaterial({ color: element.properties.get('color') })
      );

      const box = new BoxHelper(
        mesh,
        element.selected
          ? ReactPlannerSharedStyle.MESH_SELECTED
          : ReactPlannerSharedStyle.LINE_MESH_COLOR.unselected
      );
      box.material.linewidth = 2;
      box.renderOrder = 1000;
      mesh.add(box);

      mesh.position.y = h / 2;

      return Promise.resolve(mesh);
    }
  };
}

function thumbnail(color) {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">` +
    `<rect x="8" y="8" width="48" height="48" fill="${color}" stroke="#8E9BA2" stroke-width="2"/>` +
    `</svg>`;
  return `data:image/svg+xml;base64,${base64(svg)}`;
}

function base64(str) {
  if (typeof window !== 'undefined' && window.btoa) return window.btoa(str);
  /* eslint-disable no-undef */
  return Buffer.from(str, 'utf8').toString('base64');
  /* eslint-enable no-undef */
}
