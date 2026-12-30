const { createHmac, randomBytes } = require('node:crypto');

function trainingHeaders(secret, path, body) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const signature = createHmac('sha256', secret).update(['POST', path, timestamp, nonce, body].join('\n')).digest('hex');
  return { 'Content-Type': 'application/json', Accept: 'application/json',
    'X-OC-Training-Timestamp': timestamp, 'X-OC-Training-Nonce': nonce, 'X-OC-Training-Signature': signature };
}

module.exports = { trainingHeaders };
