// A short-lived worker can finish network restoration after a shared host exits.
import fs from 'node:fs';
import { hasJournal, syncModels, syncPaths } from './sync.mjs';
const port = Number(process.argv[2] || 3498);
const app = process.argv[3];
try {
  const paths = syncPaths();
  let control;
  try { control = JSON.parse(fs.readFileSync(paths.control, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') process.exit(0); }
  if (!control?.gatewayKey && hasJournal(paths)) await syncModels({ port, app });
}
catch { /* Pending journal is retried when the plugin starts again. */ }
