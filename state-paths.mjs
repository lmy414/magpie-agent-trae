import os from 'node:os';
import path from 'node:path';

// Local state shared by the bridge, the model sync and the update checker.
// Kept in a leaf module so every consumer can import it without a cycle.
export const ACCOUNT_HASH_PATTERN = /^[a-f0-9]{64}$/;

export function validateAccountHash(accountHash) {
  if (typeof accountHash !== 'string' || !ACCOUNT_HASH_PATTERN.test(accountHash)) throw new Error('sync_account_invalid');
  return accountHash;
}

export function accountJournalPath(directory, accountHash) {
  validateAccountHash(accountHash);
  return path.join(directory, `managed-models.${accountHash}.json`);
}

export function syncPaths(home = os.homedir()) {
  const directory = path.join(home, '.config/magpie-trae');
  return { directory, control: path.join(directory, 'connection.json'), state: path.join(directory, 'managed-models.json'),
    journal: accountHash => accountJournalPath(directory, accountHash), credential: path.join(directory, 'local-credential.json'),
    lock: path.join(directory, 'model-sync.lock'), status: path.join(directory, 'sync-status.json'),
    verifiedBuilds: path.join(directory, 'verified-builds.json'), updateStatus: path.join(directory, 'update-status.json') };
}
