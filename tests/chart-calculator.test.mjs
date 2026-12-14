import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const digest = value => createHash('sha256')
  .update(JSON.stringify(value))
  .digest('hex');

const chartTraceSource = await readFile(
  new URL('../dist/assets/js/chart-trace.js', import.meta.url),
  'utf8',
);
const commonSource = await readFile(
  new URL('../dist/assets/js/performance-common.js', import.meta.url),
  'utf8',
);
const flightToolsSource = await readFile(
  new URL('../dist/assets/js/flight-tools.js', import.meta.url),
  'utf8',
);
const da40Source = await readFile(
  new URL('../dist/assets/js/da40.js', import.meta.url),
  'utf8',
);
const da40Html = await readFile(new URL('../public/da40.html', import.meta.url), 'utf8');

const tokenizePath = (pathData) =>
  pathData.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];

const sampleSvgPath = (pathData) => {
  const tokens = tokenizePath(pathData);
  const points = [];
  let index = 0;
  let command = '';
  let x = 0;
  let y = 0;
  let subpathX = 0;
  let subpathY = 0;

  const isCommand = (token) => /^[a-zA-Z]$/.test(token);
  const take = () => Number(tokens[index++]);
  const addPoint = (nextX, nextY) => {
    x = nextX;
    y = nextY;
    points.push({ x, y });
  };

  while (index < tokens.length) {
    if (isCommand(tokens[index])) {
      command = tokens[index++];
    }
    const relative = command === command.toLowerCase();
    switch (command.toLowerCase()) {
      case 'm': {
        const nextX = take() + (relative ? x : 0);
        const nextY = take() + (relative ? y : 0);
        addPoint(nextX, nextY);
        subpathX = x;
        subpathY = y;
        command = relative ? 'l' : 'L';
        break;
      }
      case 'l': {
        addPoint(take() + (relative ? x : 0), take() + (relative ? y : 0));
        break;
      }
      case 'h': {
        addPoint(take() + (relative ? x : 0), y);
        break;
      }
      case 'v': {
        addPoint(x, take() + (relative ? y : 0));
        break;
      }
      case 'c': {
        const startX = x;
        const startY = y;
        const control1X = take() + (relative ? startX : 0);
        const control1Y = take() + (relative ? startY : 0);
        const control2X = take() + (relative ? startX : 0);
        const control2Y = take() + (relative ? startY : 0);
        const endX = take() + (relative ? startX : 0);
        const endY = take() + (relative ? startY : 0);
        for (let step = 1; step <= 64; step++) {
          const t = step / 64;
          const u = 1 - t;
          addPoint(
            u ** 3 * startX + 3 * u ** 2 * t * control1X +
              3 * u * t ** 2 * control2X + t ** 3 * endX,
            u ** 3 * startY + 3 * u ** 2 * t * control1Y +
              3 * u * t ** 2 * control2Y + t ** 3 * endY,
          );
        }
        break;
      }
      case 'z': {
        addPoint(subpathX, subpathY);
        command = '';
        break;
      }
      default:
        throw new Error(`Unsupported SVG path command: ${command}`);
    }
  }
  return points;
};

const geometryFromPathData = (pathData) => {
  const points = sampleSvgPath(pathData);
  const lengths = [0];
  for (let index = 1; index < points.length; index++) {
    lengths.push(
      lengths[index - 1] + Math.hypot(
        points[index].x - points[index - 1].x,
        points[index].y - points[index - 1].y,
      ),
    );
  }
  const totalLength = lengths.at(-1);
  return {
    pathData,
    getTotalLength() {
      return totalLength;
    },
    getPointAtLength(requestedLength) {
      const length = Math.max(0, Math.min(totalLength, requestedLength));
      let right = lengths.findIndex((candidate) => candidate >= length);
      if (right <= 0) {
        return { ...points[0] };
      }
      const left = right - 1;
      const segmentLength = lengths[right] - lengths[left];
      const ratio = segmentLength === 0 ? 0 : (length - lengths[left]) / segmentLength;
      return {
        x: points[left].x + (points[right].x - points[left].x) * ratio,
        y: points[left].y + (points[right].y - points[left].y) * ratio,
      };
    },
  };
};

const pointAtCanvasX = (curve, canvasX) => {
  let left = 0;
  let right = curve.getTotalLength();
  if (curve.getPointAtLength(left).x > curve.getPointAtLength(right).x) {
    [left, right] = [right, left];
  }
  for (let iteration = 0; iteration < 64; iteration++) {
    const middle = (left + right) / 2;
    if (curve.getPointAtLength(middle).x < canvasX) {
      left = middle;
    } else {
      right = middle;
    }
  }
  return curve.getPointAtLength((left + right) / 2);
};

const makeTracePath = () => ({
  attributes: new Map(),
  setAttribute(name, value) {
    this.attributes.set(name, value);
  },
});

