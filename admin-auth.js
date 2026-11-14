const crypto = require('node:crypto');
const ADMIN_ISSUER = 'https://smotrim-vmeste-cinema.aglowwood10.chatgpt.site';
const ADMIN_AUDIENCE = 'watch-party-admin';
function verifyAdminToken(token, publicKey, scope, now = Math.floor(Date.now() / 1000)) {
  try {
    if (!publicKey || typeof token !== 'string' || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (header.alg !== 'RS256' || header.typ !== 'JWT') return null;
    if (!crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), publicKey, Buffer.from(parts[2], 'base64url'))) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (claims.iss !== ADMIN_ISSUER || claims.aud !== ADMIN_AUDIENCE || claims.scope !== scope ||
        typeof claims.sub !== 'string' || !claims.sub || typeof claims.jti !== 'string' || !claims.jti ||
        !Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) || claims.iat > now + 5 ||
        claims.exp <= now || claims.exp <= claims.iat || claims.exp - claims.iat > 60 || now - claims.iat > 60) return null;
    return claims;
  } catch { return null; }
}
module.exports = { verifyAdminToken, ADMIN_ISSUER, ADMIN_AUDIENCE };
