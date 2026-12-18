// Offline compatibility check. Only reads application files and uses public test values.
import path from 'node:path';
import { LOCAL_TOKEN } from '../bridge.mjs';
import { readNativeCredentialProfile, encodeCredential, decodeCredential } from '../trae-local-token.mjs';

const apps = process.argv.slice(2);
if (!apps.length) throw new Error('Pass the extracted Trae CN.app path for each macOS build.');
const reference = readNativeCredentialProfile({ platform: 'win32', strict: true });
for (const bundle of apps) {
  const app = path.resolve(bundle, 'Contents/Resources/app');
  const candidate = readNativeCredentialProfile({ platform: 'darwin', app, strict: false });
  if (candidate.version !== reference.version) throw new Error('Use matching Windows and macOS Trae CN versions.');
  for (const value of [LOCAL_TOKEN, '']) {
    for (const [from, to] of [[reference, candidate], [candidate, reference]]) {
      if (decodeCredential(encodeCredential(value, from), to) !== value) throw new Error('Incompatible credential format.');
    }
  }
  console.log(JSON.stringify({ bundle, version: candidate.version, trust: candidate.trust, ...candidate.digests }));
}
