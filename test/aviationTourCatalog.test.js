const test = require('node:test');
const assert = require('node:assert/strict');
const { catalog, legacyCgas, cgasGrandTour, grandBaseTour } = require('../config/aviationTours');
const { completionFromVisits, loadTour } = require('../utils/cgas');

function configuredCodes(tour) {
  return tour.stations.map(station => station.airportCodes[0]).sort();
}

test('each version retains its own complete aviation base requirements', () => {
  const airStationCodes = [
    'KACV', 'KACY', 'KAST', 'KCRP', 'KDCA', 'KECG', 'KEFD', 'KFMH', 'KMCC', 'KMTC',
    'KNBG', 'KNTD', 'KNOW', 'KOPF', 'KOTH', 'KPIE', 'KSFO', 'KSVN', 'KTVC', 'PADQ',
    'PASI', 'PHJR', 'TJBQ',
  ].sort();
  assert.equal(catalog.length, 26);
  assert.deepEqual(configuredCodes(cgasGrandTour), airStationCodes);
  assert.deepEqual(configuredCodes(grandBaseTour), [...airStationCodes, 'KLDR', 'KMOB', 'KVQQ'].sort());
  assert.deepEqual(cgasGrandTour.stations.find(station => station.id === 'washington').airportCodes,
    ['KDCA', 'DCA']);
  assert.deepEqual(grandBaseTour.stations.find(station => station.id === 'washington').airportCodes,
    ['KDCA', 'DCA']);
  assert.equal(catalog.find(station => station.id === 'san-diego').status, 'retired');
  assert.deepEqual(catalog.filter(station => station.status === 'retired').map(station => station.id), ['san-diego']);
  assert.equal(catalog.find(station => station.id === 'atc-mobile').classification, 'aviation-training-center');
  assert.equal(catalog.find(station => station.id === 'hitron-jacksonville').classification, 'hitron');
});

test('the legacy compatibility projection and independent fingerprints preserve immutable versions', () => {
  const priorConfig = require('../config/cgasStations');
  assert.deepEqual(Object.keys(priorConfig), ['version', 'stations']);
  assert.equal(priorConfig.version, '2026.1');
  const prior = loadTour(priorConfig);
  const legacy = loadTour(legacyCgas);
  const cgas = loadTour(cgasGrandTour);
  const bases = loadTour(grandBaseTour);
  assert.deepEqual([prior.valid, legacy.valid, cgas.valid, bases.valid], [true, true, true, true]);
  assert.deepEqual(prior.requirements, bases.requirements);
  assert.equal(legacy.requirementHash, prior.requirementHash);
  assert.equal(prior.requirementHash, 'dda8c0ef037b06ed6d6b39e8a249dcff8490dfc5e17ac95ac90b7d4a690d0519');
  assert.equal(cgas.requirementHash, '387bfa95c1a794b3561bf61f6de1e59160fc337ee65964f216cdbd11573ac8df');
  assert.equal(bases.requirementHash, '1525a21047504a881b0b232c17a9c58f03c86a1e4ed140d4f984cbf3e815ac48');
  assert.equal(cgas.id, 'cgas-grand-tour');
  assert.equal(bases.id, 'grand-base-tour');
});

test('a modern definition cannot credit the same airport alias to two different stations', () => {
  const tour = loadTour({
    ...cgasGrandTour,
    stations: [
      { id: 'first', name: 'First', airportCodes: ['DCA', 'KDCA'] },
      { id: 'second', name: 'Second', airportCodes: [' dca '] },
    ],
  });
  assert.equal(tour.valid, false);
  assert.match(tour.errors.join(' '), /alias DCA identifies both first and second/);
});

test('historical aliases count once per destination and the tours retain independent completion dates', () => {
  const cgas = loadTour(cgasGrandTour);
  const bases = loadTour(grandBaseTour);
  const otherAirStationArrivals = cgasGrandTour.stations.filter(station => station.id !== 'washington')
    .map(station => row(station.airportCodes[0], '2024-01-01', station.id));
  const arrivals = [
    ...otherAirStationArrivals,
    row('DCA', '2024-02-01', 'dca-original'),
    row('KDCA', '2025-01-01', 'dca-repeat'),
  ];
  assert.equal(completionFromVisits(cgas, otherAirStationArrivals).complete, false);
  const airStationsComplete = completionFromVisits(cgas, arrivals);
  assert.equal(airStationsComplete.complete, true);
  assert.equal(airStationsComplete.finalPirepId, 'dca-original');
  assert.equal(airStationsComplete.results.filter(station => station.visited).length, 23);
  assert.equal(completionFromVisits(bases, arrivals).complete, false);
  const bothComplete = completionFromVisits(bases, [
    ...arrivals, row('VQQ', '2024-03-01', 'jacksonville-first'),
    row('MOB', '2024-04-01', 'mobile-first'), row('LDR', '2024-05-01', 'san-diego-first'),
  ]);
  assert.equal(bothComplete.complete, true);
  assert.equal(bothComplete.results.filter(station => station.visited).length, 26);
  assert.equal(bothComplete.finalPirepId, 'san-diego-first');
  assert.equal(airStationsComplete.completedAt.toISOString(), '2024-02-01T00:00:00.000Z');
  assert.equal(bothComplete.completedAt.toISOString(), '2024-05-01T00:00:00.000Z');
});

function row(code, day, id) {
  return { code, first_visit: day + 'T00:00:00Z', first_pirep_id: id };
}
