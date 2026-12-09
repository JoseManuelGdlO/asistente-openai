const crypto = require('crypto');

function tokensMatch(provided, expected) {
  const left = Buffer.from(String(provided));
  const right = Buffer.from(String(expected));
  if (left.length !== right.length) {
    crypto.timingSafeEqual(right, right);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function requireBridgeAuth(req, res, next) {
  const expected = String(process.env.BRIDGE_API_TOKEN || '');
  if (!expected) {
    return res.status(503).json({ ok: false, error: 'BRIDGE_API_TOKEN no está configurado en el servidor' });
  }
  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!provided || !tokensMatch(provided, expected)) {
    return res.status(401).json({ ok: false, error: 'No autorizado' });
  }
  return next();
}

module.exports = requireBridgeAuth;
