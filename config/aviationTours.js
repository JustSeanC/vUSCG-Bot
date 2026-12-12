function base(id, name, airportCodes, classification, status = 'active') {
  return Object.freeze({ id, name, airportCodes: Object.freeze(airportCodes), classification, status });
}

function airStation(id, name, airportCodes, status) {
  return base(id, 'CGAS ' + name, airportCodes, 'air-station', status);
}

const catalog = Object.freeze([
  airStation('astoria', 'Astoria', ['KAST', 'AST']),
  airStation('atlantic-city', 'Atlantic City', ['KACY', 'ACY']),
  airStation('barbers-point', 'Barbers Point', ['PHJR', 'JRF']),
  airStation('borinquen', 'Borinquen', ['TJBQ', 'BQN']),
  airStation('cape-cod', 'Cape Cod', ['KFMH', 'FMH']),
  airStation('clearwater', 'Clearwater', ['KPIE', 'PIE']),
  airStation('corpus-christi', 'Corpus Christi', ['KCRP', 'CRP']),
  airStation('detroit', 'Detroit', ['KMTC', 'MTC']),
  airStation('elizabeth-city', 'Elizabeth City', ['KECG', 'ECG']),
  airStation('houston', 'Houston', ['KEFD', 'EFD']),
  airStation('humboldt-bay', 'Humboldt Bay', ['KACV', 'ACV']),
  airStation('kodiak', 'Kodiak', ['PADQ', 'ADQ']),
  airStation('miami', 'Miami', ['KOPF', 'OPF']),
  airStation('new-orleans', 'New Orleans', ['KNBG', 'NBG']),
  airStation('north-bend', 'North Bend', ['KOTH', 'OTH']),
  airStation('port-angeles', 'Port Angeles', ['KNOW', 'NOW']),
  airStation('sacramento', 'Sacramento', ['KMCC', 'MCC']),
  airStation('san-diego', 'San Diego', ['KLDR', 'LDR'], 'retired'),
  airStation('san-francisco', 'San Francisco', ['KSFO', 'SFO']),
  airStation('savannah', 'Savannah', ['KSVN', 'SVN']),
  airStation('sitka', 'Sitka', ['PASI', 'SIT']),
  airStation('traverse-city', 'Traverse City', ['KTVC', 'TVC']),
  airStation('ventura', 'Ventura', ['KNTD', 'NTD']),
  airStation('washington', 'Washington', ['KDCA', 'DCA']),
  base('hitron-jacksonville', 'HITRON Jacksonville', ['KVQQ', 'VQQ'], 'hitron'),
  base('atc-mobile', 'ATC Mobile', ['KMOB', 'MOB'], 'aviation-training-center'),
]);

const stationsById = new Map(catalog.map(station => [station.id, station]));
if (stationsById.size !== catalog.length) throw new Error('Aviation-base catalog contains duplicate station IDs.');

function defineTour(id, displayVersion, name, progressCommand, requiredIds, legacy = false) {
  const stations = requiredIds.map(stationId => {
    const station = stationsById.get(stationId);
    if (!station) throw new Error('Unknown required aviation-base station: ' + stationId);
    return station;
  });
  return Object.freeze({
    id,
    version: legacy ? displayVersion : id + ':' + displayVersion,
    displayVersion,
    name,
    progressCommand,
    legacy,
    stations: Object.freeze(stations),
  });
}

// Legacy CGAS 2026.1 and Grand Base Tour 2026.1 share this ordered requirement set.
// Both version identities are permanent. A future requirement change needs a new version.
const twentySixStops = [
  'astoria', 'atlantic-city', 'barbers-point', 'borinquen', 'cape-cod', 'clearwater',
  'corpus-christi', 'detroit', 'elizabeth-city', 'houston', 'humboldt-bay', 'kodiak',
  'miami', 'new-orleans', 'north-bend', 'port-angeles', 'sacramento', 'san-diego',
  'san-francisco', 'savannah', 'sitka', 'traverse-city', 'ventura', 'washington',
  'hitron-jacksonville', 'atc-mobile',
];

const legacyCgas = defineTour('cgas-grand-tour', '2026.1', 'CGAS Grand Tour', 'mycgas',
  twentySixStops, true);
const cgasGrandTour = defineTour('cgas-grand-tour', '2026.2', 'CGAS Grand Tour', 'mycgas', [
  'astoria', 'atlantic-city', 'barbers-point', 'borinquen', 'cape-cod', 'clearwater',
  'corpus-christi', 'detroit', 'elizabeth-city', 'houston', 'humboldt-bay', 'kodiak',
  'miami', 'new-orleans', 'north-bend', 'port-angeles', 'sacramento', 'san-francisco',
  'savannah', 'sitka', 'traverse-city', 'ventura', 'washington',
]);
const grandBaseTour = defineTour('grand-base-tour', '2026.1', 'Grand Base Tour', 'mybases',
  twentySixStops);

module.exports = { catalog, legacyCgas, cgasGrandTour, grandBaseTour };
