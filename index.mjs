import { startHost } from './bridge.mjs';
import { installation } from './installation.mjs';
import { startModelSync } from './sync.mjs';
import { detectTraeCli, startTraeCliSync } from './trae-cli.mjs';
import { startUpdateChecker } from './updater.mjs';
import { syncPaths } from './state-paths.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const instance = Symbol.for('magpie.trae.local.bridge.v1');

export default async function TraeLocalBridge(_input, options = {}) {
  if (!globalThis[instance]) {
    const port = options.port ?? 3498;
    const paths = syncPaths();
    const strictBuildGuard = options.strictBuildGuard ?? (process.env.MAGPIE_TRAE_STRICT_BUILD_GUARD === '1');
    const allowUnverifiedEmptyCatalog = options.allowUnverifiedEmptyCatalog ?? (process.env.MAGPIE_TRAE_REQUIRE_EXISTING_AK !== '1');
    const client = options.skipNativeSync ? null : installation({ strictBuildGuard });
    const nativeSync = client?.mode === 'native';
    const cli = !options.skipNativeSync && !nativeSync ? detectTraeCli() : null;
    const cliSync = !!cli;
    const host = startHost({ port, nativeSync, cliSync });
    const updater = startUpdateChecker({ enabled: options.updateCheck !== false && !options.skipNativeSync &&
      process.env.MAGPIE_TRAE_NO_UPDATE_CHECK !== '1', statusFile: paths.updateStatus });
    const runtime = globalThis[instance] = { host, sync: null, updater, client, cli };
    await host.ready;
    if (nativeSync) runtime.sync = startModelSync({ port, app: client.app, strictBuildGuard,
      allowUnverifiedEmptyCatalog, paths, bridgeListening: host.listening });
    else if (cliSync) {
      runtime.sync = startTraeCliSync({ port, config: cli.config, paths, bridgeListening: host.listening });
      console.log(`Trae CLI model sync enabled: ${cli.config}`);
    }
    if (nativeSync) process.once('exit', () => {
      const script = fileURLToPath(new URL('./restore.mjs', import.meta.url));
      const worker = spawn(process.execPath, [script, String(port), client.app],
        { windowsHide: true, detached: true, stdio: 'ignore', env: process.env });
      worker.unref();
    });
  }
  return {};
}
