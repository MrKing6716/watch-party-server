const fs = require('node:fs');
const path = require('node:path');
const { createRelay } = require('./relay');
let adminPublicKey;
try { adminPublicKey = fs.readFileSync(path.join(__dirname, 'admin-public.pem'), 'utf8'); }
catch { console.warn('Admin API disabled: public verification key is missing.'); }
const { server } = createRelay({ adminPublicKey });
const port = Number(process.env.PORT || 8787);
server.listen(port, '0.0.0.0', () => console.log('Relay server listening on port ' + port));