const makeChartDocument = async (relativePath, svgId, canvasId) => {
  const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
  const elements = new Map();
  for (const match of source.matchAll(/<path\b[\s\S]*?\/>/g)) {
    const tag = match[0];
    const id = tag.match(/\bid="([^"]+)"/)?.[1];
    const pathData = tag.match(/\bd="([^"]+)"/)?.[1];
    if (id && pathData) {
      elements.set(id, geometryFromPathData(pathData));
    }
  }
  const canvas = { appendChild() {} };
  elements.set(canvasId, canvas);
  elements.set(svgId, { namespaceURI: 'http://www.w3.org/2000/svg' });
  return {
    elements,
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    querySelector(selector) {
      return elements.get(selector.replace(/^#/, '')) ?? null;
    },
  };
};

const chartDocuments = {
  takeoff: await makeChartDocument(
    '../public/assets/charts/takeoff-chart.svg',
    'svg2',
    'g10',
  ),
  landing: await makeChartDocument(
    '../public/assets/charts/landing-chart.svg',
    'svg378',
    'layer1',
  ),
  'takeoff-climb': await makeChartDocument(
    '../public/assets/charts/takeoff-climb-chart.svg',
    'svg471',
    'layer1',
  ),
  'cruise-climb': await makeChartDocument(
    '../public/assets/charts/cruise-climb-chart.svg',
    'svg471',
    'layer1',
  ),
};

const makeInlineChartHost = chartDocument => {
  const shadowRoot = {
    appendChild() {},
    querySelector(selector) {
      return chartDocument.getElementById(selector.replace(/^#/, ''));
    },
  };
  const template = {
    content: { cloneNode() { return {}; } },
    remove() {},
  };
  return {
    shadowRoot: null,
    attachShadow() {
      this.shadowRoot = shadowRoot;
      return shadowRoot;
    },
    querySelector(selector) {
      return selector === ':scope > template' ? template : null;
    },
  };
};
const inlineChartHosts = {
  'takeoff-inline': makeInlineChartHost(chartDocuments.takeoff),
  'landing-inline': makeInlineChartHost(chartDocuments.landing),
  'takeoff-climb-inline': makeInlineChartHost(chartDocuments['takeoff-climb']),
  'cruise-climb-inline': makeInlineChartHost(chartDocuments['cruise-climb']),
};

const inertElement = {
  addEventListener() {},
  classList: { add() {}, contains() { return false; }, remove() {}, toggle() {} },
  innerText: '',
  parentNode: {
    classList: { add() {}, contains() { return false; }, remove() {}, toggle() {} },
  },
  querySelector() { return inertElement; },
  querySelectorAll() { return []; },
  setAttribute() {},
};
const loadHandlers = [];
const context = vm.createContext({
  console: { ...console, error() {} },
  document: {
    cookie: '',
    createElementNS() {
      return makeTracePath();
    },
    getElementById(id) {
      const contentDocument = chartDocuments[id];
      return contentDocument
        ? { contentDocument }
        : inlineChartHosts[id] ?? inertElement;
    },
    querySelectorAll() { return []; },
  },
  JsonUrl() {
    return { compress: async value => JSON.stringify(value), decompress: async value => JSON.parse(value) };
  },
  navigator: { clipboard: { writeText() {} } },
  URL,
  URLSearchParams,
  window: {
    addEventListener(eventName, handler) {
      if (eventName === 'load') {
        loadHandlers.push(handler);
      }
    },
    location: { href: 'http://localhost/da40.html', search: '' },
  },
});
vm.runInContext(chartTraceSource, context);
vm.runInContext(commonSource, context);
vm.runInContext(flightToolsSource, context);
vm.runInContext(da40Source, context);
vm.runInContext(`
  globalThis.takeoffUnclampedCalc = createChartCalculator({
    ...takeoffChart,
    obst: { ...takeoffChart.obst, conservativeClampBelow: undefined },
  });
  globalThis.takeoffInlineCalc = createChartCalculator({
    ...takeoffChart,
    doc: 'takeoff-inline',
  });
  globalThis.landingInlineCalc = createChartCalculator({
    ...landingChart,
    doc: 'landing-inline',
  });
  globalThis.takeoffClimbInlineCalc = createChartCalculator({
    ...takeoffClimbChart,
    doc: 'takeoff-climb-inline',
  });
  globalThis.cruiseClimbInlineCalc = createChartCalculator({
    ...cruiseClimbChart,
    doc: 'cruise-climb-inline',
  });
  takeoffCalc = createChartCalculator(takeoffChart);
  landingCalc = createChartCalculator(landingChart);
  takeoffClimbCalc = createChartCalculator(takeoffClimbChart);
  cruiseClimbCalc = createChartCalculator(cruiseClimbChart);
  globalThis.takeoffPressCalc = createChartCalculator({
    ...takeoffChart, mass: undefined, wind: undefined, obst: undefined,
  });
  globalThis.takeoffMassCalc = createChartCalculator({
    ...takeoffChart, wind: undefined, obst: undefined,
  });
  globalThis.takeoffNoObstCalc = createChartCalculator({ ...takeoffChart, obst: undefined });
  globalThis.landingPressCalc = createChartCalculator({
    ...landingChart, mass: undefined, wind: undefined, obst: undefined,
  });
  globalThis.landingMassCalc = createChartCalculator({
    ...landingChart, wind: undefined, obst: undefined,
  });
  globalThis.landingNoObstCalc = createChartCalculator({ ...landingChart, obst: undefined });
  globalThis.landingWithoutMassBoundCalc = createChartCalculator({
    ...landingChart,
    mass: { ...landingChart.mass, conservativeClampBelow: undefined },
  });
  globalThis.takeoffClimbPressCalc = createChartCalculator({
    ...takeoffClimbChart, mass: undefined,
  });
  globalThis.cruiseClimbPressCalc = createChartCalculator({
    ...cruiseClimbChart, mass: undefined,
  });
`, context);

const chartStructure = JSON.parse(vm.runInContext(`JSON.stringify(
  [takeoffChart, landingChart, takeoffClimbChart, cruiseClimbChart].map((chart) => ({
    doc: chart.doc,
    flipY: !!chart.flipY,
    lineWidth: chart.lineWidth ?? null,
    steps: ['press', 'mass', 'wind', 'obst']
      .filter((name) => chart[name])
      .map((name) => ({
        name,
        x: chart[name].x,
        y: chart[name].y,
        curves: chart[name].curves,
        marks: chart[name].marks ?? null,
      })),
  })),
)`, context));

const calculate = (name, ...inputs) =>
  vm.runInContext(`${name}Calc(${inputs.join(',')})`, context);

const assertNear = (actual, expected, tolerance, label) => {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ${tolerance} of ${expected}`,
  );
};

// Model native inputs and visible spans from the actual page. Unknown selectors
// fail rather than returning the same inert node for unrelated output fields.
const makeFormRegion = markup => {
  const nodes = new Map();
  for (const [tag] of markup.matchAll(/<(?:input|span)\b[^>]*>|<select\b[^>]*>[\s\S]*?<\/select>/g)) {
    const classes = new Set((tag.match(/\bclass="([^"]*)"/)?.[1] ?? '').split(/\s+/));
    const node = {
      ...(/^<(?:input|select)\b/.test(tag) ? { value: tag.match(/\bvalue="([^"]*)"/)?.[1] ?? '' } : {}),
      innerText: '',
      checked: /\schecked(?:\s|>)/.test(tag),
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
        [Symbol.iterator]() { return classes.values(); },
      },
      parentNode: { classList: { add() {}, remove() {} } },
    };
    for (const name of classes) if (name) nodes.set(`.${name}`, node);
    const name = tag.match(/\bname="([^"]*)"/)?.[1];
    if (name) nodes.set(`input[name="${name}"]`, node);
  }
  return {
    querySelector(selector) {
      assert.ok(nodes.has(selector), `Missing DA40 form element: ${selector}`);
      return nodes.get(selector);
    },
  };
};

const withPerformanceUI = callback => {
  const table = id => da40Html.match(new RegExp(`<table\\b[^>]*id="${id}"[\\s\\S]*?</table>`))?.[0];
  const regions = {
    weights: makeFormRegion(table('weights')),
    env: makeFormRegion(table('env')),
    'summary-outputs': makeFormRegion(da40Html.match(
      /<div id="summary-outputs">([\s\S]*?)<dialog/,
    )?.[1]),
  };
  const originalGetElement = context.document.getElementById;
  const originalCookie = context.document.cookie;
  context.document.getElementById = id => regions[id] ?? originalGetElement(id);
  const set = (region, selector, value) => {
    const node = regions[region].querySelector(selector);
    if (typeof value === 'boolean') node.checked = value;
    else node.value = String(value);
  };
  const ui = {
    set,
    setMass(mass) {
      // A synthetic, in-envelope loading lets each speed-table mass reach the UI.
      const emptyMass = mass - 150 - 20 * 6.01;
      set('weights', '.empty-mass', emptyMass.toFixed(1));
      set('weights', '.empty-moment', (emptyMass * 99).toFixed(1));
      set('weights', '.front-left-mass', '150');
      set('weights', '.fuel-vol', '20');
    },
    refresh() { vm.runInContext('refresh()', context); },
    output(selector) { return regions['summary-outputs'].querySelector(selector).innerText; },
    input(selector) { return regions.weights.querySelector(selector).value; },
    checked(name) { return regions.weights.querySelector(`input[name="${name}"]`).checked; },
    save() { return vm.runInContext('getUserData()', context); },
    restore(data) { context.savedTestData = data; return vm.runInContext('setUserData(savedTestData)', context); },
  };
  const restoreDocument = () => {
    context.document.getElementById = originalGetElement;
    context.document.cookie = originalCookie;
  };
  try {
    const result = callback(ui);
    if (result?.then) return result.finally(restoreDocument);
    restoreDocument();
    return result;
  } catch (error) {
    restoreDocument();
    throw error;
  }
};

// Capture only paths owned by the four UI calculators, independently of the
// extra calculator variants used by the geometry and interpolation tests.
const withChartTraces = callback => {
  const originalCreateElement = context.document.createElementNS;
  const originalCalculators = vm.runInContext(
    '[takeoffCalc, landingCalc, takeoffClimbCalc, cruiseClimbCalc]', context,
  );
  const traces = {};
  try {
    for (const name of ['takeoff', 'landing', 'takeoffClimb', 'cruiseClimb']) {
      const paths = traces[name] = [];
      context.document.createElementNS = () => {
        const path = makeTracePath();
        paths.push(path);
        return path;
      };
      vm.runInContext(`${name}Calc = createChartCalculator(${name}Chart)`, context);
    }
    return callback(Object.fromEntries(Object.entries(traces).map(([name, paths]) =>
      [name, () => paths.map(path => path.attributes.get('d') ?? '')],
    )));
  } finally {
    context.document.createElementNS = originalCreateElement;
    context.originalCalculators = originalCalculators;
    vm.runInContext(
      '[takeoffCalc, landingCalc, takeoffClimbCalc, cruiseClimbCalc] = originalCalculators',
      context,
    );
    delete context.originalCalculators;
  }
};

test('field and climb UI use their separate AFM speed schedules', () => {
  withPerformanceUI(ui => {
    // AFM 5-11 / 5-14 / 5-16 / 5-19 and 3-4. Intermediate values use
    // linear interpolation rounded upward, as for the original Vy schedule.
    for (const [mass, distanceClimb, takeoffClimb, cruiseClimb, approach, emergency] of [
      [1874, 60, 54, 60, 58, '58, 59, 60'],
      [2000, 60, 57, 64, 60, '60, 62, 64'],
      [2205, 60, 60, 68, 63, '63, 66, 68'],
      [2206, 61, 61, 69, 64, '64, 67, 69'],
      [2370, 63, 63, 71, 67, '67, 69, 71'],
      [2535, 66, 66, 73, 71, '71, 72, 73'],
      [2646, 67, 67, 76, 73, '73, 74, 76'],
    ]) {
      ui.setMass(mass);
      ui.refresh();
      assert.equal(ui.output('.takeoff-speed'), `59 / ${distanceClimb}`, `${mass} lb: field speed`);
      assert.equal(ui.output('.climb-takeoff-speed'), String(takeoffClimb), `${mass} lb: takeoff climb`);
      assert.equal(ui.output('.climb-cruise-speed'), String(cruiseClimb), `${mass} lb: cruise climb`);
      assert.equal(ui.output('.landing-ldg-speed'), String(approach), `${mass} lb: normal landing`);
      assert.equal(ui.output('.vapp'), emergency, `${mass} lb: emergency speeds`);
      assert.equal(ui.output('.vg'), String(cruiseClimb), `${mass} lb: best glide`);
    }
  });
});

test('field and climb UI keep chart results, units and invalid states in their own rows', () => {
  withPerformanceUI(ui => {
    ui.setMass(2205);
    ui.set('env', '.field-alt', '2000');
    ui.set('env', '.headwind', '10');
    ui.refresh();
    for (const [selector, expected, tolerance] of [
      ['.takeoff-ground', 558, 25], ['.takeoff', 985, 35],
      ['.landing-ldg-ground', 624, 25], ['.landing-ldg', 1329, 50],
    ]) {
      assertNear(Number(ui.output(selector)), expected, tolerance, selector);
    }
    assert.equal(ui.output('.takeoff-obstacle'), '50');
    assert.equal(ui.output('.landing-obstacle'), '50');
    ui.set('env', '.obst', '0');
    ui.refresh();
    assert.equal(ui.output('.takeoff'), ui.output('.takeoff-ground'));
    assert.equal(ui.output('.landing-ldg'), ui.output('.landing-ldg-ground'));
    assert.equal(ui.output('.takeoff-obstacle'), '0');
    assert.equal(ui.output('.landing-obstacle'), '0');

    ui.set('env', '.field-alt', '0');
    ui.refresh();
    const takeoffRate = Number(ui.output('.climb-takeoff-rate'));
    const cruiseRate = Number(ui.output('.climb-cruise-rate'));
    assertNear(takeoffRate, 1160, 25, 'takeoff climb ft/min');
    assertNear(cruiseRate, 1050, 25, 'cruise climb ft/min');
    // At MSL/ISA, TAS equals CAS: 64 / 73 kt from the AFM calibration plot.
    assert.equal(ui.output('.climb-takeoff-gradient'), (takeoffRate * 60 / (64 - 10)).toFixed(0));
    assert.equal(ui.output('.climb-cruise-gradient'), (cruiseRate * 60 / (73 - 10)).toFixed(0));

    ui.set('weights', '.empty-moment', '');
    ui.refresh();
    for (const selector of [
      '.takeoff-speed', '.takeoff-ground', '.takeoff',
      '.landing-ldg-speed', '.landing-ldg-ground', '.landing-ldg',
      '.climb-takeoff-speed', '.climb-takeoff-rate', '.climb-takeoff-gradient',
      '.climb-cruise-speed', '.climb-cruise-rate', '.climb-cruise-gradient',
      '.vg', '.vapp', '.va',
    ]) assert.equal(ui.output(selector), '', `${selector}: stale value after invalid loading`);
  });
});

test('invalid loading clears every chart trace and valid loading redraws it', () => {
  withChartTraces(traces => withPerformanceUI(ui => {
    ui.setMass(2205);
    ui.refresh();
    const before = Object.fromEntries(Object.entries(traces).map(([name, read]) => {
      assert.ok(read().some(Boolean), `${name}: expected a visible starting trace`);
      return [name, read()];
    }));
    for (const [selector, invalid] of [
      ['.empty-mass', ''], ['.empty-moment', '300000'],
      ['.oil-missing', '9'], ['.fuel-vol', '41'], ['.baggage-std-mass', '67'],
    ]) {
      const valid = ui.input(selector);
      ui.set('weights', selector, invalid);
      ui.refresh();
      assert.equal(ui.output('.takeoff'), '');
      for (const [name, read] of Object.entries(traces)) {
        assert.ok(read().every(value => value === ''), `${selector}: stale ${name} trace`);
      }
      ui.set('weights', selector, valid);
      ui.refresh();
      for (const [name, read] of Object.entries(traces)) {
        assert.deepEqual(read(), before[name], `${selector}: ${name} did not recover`);
      }
    }
    ui.setMass(2400);
    ui.refresh();
    for (const [name, read] of Object.entries(traces)) {
      assert.ok(read().some(Boolean), `${name}: new loading has no trace`);
      assert.notDeepEqual(read(), before[name], `${name}: trace did not follow new loading`);
    }
  }));
});

test('unavailable field results clear partial traces without clearing valid climb traces', () => {
  withChartTraces(traces => withPerformanceUI(ui => {
    ui.setMass(2205);
    ui.refresh();
    const before = Object.fromEntries(Object.entries(traces).map(([name, read]) => [name, read()]));
    for (const [selector, invalid, valid] of [
      ['.headwind', '-1', '0'], ['.obst', '51', '50'],
    ]) {
      ui.set('env', selector, invalid);
      ui.refresh();
      for (const name of ['takeoff', 'landing']) {
        assert.ok(traces[name]().every(value => value === ''), `${selector}: partial ${name} trace`);
      }
      assert.equal(ui.output('.takeoff'), '');
      assert.equal(ui.output('.landing-ldg'), '');
      for (const name of ['takeoffClimb', 'cruiseClimb']) {
        assert.deepEqual(traces[name](), before[name], `${selector}: valid ${name} trace changed`);
      }
      ui.set('env', selector, valid);
      ui.refresh();
      for (const [name, read] of Object.entries(traces)) assert.deepEqual(read(), before[name]);
    }
  }));
});

test('invalid landing fuel clears only the landing trace and restoring fuel redraws it', () => {
  withChartTraces(traces => withPerformanceUI(ui => {
    ui.setMass(2205);
    ui.refresh();
    const before = Object.fromEntries(Object.entries(traces).map(([name, read]) => [name, read()]));
    ui.set('weights', '.landing-fuel', '21');
    ui.refresh();
    assert.equal(ui.output('.landing-ldg'), '');
    assert.ok(traces.landing().every(value => value === ''), 'partial landing trace remains');
    for (const name of ['takeoff', 'takeoffClimb', 'cruiseClimb']) {
      assert.deepEqual(traces[name](), before[name], `${name}: unrelated trace changed`);
    }
    ui.set('weights', '.landing-fuel', '');
    ui.refresh();
    assert.deepEqual(traces.landing(), before.landing);
  }));
});

test('chart boundary notes follow valid departure and landing results and clear on correction', () => {
  withPerformanceUI(ui => {
    const selectors = ['.takeoff-chart-limits', '.landing-chart-limits',
      '.climb-takeoff-chart-limits', '.climb-cruise-chart-limits'];
    ui.setMass(1900);
    ui.set('weights', '.landing-fuel', '0');
    ui.set('env', '.headwind', '25');
    ui.refresh();
    assert.equal(ui.output('.takeoff-chart-limits'), 'Chart headwind limited to 20 kt.');
    assert.equal(ui.output('.landing-chart-limits'),
      'Chart mass limited to 1,874 lb. Chart headwind limited to 20 kt.');
    for (const selector of selectors.slice(2)) {
      assert.equal(ui.output(selector), 'Chart mass limited to 2,094 lb.');
    }
    assert.equal(ui.output('.total-mass'), '1900.00');
    assert.equal(ui.input('.landing-fuel'), '0');

    // An unsupported obstacle clears its distance/trace, but the valid ground
    // roll still uses the stated reference and must keep its note.
    ui.set('env', '.obst', '51');
    ui.refresh();
    assert.equal(ui.output('.takeoff'), '');
    assert.notEqual(ui.output('.takeoff-ground'), '');
    assert.equal(ui.output('.takeoff-chart-limits'), 'Chart headwind limited to 20 kt.');
    ui.set('env', '.obst', '50');

    ui.set('weights', '.landing-fuel', '21');
    ui.refresh();
    assert.equal(ui.output('.landing-chart-limits'), '');
    assert.equal(ui.output('.takeoff-chart-limits'), 'Chart headwind limited to 20 kt.');
    ui.set('weights', '.landing-fuel', '0');

    ui.set('env', '.headwind', '-1');
    ui.refresh();
    for (const selector of selectors.slice(0, 2)) assert.equal(ui.output(selector), '');
    for (const selector of selectors.slice(2)) assert.notEqual(ui.output(selector), '');
    ui.set('env', '.headwind', '25');

    ui.set('env', '.oat', '51');
    ui.refresh();
    for (const selector of selectors) assert.equal(ui.output(selector), '');
    ui.set('env', '.oat', '15');
    ui.refresh();
    for (const selector of selectors) assert.notEqual(ui.output(selector), '');

    const moment = ui.input('.empty-moment');
    ui.set('weights', '.empty-moment', '');
    ui.refresh();
    for (const selector of selectors) assert.equal(ui.output(selector), '');
    ui.set('weights', '.empty-moment', moment);
    ui.refresh();
    for (const selector of selectors) assert.notEqual(ui.output(selector), '');

    ui.setMass(2400);
    ui.set('weights', '.landing-fuel', '');
    ui.set('env', '.headwind', '0');
    ui.refresh();
    for (const selector of selectors) assert.equal(ui.output(selector), '');
    ui.set('env', '.field-alt', '-100');
    ui.refresh();
    for (const selector of selectors) {
      assert.equal(ui.output(selector), 'Chart pressure altitude limited to 0 ft.');
    }
  });
});

test('loading UI rejects the oil-induced aft-CG crossing and incompatible baggage', () => {
  withPerformanceUI(ui => {
    ui.setMass(2200);
    // Full-oil moment independently chosen for 2200 lb at 101.95 in.
    ui.set('weights', '.empty-moment', '198259.3');
    ui.refresh();
    assert.equal(ui.output('.cg'), '101.95');
    assert.notEqual(ui.output('.takeoff'), '');
    ui.set('weights', '.oil-missing', '2');
    ui.refresh();
    assert.equal(ui.output('.total-mass'), '2196.28');
    assert.equal(ui.output('.cg'), '102.06>>');
    assert.equal(ui.output('.takeoff'), '');
    assert.match(ui.output('.loading-status'), /CG is outside/);
    ui.set('weights', '.oil-missing', '0');
    ui.setMass(2205);
    ui.set('weights', '.baggage-config', 'extended');
    ui.set('weights', '.baggage-ext-forward-mass', '60');
    ui.set('weights', '.baggage-ext-aft-mass', '40');
    ui.refresh();
    assert.notEqual(ui.output('.takeoff'), '');
    ui.set('weights', '.baggage-std-mass', '1');
    ui.refresh();
    assert.equal(ui.output('.takeoff'), '');
    assert.match(ui.output('.loading-status'), /uninstalled/);
    ui.set('weights', '.baggage-std-mass', '0');
    ui.set('weights', '.baggage-ext-forward-mass', '0');
    ui.set('weights', '.baggage-ext-aft-mass', '0');
    ui.setMass(1600);
    ui.refresh();
    assert.equal(ui.output('.takeoff-speed'), '');
    assert.match(ui.output('.loading-status'), /1,720 lb/);
  });
});

test('landing UI uses landing fuel and gear limits independently of takeoff MAM', () => {
  withPerformanceUI(ui => {
    ui.setMass(2500);
    ui.refresh();
    const takeoff = ui.output('.takeoff');
    const originalLanding = ui.output('.landing-ldg');
    const departureVapp = ui.output('.vapp');
    assert.match(ui.output('.landing-status'), /2500.00 lb \/ limit 2407 lb: OVER LIMIT/);
    ui.set('weights', 'input[name="modified-mlg"]', true);
    ui.refresh();
    assert.match(ui.output('.landing-status'), /limit 2535 lb: within landing limit/);
    assert.equal(ui.output('.landing-ldg'), originalLanding);
    ui.set('weights', 'input[name="modified-mlg"]', false);
    ui.set('weights', '.landing-fuel', '0');
    ui.refresh();
    assert.match(ui.output('.landing-status'), /2379.80 lb \/ limit 2407 lb: within landing limit/);
    assert.equal(ui.output('.landing-ldg'), String(calculate('landing', 0, 15, 2379.8, 0, 50)));
    assert.equal(ui.output('.landing-ldg-speed'), '68');
    assert.equal(ui.output('.takeoff'), takeoff);
    // Aircraft Data intentionally uses departure loading, independently of
    // the optional landing-fuel estimate in Field Performance.
    assert.equal(ui.output('.vapp'), departureVapp);
    ui.set('weights', '.landing-fuel', '21');
    ui.refresh();
    for (const selector of ['.landing-ldg', '.landing-ldg-ground', '.landing-ldg-speed']) {
      assert.equal(ui.output(selector), '');
    }
    assert.match(ui.output('.landing-status'), /Landing fuel must/);
    assert.equal(ui.output('.takeoff'), takeoff);
    assert.equal(ui.output('.vapp'), departureVapp);
    ui.set('weights', '.landing-fuel', '');
    ui.refresh();
    assert.equal(ui.output('.landing-ldg'), originalLanding);
  });
});

test('saved loading retains new fields and migrates old links without accepting mixed baggage', async () => {
  await withPerformanceUI(async ui => {
    ui.setMass(2400);
    ui.set('weights', '.oil-missing', '2');
    ui.set('weights', '.landing-fuel', '10');
    ui.set('weights', '.baggage-config', 'extended');
    ui.set('weights', '.baggage-ext-forward-mass', '20');
    ui.set('weights', 'input[name="modified-mlg"]', true);
    const saved = await ui.save();
    ui.set('weights', '.oil-missing', '0');
    await ui.restore(saved);
    assert.equal(ui.input('.oil-missing'), '2');
    assert.equal(ui.input('.landing-fuel'), '10');
    assert.equal(ui.input('.baggage-config'), 'extended');
    assert.equal(ui.checked('modified-mlg'), true);
    const legacy = JSON.parse(saved);
    for (const key of ['oil-missing', 'landing-fuel', 'baggage-config', 'modified-mlg']) delete legacy[key];
    await ui.restore(JSON.stringify(legacy));
    assert.equal(ui.input('.oil-missing'), '0');
    assert.equal(ui.input('.landing-fuel'), '');
    assert.equal(ui.input('.baggage-config'), 'extended');
    assert.equal(ui.checked('modified-mlg'), false);
    legacy['baggage-std-mass'] = '10';
    await ui.restore(JSON.stringify(legacy));
    assert.equal(ui.input('.baggage-std-mass'), '10');
    assert.match(ui.output('.loading-status'), /uninstalled/);
    assert.equal(ui.output('.takeoff'), '');
  });
});

test('cold maximum-mass takeoff and climb follow the AFM graphic reference condition', () => {
  // Visually read AFM 5-13 / 5-15: MSL, -20 C, 1200 kg. No mass or
  // wind correction is needed; the original first-curve clipping was wrong.
  assertNear(calculate('takeoff', 0, -20, 2646, 0, 0), 210 * 3.28084, 20, 'ground roll');
  assertNear(calculate('takeoffClimb', 0, -20, 2646), 1140, 20, 'takeoff climb');
});

test('landing below the mass-curve family uses a printed upper bound and retains the mass increase', () => {
  // AFM 5-21 lowest printed mass curve: at 1200 kg its exit is about
  // 670 m over 50 ft and the subsequent obstacle panel gives about 310 m
  // ground roll. This is a conservative graphical bound, not a new 6% formula.
  assertNear(calculate('landing', 0, 15, 2646, 0, 50), 670 * 3.28084, 25, '50 ft bound');
  assertNear(calculate('landing', 0, 15, 2646, 0, 0), 310 * 3.28084, 25, 'ground bound');
  for (const obstacle of [0, 50]) {
    const low = calculate('landing', 0, 15, 2535, 0, obstacle);
    const high = calculate('landing', 0, 15, 2646, 0, obstacle);
    assert.ok(high > low * 1.04, `mass increase lost at obstacle ${obstacle}`);
    assertFiniteNondecreasing([2535, 2560, 2600, 2646].map(mass =>
      calculate('landing', 0, 15, mass, 0, obstacle)), 'landing mass curve');
  }
});

test('the landing mass bound never shortens a previously available distance', () => {
  let increased = 0;
  for (const altitude of [0, 2000, 5000, 8000, 10000]) {
    for (const oat of [-20, 0, 15, 30, 50]) {
      for (const mass of [1874, 2094, 2205, 2535, 2646]) {
        for (const wind of [0, 10, 20]) {
          for (const obstacle of [0, 25, 50]) {
            const inputs = [altitude, oat, mass, wind, obstacle];
            const previous = calculate('landingWithoutMassBound', ...inputs);
            const bounded = calculate('landing', ...inputs);
            if (Number.isFinite(previous)) {
              assert.ok(bounded >= previous, `nonconservative landing bound: ${inputs}`);
              if (bounded > previous) increased++;
            } else assert.equal(Number.isNaN(bounded), true);
          }
        }
      }
    }
  }
  assert.ok(increased > 0, 'the boundary cases must exercise the new bound');
});

test('original chart initialization survives an optional side-tool failure', () => {
  vm.runInContext(`
    takeoffCalc = undefined;
    landingCalc = undefined;
    takeoffClimbCalc = undefined;
    cruiseClimbCalc = undefined;
    globalThis.savedToolsInitialize = FlightTools.initialize;
    FlightTools.initialize = () => { throw new Error('simulated tool failure'); };
  `, context);
  try {
    assert.equal(loadHandlers.length, 1);
    loadHandlers[0]();
  } finally {
    vm.runInContext('FlightTools.initialize = globalThis.savedToolsInitialize;', context);
  }
  assert.deepEqual(
    JSON.parse(vm.runInContext(`JSON.stringify([
      typeof takeoffCalc,
      typeof landingCalc,
      typeof takeoffClimbCalc,
      typeof cruiseClimbCalc,
    ])`, context)),
    ['function', 'function', 'function', 'function'],
  );
});

test('inline shadow-root charts preserve representative original SVG calculations', () => {
  const cases = [
    ['takeoff', [2000, 15, 2205, 10, 0]],
    ['takeoff', [2000, 15, 2205, 10, 50]],
    ['landing', [2000, 15, 2205, 10, 0]],
    ['landing', [2000, 15, 2205, 10, 50]],
    ['takeoffClimb', [0, 15, 2205]],
    ['takeoffClimb', [6000, 0, 2400]],
    ['cruiseClimb', [0, 15, 2205]],
    ['cruiseClimb', [6000, 0, 2400]],
  ];
  for (const [name, inputs] of cases) {
    assert.equal(
      calculate(`${name}Inline`, ...inputs),
      calculate(name, ...inputs),
      `${name}: ${inputs.join(', ')}`,
    );
  }
});

test('configured AFM nomograph axes and curves retain their exact digitized geometry', () => {
  const geometry = chartStructure.map(chart => ({
    ...chart,
    steps: chart.steps.map(step => ({
      ...step,
      paths: [step.x, step.y, ...step.curves].map(id => {
        const path = chartDocuments[chart.doc].elements.get(id);
        assert.ok(path, `${chart.doc}: missing configured path ${id}`);
        return [id, tokenizePath(path.pathData)];
      }),
    })),
  }));
  assert.equal(
    digest(geometry),
    '08bbd7211f1f9280155ef3a85404ea3ac6c523350a297987fd2fe538c001a741',
  );
});

test('distance and climb outputs round in the conservative direction', () => {
  assert.equal(vm.runInContext('takeoffChart.output(0.10001)', context), 755);
  assert.equal(vm.runInContext('landingChart.output(0.10001)', context), 755);
  assert.equal(vm.runInContext('takeoffClimbChart.output(0.2501)', context), 1199);
  assert.equal(vm.runInContext('cruiseClimbChart.output(0.2501)', context), 1199);
});

const assertNondecreasing = (values, label) => {
  for (let index = 1; index < values.length; index++) {
    assert.ok(values[index - 1] <= values[index], `${label}: ${values.join(', ')}`);
  }
};

const assertNonincreasing = (values, label) => {
  for (let index = 1; index < values.length; index++) {
    assert.ok(values[index - 1] >= values[index], `${label}: ${values.join(', ')}`);
  }
};

const getContiguousFiniteRegion = (values, label) => {
  const firstFiniteIndex = values.findIndex(Number.isFinite);
  if (firstFiniteIndex === -1) {
    return [];
  }
  let lastFiniteIndex = values.length - 1;
  while (!Number.isFinite(values[lastFiniteIndex])) {
    lastFiniteIndex--;
  }
  const finiteRegion = values.slice(firstFiniteIndex, lastFiniteIndex + 1);
  assert.ok(
    finiteRegion.every(Number.isFinite),
    `${label}: unsupported hole inside charted region: ${values.join(', ')}`,
  );
  return finiteRegion;
};

const assertFiniteNondecreasing = (values, label) => {
  const finiteValues = getContiguousFiniteRegion(values, label);
  assert.ok(finiteValues.length >= 2, `${label}: insufficient charted values`);
  assertNondecreasing(finiteValues, label);
};

const assertFiniteNonincreasing = (values, label) => {
  const finiteValues = getContiguousFiniteRegion(values, label);
  assert.ok(finiteValues.length >= 2, `${label}: insufficient charted values`);
  assertNonincreasing(finiteValues, label);
};

test('finite interpolation results cannot contain unsupported holes', () => {
  assert.deepEqual(getContiguousFiniteRegion([NaN, 1, 2, NaN], 'boundary'), [1, 2]);
  assert.throws(
    () => getContiguousFiniteRegion([1, NaN, 2], 'hole'),
    /unsupported hole inside charted region/,
  );
});

test('all configured SVG curves satisfy the interpolation search assumptions', () => {
  for (const chart of chartStructure) {
    const document = chartDocuments[chart.doc];
    for (const step of chart.steps) {
      for (const curveId of step.curves) {
        const curve = document.elements.get(curveId);
        const length = curve.getTotalLength();
        const points = Array.from({ length: 129 }, (_, index) =>
          curve.getPointAtLength(length * index / 128));
        const xDirection = Math.sign(points.at(-1).x - points[0].x);
        const yDirection = Math.sign(points.at(-1).y - points[0].y);
        assert.notEqual(xDirection, 0, `${chart.doc}/${step.name}/${curveId}: vertical curve`);
        for (let index = 1; index < points.length; index++) {
          assert.ok(
            xDirection * (points[index].x - points[index - 1].x) >= -1e-7,
            `${chart.doc}/${step.name}/${curveId}: x reverses`,
          );
          assert.ok(
            yDirection === 0 ||
              yDirection * (points[index].y - points[index - 1].y) >= -1e-7,
            `${chart.doc}/${step.name}/${curveId}: y reverses`,
          );
        }
      }
    }
  }
});

test('take-off obstacle curves stay ordered and never intersect', () => {
  const document = chartDocuments.takeoff;
  const axis = document.elements.get('path1962');
  const axisStartX = axis.getPointAtLength(0).x;
  const axisEndX = axis.getPointAtLength(axis.getTotalLength()).x;
  const obstacleStep = chartStructure
    .find((chart) => chart.doc === 'takeoff')
    .steps.find((step) => step.name === 'obst');
  const curves = obstacleStep.curves.map((id) => document.elements.get(id));
  for (let sample = 0; sample <= 100; sample++) {
    const canvasX = axisStartX + (axisEndX - axisStartX) * sample / 100;
    const values = curves.map((curve) => pointAtCanvasX(curve, canvasX).y);
    for (let index = 1; index < values.length; index++) {
      assert.ok(
        values[index - 1] < values[index],
        `obstacle curves intersect at x=${canvasX}: ${values.join(', ')}`,
      );
    }
  }
});

test('published and worked AFM nomograph references are reproduced', () => {
  const references = [
    ['5.3.6 worked example, ground roll', 'takeoff', [2000, 15, 2205, 10, 0], 558, 25],
    ['5.3.6 worked example, 50 ft', 'takeoff', [2000, 15, 2205, 10, 50], 985, 35],
    ['5.3.7 worked example', 'takeoffClimb', [0, 15, 2205], 1160, 25],
    ['5.3.8 worked example', 'cruiseClimb', [0, 15, 2205], 1050, 25],
    ['5.3.10 worked example, ground roll', 'landing', [2000, 15, 2205, 10, 0], 624, 25],
    // The embedded vector trace reads about 13 m conservatively above the
    // printed worked-example result of 405 m.
    ['5.3.10 worked example, 50 ft', 'landing', [2000, 15, 2205, 10, 50], 1329, 50],
    // Page 5-19's 352 m note conflicts with the page 5-21 nomograph, which
    // reads approximately 285 m at the same MSL/ISA and 1150 kg condition.
    // Preserve the plotted value because this calculator explicitly traces
    // the nomograph; retain the non-conflicting 638 m note immediately below.
    ['5.3.10 MSL/ISA nomograph, ground roll', 'landing', [0, 15, 2535, 0, 0], 935, 40],
    ['5.3.10 MSL/ISA benchmark, 50 ft', 'landing', [0, 15, 2535, 0, 50], 2093, 60],
  ];
  for (const [label, chart, inputs, expected, tolerance] of references) {
    assertNear(calculate(chart, ...inputs), expected, tolerance, label);
  }
});

test('chart checksums detect changes after the independent reference and bound checks', () => {
  const altitudes = [0, 2000, 4000, 6000, 8000, 10000];
  const temperatures = [-20, 0, 15, 30, 50];
  const masses = [1874, 2205, 2535, 2646];
  const winds = [0, 10, 20];
  const obstacles = [0, 25, 50];
  const result = {};

  for (const chart of ['takeoff', 'landing']) {
    const samples = [];
    for (const altitude of altitudes) {
      for (const temperature of temperatures) {
        for (const mass of masses) {
          for (const wind of winds) {
            for (const obstacle of obstacles) {
              samples.push(calculate(
                chart,
                altitude,
                temperature,
                mass,
                wind,
                obstacle,
              ));
            }
          }
        }
      }
    }
    assert.equal(samples.length, 1080);
    result[chart] = digest(samples);
  }

  for (const chart of ['takeoffClimb', 'cruiseClimb']) {
    const samples = [];
    for (const altitude of altitudes) {
      for (const temperature of temperatures) {
        for (const mass of masses) {
          samples.push(calculate(chart, altitude, temperature, mass));
        }
      }
    }
    assert.equal(samples.length, 120);
    result[chart] = digest(samples);
  }

  assert.deepEqual(result, {
    takeoff: '38323778ac7bc8976b8fba2cb2540b041e890e032c67b6fd853fdb47abc70b70',
    landing: 'c34cc603c464640ff9d7c57a32e0b24808b84298da9663a0f6bc4b1dba7e31d7',
    // The 1874 lb samples now retain the 2094 lb boundary's climb credit.
    takeoffClimb: '4ba0e59b07e456249bf950c61a3b6d7d712a1036cc934c5dc9c2cfc69bb9b317',
    cruiseClimb: 'b188f71ff6740893aaac375c53a06dec74be99cf6345c97d946c8799d56e8919',
  });
});

test('obstacle-panel reference edges preserve the preceding distance', () => {
  for (const wind of [0, 5, 10, 15, 20]) {
    assertNear(
      calculate('takeoff', 2000, 15, 2205, wind, 0),
      calculate('takeoffNoObst', 2000, 15, 2205, wind),
      1,
      `take-off at ${wind} kt`,
    );
    assertNear(
      calculate('landing', 2000, 15, 2205, wind, 50),
      calculate('landingNoObst', 2000, 15, 2205, wind),
      3,
      `landing at ${wind} kt`,
    );
  }
});

test('correction-panel reference edges preserve input when no boundary bound is needed', () => {
  for (const [chart, referenceObstacle, climb] of [
    ['takeoff', 0, false],
    ['landing', 50, false],
    ['takeoffClimb', undefined, true],
    ['cruiseClimb', undefined, true],
  ]) {
    const pressureResult = calculate(`${chart}Press`, 2000, 15);
    const massResult = calculate(climb ? chart : `${chart}Mass`, 2000, 15, 2646);
    assertNear(massResult, pressureResult, 4, `${chart}: reference mass`);
    if (!climb) {
      const beforeWind = calculate(`${chart}Mass`, 2000, 15, 2646);
      const beforeObstacle = calculate(`${chart}NoObst`, 2000, 15, 2646, 0);
      assertNear(beforeObstacle, beforeWind, 4, `${chart}: zero wind`);
      assertNear(
        calculate(chart, 2000, 15, 2646, 0, referenceObstacle),
        beforeObstacle,
        4,
        `${chart}: obstacle reference`,
      );
    }
  }
});

test('dense interpolation grids contain no unsupported holes or performance reversal', () => {
  let comparisons = 0;
  const checkTrend = (values, increasing, label, identityBoundary = null) => {
    let finiteValues;
    if (identityBoundary === 'start') {
      assert.ok(Number.isFinite(values[0]), `${label}: identity result unavailable`);
      finiteValues = [values[0], ...getContiguousFiniteRegion(values.slice(1), label)];
    } else if (identityBoundary === 'end') {
      assert.ok(Number.isFinite(values.at(-1)), `${label}: identity result unavailable`);
      finiteValues = [
        ...getContiguousFiniteRegion(values.slice(0, -1), label),
        values.at(-1),
      ];
    } else {
      finiteValues = getContiguousFiniteRegion(values, label);
    }
    for (let index = 1; index < finiteValues.length; index++) {
      comparisons++;
      const valid = increasing
        ? finiteValues[index - 1] <= finiteValues[index]
        : finiteValues[index - 1] >= finiteValues[index];
      assert.ok(valid, `${label}: ${values.join(', ')}`);
    }
  };
  const altitudes = [0, 2500, 5000, 7500, 10000];
  const temperatures = [-20, -5, 15, 30, 50];
  const masses = [1720, 1873, 1874, 2094, 2205, 2400, 2646];
  const climbMasses = [1720, 1874, 2093, 2094, 2205, 2400, 2646];
  const winds = [0, 5, 10, 15, 20, 21, 40];
  const obstacles = [0, 10, 25, 40, 50];

  for (const chart of ['takeoff', 'landing']) {
    const referenceObstacle = chart === 'takeoff' ? 0 : 50;
    for (const temperature of temperatures) {
      checkTrend(
        altitudes.map((altitude) =>
          calculate(chart, altitude, temperature, 2205, 10, referenceObstacle)),
        true,
        `${chart}: pressure altitude`,
      );
    }
    for (const altitude of altitudes) {
      checkTrend(
        temperatures.map((temperature) =>
          calculate(chart, altitude, temperature, 2205, 10, referenceObstacle)),
        true,
        `${chart}: temperature`,
      );
      checkTrend(
        masses.map((mass) =>
          calculate(chart, altitude, 15, mass, 10, referenceObstacle)),
        true,
        `${chart}: mass`,
      );
      checkTrend(
        winds.map((wind) =>
          calculate(chart, altitude, 15, 2205, wind, referenceObstacle)),
        false,
        `${chart}: headwind`,
      );
      checkTrend(
        obstacles.map((obstacle) =>
          calculate(chart, altitude, 15, 2205, 10, obstacle)),
        true,
        `${chart}: obstacle`,
        chart === 'takeoff' ? 'start' : 'end',
      );
    }
  }

  for (const chart of ['takeoffClimb', 'cruiseClimb']) {
    for (const temperature of temperatures) {
      checkTrend(
        altitudes.map((altitude) => calculate(chart, altitude, temperature, 2205)),
        false,
        `${chart}: pressure altitude`,
      );
    }
    for (const altitude of altitudes) {
      checkTrend(
        temperatures.map((temperature) => calculate(chart, altitude, temperature, 2205)),
        false,
        `${chart}: temperature`,
      );
      checkTrend(
        [...climbMasses].reverse().map((mass) => calculate(chart, altitude, 15, mass)),
        true,
        `${chart}: lighter mass`,
      );
    }
  }
  assert.ok(comparisons >= 250, `expected broad grid coverage, got ${comparisons}`);
});

test('take-off corrections move only in their AFM directions', () => {
  assertFiniteNondecreasing(
    [1874, 2205, 2646].map((mass) => calculate('takeoff', 2000, 15, mass, 0, 50)),
    'heavier mass must not shorten take-off distance',
  );
  const winds = [0, 5, 10, 15, 20];
  const groundRolls = winds.map((wind) => calculate('takeoff', 2000, 15, 2205, wind, 0));
  const distancesOver50 = winds.map((wind) =>
    calculate('takeoff', 2000, 15, 2205, wind, 50));
  assertFiniteNonincreasing(
    groundRolls,
    'headwind must not lengthen take-off ground roll',
  );
  assertFiniteNonincreasing(
    distancesOver50,
    `headwind must not lengthen take-off 50 ft distance (ground rolls: ${groundRolls.join(', ')})`,
  );
  assertFiniteNondecreasing(
    [0, 10, 25, 40, 50].map((obstacle) =>
      calculate('takeoff', 2000, 15, 2205, 10, obstacle)),
    'higher obstacle must not shorten take-off distance',
  );
});

test('take-off obstacle clamp discards only unsupported headwind credit', () => {
  const rawHighWind = calculate('takeoffUnclamped', 2000, 15, 2205, 20, 50);
  const boundedHighWind = calculate('takeoff', 2000, 15, 2205, 20, 50);
  const chartedLowerWind = calculate('takeoffUnclamped', 2000, 15, 2205, 15, 50);
  const zeroWind = calculate('takeoffUnclamped', 2000, 15, 2205, 0, 50);
  assert.equal(Number.isNaN(rawHighWind), true);
  assert.ok(Number.isFinite(boundedHighWind));
  assert.ok(boundedHighWind <= chartedLowerWind);
  assert.ok(boundedHighWind <= zeroWind);
  assert.ok(boundedHighWind > calculate('takeoffUnclamped', 2000, 15, 2205, 20, 0));
});

test('landing corrections move only in their AFM directions', () => {
  assertNondecreasing(
    [1874, 2205, 2646].map((mass) => calculate('landing', 2000, 15, mass, 0, 50)),
    'heavier mass must not shorten landing distance',
  );
  assertNonincreasing(
    [0, 5, 10, 15, 20].map((wind) => calculate('landing', 2000, 15, 2205, wind, 50)),
    'headwind must not lengthen landing distance',
  );
  assertNondecreasing(
    [0, 10, 25, 40, 50].map((obstacle) =>
      calculate('landing', 2000, 15, 2205, 10, obstacle)),
    'higher obstacle must not shorten landing distance',
  );
});

test('climb interpolation retains the lightest charted mass credit below its boundary', () => {
  for (const chart of ['takeoffClimb', 'cruiseClimb']) {
    const rates = [2646, 2535, 2400, 2205, 2094, 2093, 1874, 1720].map((mass) =>
      calculate(chart, 6000, 0, mass));
    assertNondecreasing(rates, `${chart}: heavier-to-lighter mass must not reduce climb rate`);

    const boundaryRate = calculate(chart, 10000, 5, 2094);
    const lightFallback = calculate(chart, 10000, 5, 2000);
    assert.equal(lightFallback, boundaryRate);
    assert.ok(Number.isFinite(lightFallback));
  }
  assert.equal(calculate('takeoffClimb', 0, 15, 2093), 1241);
  assert.equal(calculate('cruiseClimb', 0, 15, 2093), 1128);
});

test('favorable mass and headwind limits retain exactly the nearest chart reference', () => {
  for (const altitude of [0, 2000, 6000, 10000]) {
    for (const oat of [-20, 15, 30, 50]) {
      for (const chart of ['takeoff', 'landing']) {
        for (const obstacle of [0, 25, 50]) {
          const reference = calculate(chart, altitude, oat, 1874, 20, obstacle);
          for (const mass of [1720, 1800, 1873.99, 1874]) {
            for (const wind of [20, 20.01, 21, 40]) {
              assert.equal(calculate(chart, altitude, oat, mass, wind, obstacle), reference,
                `${chart}: boundary mass/wind at ${[altitude, oat, mass, wind, obstacle]}`);
            }
          }
        }
      }
      for (const chart of ['takeoffClimb', 'cruiseClimb']) {
        const reference = calculate(chart, altitude, oat, 2094);
        for (const mass of [1720, 1874, 2093.99]) {
          assert.equal(calculate(chart, altitude, oat, mass), reference,
            `${chart}: boundary mass at ${[altitude, oat, mass]}`);
        }
      }
    }
  }
  assert.equal(calculate('takeoff', 0, 15, 2205, 21, 50), 882);
  assert.equal(calculate('landing', 0, 15, 2205, 21, 50), 893);
});

test('limited chart traces end at the same references as their boundary calculations', () => {
  withChartTraces(traces => {
    for (const [chart, bounded, reference] of [
      ['takeoff', [2000, 15, 1800, 25, 50], [2000, 15, 1874, 20, 50]],
      ['landing', [2000, 15, 1800, 25, 0], [2000, 15, 1874, 20, 0]],
      ['takeoffClimb', [0, 15, 2093], [0, 15, 2094]],
      ['cruiseClimb', [0, 15, 2093], [0, 15, 2094]],
    ]) {
      const expected = calculate(chart, ...reference);
      const expectedTrace = traces[chart]();
      assert.ok(expectedTrace.some(Boolean));
      assert.equal(calculate(chart, ...bounded), expected);
      assert.deepEqual(traces[chart](), expectedTrace, `${chart}: trace must stop at the used boundary`);
    }
  });
});

test('favorable input limits do not admit invalid mass, adverse inputs or truncated pressure curves', () => {
  for (const chart of ['takeoff', 'landing', 'takeoffClimb', 'cruiseClimb']) {
    for (const mass of [-1, 0, 2646.01, NaN, Infinity]) {
      assert.ok(Number.isNaN(calculate(chart, 2000, 15, mass, 25, 50)), `${chart}: mass ${mass}`);
    }
    for (const [altitude, oat] of [[10001, 15], [10000, 50], [2000, -21], [2000, 51]]) {
      assert.ok(Number.isNaN(calculate(chart, altitude, oat, 1800, 25, 50)),
        `${chart}: unsupported pressure/temperature ${altitude}/${oat}`);
    }
  }
  for (const chart of ['takeoff', 'landing']) {
    for (const wind of [-0.01, -10, NaN, Infinity]) {
      assert.ok(Number.isNaN(calculate(chart, 2000, 15, 1800, wind, 50)));
    }
    for (const obstacle of [-1, 51]) {
      assert.ok(Number.isNaN(calculate(chart, 2000, 15, 1800, 25, obstacle)));
    }
  }
});

test('nomographs reject environmental extrapolation and unsafe corrections', () => {
  assert.equal(Number.isNaN(calculate('takeoff', Infinity, 15, 2205, 10, 50)), true);
  assert.equal(Number.isNaN(calculate('takeoff', 2000, NaN, 2205, 10, 50)), true);
  assert.equal(Number.isNaN(calculate('takeoff', 10001, 15, 2205, 10, 50)), true);
  assert.equal(Number.isNaN(calculate('landing', 2000, 51, 2205, 10, 50)), true);
  assert.equal(Number.isNaN(calculate('takeoff', 10000, 50, 2205, 10, 50)), true);
  assert.equal(Number.isNaN(calculate('landing', 10000, 50, 2205, 10, 50)), true);
  assert.equal(Number.isNaN(calculate('takeoffClimb', 10000, 50, 2205)), true);
  assert.ok(Number.isFinite(calculate('takeoffClimb', 10000, 5, 2205)));
  assert.equal(Number.isNaN(calculate('takeoff', 2000, 15, 2205, 10, 51)), true);
  assert.equal(Number.isNaN(calculate('takeoff', 2000, 15, 2700, 10, 50)), true);
});
