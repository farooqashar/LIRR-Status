// Tests for the page's departures/arrivals lists. Runs the <script> from src.html in a
// node:vm context with a minimal DOM stub, then renders fixture trains (no live MTA data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const html = fs
  .readFileSync(new URL('src.html', root), 'utf8')
  .replace('__STATIONS__', fs.readFileSync(new URL('stations.json', root), 'utf8').trim());
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

const fakeEl = () => ({
  innerHTML: '',
  textContent: '',
  className: '',
  value: '',
  title: '',
  disabled: false,
  tabIndex: 0,
  classList: { toggle: () => false },
  setAttribute() {},
  addEventListener() {},
  querySelectorAll: () => [],
  parentNode: {},
});

// Loads the page for ?from=..&to=.. and returns a function that renders the given trains.
const page = (from, to) => {
  const els = new Map();
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    location: new URL(`https://lirr.test/?from=${from}&to=${to}`),
    history: { replaceState() {} },
    document: {
      getElementById: (id) => els.get(id) ?? els.set(id, fakeEl()).get(id),
      addEventListener() {},
      activeElement: null,
      hidden: false,
      title: '',
    },
    fetch: () => new Promise(() => {}), // load() never resolves; tests set `data` directly
    AbortController,
    setInterval() {},
    console,
  });
  vm.runInContext(script, ctx);
  return (trains, mode = 'dep') => {
    ctx.fixture = { station: from, fetchedAt: Math.floor(Date.now() / 1000), trains, alerts: [] };
    vm.runInContext(`mode = ${JSON.stringify(mode)}; data = fixture; render();`, ctx);
    return parse(els.get('list').innerHTML);
  };
};

const text = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
const parse = (listHtml) =>
  listHtml
    .split('<div class="train ')
    .slice(1)
    .map((card) => ({
      id: card.match(/data-id="([^"]*)"/)[1],
      dest: text(card.match(/<div class="dest">([\s\S]*?)<\/div>/)[1]),
      count: text(card.match(/<span>(\d+ stops?[^<]*)<\/span>/)?.[1] ?? ''),
      stops: text(card.match(/<div class="stops"[^>]*>([\s\S]*?)<\/div>/)[1]),
    }));

// Port Jefferson branch, full route origin -> terminus, as the arrivals view expects.
const EAST = ['NYK', 'WDD', 'JAM', 'MIN', 'HVL', 'SYT', 'CSH', 'HUN', 'GWN', 'NPT', 'KPK', 'STN', 'SJM', 'PJN'];
const WEST = [...EAST].reverse();
const soon = (min) => Math.floor(Date.now() / 1000) + min * 60;
const train = (id, stops, dir, min) => ({
  id, num: id, time: soon(min), dir, branch: 'PJ', stops,
  track: null, schedTrack: null, trackChange: false, nonstandard: false,
  canceled: false, held: false, otp: null, otpAt: null, peak: false,
});
const fixture = [
  train('W1', WEST, 'W', 5), // Port Jefferson -> Penn, passes Huntington
  train('E1', EAST, 'E', 10), // Penn -> Port Jefferson, passes Huntington
  train('W2', ['HUN', 'CSH', 'SYT', 'HVL', 'JAM', 'NYK'], 'W', 15), // starts at Huntington
  train('E2', ['NYK', 'WDD', 'JAM', 'HVL', 'SYT', 'CSH', 'HUN'], 'E', 20), // ends at Huntington
];

test('HUN -> Penn lists only westbound trains, counting stops after Huntington', () => {
  const cards = page('HUN', 'NYK')(fixture);
  assert.deepEqual(cards.map((c) => c.id), ['W1', 'W2']);
  assert.deepEqual(cards[0], {
    id: 'W1',
    dest: 'Penn Station',
    count: '7 stops to Penn',
    stops: 'Stops: Cold Spring Harbor · Syosset · Hicksville · Mineola · Jamaica · Woodside · Penn Station',
  });
  assert.equal(cards[1].count, '5 stops to Penn');
  assert.equal(cards[1].stops, 'Stops: Cold Spring Harbor · Syosset · Hicksville · Jamaica · Penn Station');
});

test('HUN -> Port Jefferson lists only eastbound trains, counting stops after Huntington', () => {
  const cards = page('HUN', 'PJN')(fixture);
  assert.deepEqual(cards.map((c) => c.id), ['E1']);
  assert.deepEqual(cards[0], {
    id: 'E1',
    dest: 'Port Jefferson',
    count: '6 stops to Port Jefferson',
    stops: 'Stops: Greenlawn · Northport · Kings Park · Smithtown · St. James · Port Jefferson',
  });
});

test('HUN -> Any destination lists both directions with only the stops ahead', () => {
  const cards = page('HUN', '')(fixture);
  assert.deepEqual(cards.map((c) => [c.id, c.dest, c.count]), [
    ['W1', 'Penn Station', '7 stops'],
    ['E1', 'Port Jefferson', '6 stops'],
    ['W2', 'Penn Station', '5 stops'],
  ]);
  for (const c of cards) assert.doesNotMatch(c.stops, /Huntington/);
  assert.doesNotMatch(cards[0].stops, /Northport|Port Jefferson/);
  assert.doesNotMatch(cards[1].stops, /Syosset|Penn Station/);
});

test('a mid-route station toward the same terminal excludes trains already past it', () => {
  // From Syosset to Penn: E1 passes Penn before Syosset, so only the westbound trains qualify.
  const cards = page('SYT', 'NYK')(fixture);
  assert.deepEqual(cards.map((c) => [c.id, c.count]), [['W1', '5 stops to Penn'], ['W2', '3 stops to Penn']]);
});

test('Arrivals at HUN show only trains ending there, unchanged', () => {
  const cards = page('HUN', 'NYK')(fixture, 'arr');
  assert.deepEqual(cards, [
    {
      id: 'E2',
      dest: 'From Penn Station',
      count: '',
      stops: 'Route: Penn Station · Woodside · Jamaica · Hicksville · Syosset · Cold Spring Harbor',
    },
  ]);
});

test('terminal station: trains whose stops omit the queried station are counted as before', () => {
  // If upstream lists only the stops after `from`, nothing is dropped from the front.
  const cards = page('NYK', 'HUN')([train('E3', ['WDD', 'JAM', 'HVL', 'SYT', 'CSH', 'HUN', 'GWN'], 'E', 5)]);
  assert.deepEqual(cards.map((c) => [c.id, c.count]), [['E3', '6 stops to Huntington']]);
  assert.match(cards[0].stops, /^Stops: Woodside · /);
});

test('terminal station: the origin itself is not counted as a stop', () => {
  const cards = page('NYK', 'HUN')([train('E1', EAST, 'E', 5), train('W1', WEST, 'W', 6)]);
  assert.deepEqual(cards.map((c) => [c.id, c.count]), [['E1', '7 stops to Huntington']]);
  assert.match(cards[0].stops, /^Stops: Woodside · /);
});
