import Catalog from '../../src/catalog/catalog';

/**
 * A catalog that can load under plain Node.
 *
 * The demo catalog cannot: its elements `require` .jpg/.obj/.png assets that
 * only resolve through webpack's file-loader. `Catalog.validateElement` merely
 * checks that render2D/render3D exist, so no-op functions are enough for
 * headless testing of the op engine.
 */

const noop = () => null;

const element = (name, prototype, properties = {}, tag = []) => ({
  name,
  prototype,
  info: { title: name, tag, description: name, image: '' },
  properties,
  render2D: noop,
  render3D: noop
});

const lengthProp = (label, length) => ({
  label,
  type: 'length-measure',
  defaultValue: { length, unit: 'cm' }
});

export function createTestCatalog() {
  const catalog = new Catalog();

  catalog.registerElement(element('wall', 'lines', {
    thickness: lengthProp('thickness', 20)
  }, ['wall']));

  catalog.registerElement(element('area', 'areas', {
    patternColor: { label: 'pattern color', type: 'color', defaultValue: '#f5f4f4' },
    texture: { label: 'texture', type: 'enum', defaultValue: 'none', values: { none: 'None' } }
  }, ['area']));

  catalog.registerElement(element('door', 'holes', {
    width: lengthProp('width', 80),
    height: lengthProp('height', 215),
    altitude: lengthProp('altitude', 0),
    thickness: lengthProp('thickness', 30)
  }, ['door']));

  catalog.registerElement(element('window', 'holes', {
    width: lengthProp('width', 90),
    height: lengthProp('height', 100),
    altitude: lengthProp('altitude', 90),
    thickness: lengthProp('thickness', 10)
  }, ['window']));

  // No size properties — exercises the item-sizes.js lookup path (180x60).
  catalog.registerElement(element('sofa', 'items', {}, ['furnishings']));

  // Declares its size — exercises the read-from-catalog path (90x50).
  catalog.registerElement(element('table', 'items', {
    width: lengthProp('width', 90),
    depth: lengthProp('depth', 50),
    height: lengthProp('height', 80)
  }, ['furnishings']));

  // The residential types the floorplan generator furnishes with. Sizes match
  // demo/src/catalog/items so placement maths is exercised for real.
  [
    ['bed', 100, 200], ['double bed', 160, 200], ['nightstand', 45, 40],
    ['dresser', 120, 50], ['toilet', 40, 65], ['shower', 90, 90],
    ['bathtub', 170, 75], ['kitchen', 80, 100], ['sink', 50, 40], ['tv', 49, 18]
  ].forEach(([name, w, d]) => {
    catalog.registerElement(element(name, 'items', {
      width: lengthProp('width', w),
      depth: lengthProp('depth', d),
      height: lengthProp('height', 80)
    }, ['furnishings']));
  });

  return catalog;
}

export default createTestCatalog;
