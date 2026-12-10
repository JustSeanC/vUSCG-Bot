const { legacyCgas } = require('./aviationTours');

// The historical announcement utility continues to use the original 2026.1
// requirements and fingerprint. Added tours have their own version identities.
module.exports = {
  version: legacyCgas.version,
  stations: legacyCgas.stations.map(({ id, name, airportCodes }) => ({ id, name, airportCodes: [...airportCodes] })),
};
