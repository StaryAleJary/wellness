// Generuje parę kluczy VAPID: node gen-vapid.mjs
import { webcrypto as crypto } from 'node:crypto';
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', k.privateKey);
const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
console.log('KLUCZ PUBLICZNY (do wrangler.toml i do aplikacji):\n' + b64u(pub));
console.log('\nKLUCZ PRYWATNY (wrangler secret put VAPID_PRIVATE_JWK) – nikomu go nie pokazuj:\n' + JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }));
