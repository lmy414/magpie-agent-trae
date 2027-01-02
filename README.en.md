<div align="center">

<img src="assets/trae.svg" alt="Trae" width="56" />

# Magpie Agent for Trae CN

Use Magpie models and routing groups right from the Trae CN model picker.

[中文](README.md) | [English](README.en.md)

[![CI](https://img.shields.io/github/actions/workflow/status/lmy414/magpie-agent-trae/ci.yml?branch=main&label=CI)](https://github.com/lmy414/magpie-agent-trae/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/lmy414/magpie-agent-trae)](https://github.com/lmy414/magpie-agent-trae/releases)
[![Node](https://img.shields.io/badge/Node-%3E%3D20-339933)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-0078D4)](#compatibility-and-dual-channel-verification)
[![License](https://img.shields.io/github/license/lmy414/magpie-agent-trae)](LICENSE)

[Overview](#overview) · [Compatibility](#compatibility-and-dual-channel-verification) · [Install](#install-and-update) · [How it works](#how-it-works) · [Configuration](#configuration-and-environment-variables) · [CLI](#cli-reference) · [Diagnostics](#diagnostics-and-state-files) · [Security](#security-and-privacy-boundaries)

</div>

## Overview

The plugin runs a loopback bridge on `127.0.0.1` and forwards Trae model requests to the Magpie gateway. On supported Trae CN builds it also writes the Magpie catalog into the Trae account service, so models appear in Trae's model picker. When Trae CN native sync is unavailable but Trae CLI is detected, the plugin syncs models and Magpie library MCP servers assigned to Trae to `~/.trae/traecli.toml`. Synced model entries end in `· Magpie`.

| Capability | Behavior |
| --- | --- |
| Model catalog | Syncs Magpie models and routing groups for selection in Trae |
| Model capabilities | Syncs image support, context length, output length, and reasoning effort levels |
| Request forwarding | Preserves streaming, images, tool calls, and reasoning parameters |
| Catalog updates | Writes to the Trae account catalog and reads it back. Trae re-reads it when you reopen the picker, switch projects, or restart |
| Trae CLI sync | When Trae CN native sync is unavailable but Trae CLI is detected, writes models and Magpie library MCP servers assigned to Trae into managed blocks in `traecli.toml` and keeps user-owned configuration |
| Removal and disconnect | Deletes unedited entries the plugin created and restores the previous configuration of entries it adopted |
| Library | Syncs selected rules, skills, and MCP servers from Magpie Library. On macOS only rules and skills sync automatically |
| Update check | A notify-only version check plus the manual `magpie-trae update` command |

Image support, tool calls, and reasoning depend on the upstream model. Upstream errors such as expired plans, rate limits, and insufficient balances are passed through unchanged.

## Compatibility and Dual-Channel Verification

The plugin scans the installed Trae CN libraries read-only and encodes the local bridge token and empty SK with AES-256-GCM. Windows 3.4.33, 3.4.37, 3.4.38 and 3.4.42 provide all encoding parameters in `harness.dll`. Older Windows builds also use `ai_agent.dll`. The plugin reads the encoding parameters at runtime.

Trae CN 3.4.32 and 3.4.38 on macOS require only `libharness.dylib`. The plugin detects the architecture of the installed Trae library. On older builds that include `libai_agent.dylib`, the plugin checks both libraries.

Credential verification has two channels. Both finish before anything is written to the cloud.

| Channel | Builds | Evidence | `trust` value |
| --- | --- | --- | --- |
| Channel 1: verified whitelist | The fixed builds below | The library layout and SHA-256 hashes match the recorded build | `verified` |
| Channel 2: evergreen `3.4.x` | Other `3.4.x` builds | The library structure matches and an existing account `ak` authenticates | `evergreen` → `cryptographically_verified` / `cached` |

### Verified builds

| Platform and version | Build | Validation |
| --- | --- | --- |
| Windows 3.4.18 | — | Catalog sync and DeepSeek chat verified in 0.3.x |
| Windows 3.4.20 | — | Model creation, updates, deletion, and readback verified in 0.3.x |
| Windows 3.4.24 | — | Credentials and sign-in session verified in 0.4.0. A temporary model was added, listed, and deleted with a real account, then cleaned up |
| Windows 3.4.25 | 2.3.108162 | Background sync and account catalog readback verified for four existing models |
| Windows 3.4.28 | 2.3.110868 | Both DLL SHA-256 hashes, local session reading, catalog readback for four models, and `ak` decryption verified |
| Windows 3.4.33 | 2.3.116726 | Harness SHA-256, agreement with the native encoder, local credential decryption, and a read-only account catalog query verified |
| Windows 3.4.37 | 2.3.118797 | Verified harness SHA-256, empty catalog check, model picker and DeepSeek chat retry after listener recovery |
| Windows 3.4.38 | 2.3.119685 | Verified harness SHA-256, account catalog and streaming DeepSeek chat |
| Windows 3.4.42 | 2.3.122315 | Verified the single-DLL SHA-256; after this client updated on the machine, 0.4.7 verified the build and synced five catalog models. Automated tests cover the pinned-hash path in 0.4.8; the picker and chat were not retested on the machine |
| macOS 3.4.20 | — | A reviewer verified model addition and removal, confirmed unchanged client files, and checked the app code signature |
| macOS 3.4.28 | — | Both dylib SHA-256 hashes, credential derivation, catalog readback for four models, and one chat request verified |
| macOS 3.4.32 | — | The plugin checks the SHA-256 hash of `libharness.dylib`. Automated tests cover single-library parsing and install detection in strict mode |
| macOS 3.4.38 | 2.3.119685 | Verified official Apple Silicon and Intel library hashes and bidirectional compatibility with Windows for the bridge marker and empty SK. Signed-in model selection and chat on a Mac remain untested |

macOS native sync requires a standard install at `/Applications/Trae CN.app` or `~/Applications/Trae CN.app`. Use manual setup for other macOS locations.

### The three checks on channel 2

1. Check the library structure. In a dual-library layout, the two libraries must agree on the encoding parameters. A Windows harness-only layout requires a recognizable key block and a unique AAD instruction sequence in `harness.dll`. On macOS, a harness-only build must have exactly one matching set of parameters between the two markers in `libharness.dylib`.
2. Authenticate an existing `ak` from the account catalog. One successful decryption verifies the build's encoding parameters.
3. After creating a model, read the catalog back and check that the stored `ak` decrypts to the local bridge token.

### Cold start and circuit breaker

| Situation | Behavior |
| --- | --- |
| Evergreen verification needs an existing `ak` and none decrypt | Throws `trae_credential_key_unverified` and writes no models |
| A dual-library build has an empty catalog and allows provisional writes | Writes provisionally as `empty_catalog_provisional` and records the build after the first model reads back |
| An unverified harness-only build has no existing `ak`, or a dual-library build disallows provisional writes | Throws `trae_credential_empty_catalog_unverified` before writing models |
| An evergreen build passes verification | Saves its build fingerprints in `~/.config/magpie-trae/verified-builds.json` |

Each cache entry contains `version`, `platform`, `harness`, `legacy`, and `verifiedAt`. The `harness` and `legacy` fields hold their respective library hashes. For a harness-only layout, `legacy` is `null`. A cache hit requires the same version, platform, and library fingerprints.

### Strict mode

Channel 2 is on by default. With `MAGPIE_TRAE_STRICT_BUILD_GUARD=1` or the `"strictBuildGuard": true` plugin option, only whitelisted builds use native sync and everything else falls back to manual setup. This suits environments pinned to known builds.

When `applicationName` exists and is not `trae-cn`, the client is treated as a non-Trae CN install and uses manual setup without reading the native libraries.

## Install and Update

Install and sign in to Trae CN, configure a working model in Magpie, then install the plugin from GitHub Releases:

```sh
magpie plugin add "github:lmy414/magpie-agent-trae#v0.4.10"
```

### Version check and manual upgrade

The plugin checks GitHub Releases at most once every 6 hours (with ETag caching) and **only notifies; it never installs**. When a newer release exists, it logs one hint and reports both versions in the `update` field of `/health`. Upgrading stays your decision.

```sh
magpie-trae update --check   # check GitHub Releases only
magpie-trae update           # check and hand the latest release tag to Magpie
```

Set `MAGPIE_TRAE_NO_UPDATE_CHECK=1` or the `"updateCheck": false` plugin option to turn the check off.

### Other install paths

| Method | Command | Use |
| --- | --- | --- |
| GitHub Release | `magpie plugin add "github:lmy414/magpie-agent-trae#v0.4.10"` | Default; installs a published release tag |
| Track main | `magpie plugin add "github:lmy414/magpie-agent-trae"` | Follows the `main` branch; works with `magpie plugin update` |
| Offline | Download `magpie-agent-trae-0.4.10.tgz`, verify its SHA-256, extract it, then run `magpie plugin add .` from the `package` directory | No network access |

The release page carries the `.tgz` and `SHA256SUMS.txt`: [Releases](https://github.com/lmy414/magpie-agent-trae/releases)

### Turning it on

Enable Trae on Magpie's Agents page. If Trae is hidden, expand the remaining agents at the bottom of the list. The plugin uses `dir: '~/.trae-cn'` for discovery on Windows and macOS; that is Trae's cross-platform product data directory.

When Trae CN native sync is unavailable (Trae CN is not installed or its build is unsupported) and Trae CLI is detected, the plugin syncs Magpie models to `~/.trae/traecli.toml`, with the location overridable via `TRAE_HOME`. Managed model content sits between the `# >>> magpie-trae managed models` and `# <<< magpie-trae managed models` markers, and managed MCP content sits between the `# >>> magpie-trae managed mcp` and `# <<< magpie-trae managed mcp` markers; the plugin updates only these blocks and keeps user-owned configuration. MCP entries come from Magpie's library at `~/.config/magpie/library.json`; only entries whose `agents` include `trae-local` or `trae-cli` and that are not paused are synced, supporting stdio and HTTP and skipping SSE, which Trae CLI does not support. Entries sharing a name with a user-owned `[mcp_servers.<name>]` are skipped. On disconnect or entry removal it removes only the managed blocks. When the configuration defines `mcp_servers` or `models` in a form this plugin cannot extend (an inline table, an array of tables, or any `models` definition other than `[[models]]`), it refuses to write and reports `trae_cli_mcp_namespace_closed` or `trae_cli_models_namespace_closed`, leaving the file untouched; library entries sharing a name are written once; a duplicated managed marker is refused as well and reported as `trae_cli_block_malformed`.

After the initial sync, open Trae's model picker and select an entry ending in `· Magpie`. No Trae restart is required. **An already-open picker keeps its current list**: after adding or removing models in Magpie, wait for sync, then close and reopen the picker, or switch projects, or restart Trae.

### Manual setup

Run `magpie-trae setup` for the bridge URL and local token, and `magpie-trae models` for model IDs. From a source checkout use `node cli.mjs setup` and `node cli.mjs models`.

Under **Settings → Models** in Trae, add an OpenAI Chat Completions custom model, enable the full URL option, and enter the bridge URL, local token, and model ID. Manage those entries in Trae's settings afterwards. [Trae model settings](https://docs.trae.cn/work_models)

Keep Magpie running and Trae signed in. Restart Magpie after moving or upgrading Trae so the plugin detects the installation again. Install only one of the standalone and community packages so two runtimes never manage the same configuration.

## How it works

The diagram shows chat routing, catalog sync, and credential use.

![Magpie and Trae chat routing, catalog sync, and credential use](assets/architecture.zh-CN.svg)

### How models reach Trae

`connect()` returns the Magpie gateway URL, key, and selected model capabilities; the Magpie host writes them to `~/.config/magpie-trae/connection.json`. Trae's discovery directory is separate, so clearing the model selection leaves it in place. [`trae.agent.js`](trae.agent.js)

The sync process converts selected models to Trae custom model entries and writes them to the Trae account service. The entries point at the local bridge. The plugin calls the model management API with the existing local Trae session and never writes Trae's SQLite model cache. [`sync.mjs`](sync.mjs), [`trae-api.mjs`](trae-api.mjs)

Credential verification completes before the local token and empty SK are encoded into the native format. [`trae-local-token.mjs`](trae-local-token.mjs)

### How chat requests are forwarded

Trae's cloud still orchestrates TraeWork sessions. Model requests reach the local bridge through Trae's reverse tunnel, then Magpie calls the upstream according to its provider and routing configuration.

The bridge listens on `127.0.0.1:3498` by default and accepts only local requests. It rejects browser `Origin` headers and checks the local `Host`, local token, and selected model ID. It forwards with the Magpie gateway key and preserves the request body and response stream. If the downstream connection closes early, the bridge closes the corresponding upstream request. [`bridge.mjs`](bridge.mjs)

### Sync and rollback

![Model sync, when Trae reads the catalog, and disconnect rollback](assets/lifecycle.zh-CN.svg)

The sync process checks the connection configuration every 5 seconds. While the configuration stays the same it rechecks the Trae account catalog every 60 seconds. API requests and readback take additional time, so the check interval is not the sync duration.

The sync process records each pending write before calling the API, then verifies it with a readback. If a response is lost, the next sync queries the catalog before deciding whether to retry. If the entry a pending operation targeted is no longer in the catalog, the plugin confirms with a second catalog read, then drops only that journal record and continues, without issuing any delete or overwrite. On model removal or disconnect it acts only on entries journaled for the current account. It preserves user-edited entries and reports `model_edited_in_trae`. When the account changes, it atomically archives the old account journal as `managed-models.<accountHash>.json`, then loads that account's own archive or starts an empty journal. The new account syncs normally, and disconnecting with no journal for the new account reaches `disconnected` without using an old account's IDs, entries, or snapshots. If the old account is selected again while disconnected, the plugin restores that account's archive, withdraws orphaned entries, and removes the archive after cleanup.

## Accessing the bridge from WSL

The bridge listens on `127.0.0.1` only, accepts loopback clients only, and requires the local bridge marker. The plugin does not open LAN or public access for this and does not change the firewall. Inside WSL use `http://127.0.0.1:3498/v1/chat/completions`.

**Compare these two commands inside WSL first**

```sh
curl --noproxy '*' http://127.0.0.1:3498/health
curl http://127.0.0.1:3498/health
```

- When the first returns the bridge health state and the second times out or errors, add `127.0.0.1` and `localhost` to the client's proxy exceptions. With curl write them explicitly in `no_proxy` and keep the existing entries; on the machine we measured, curl 8.18 did not skip the proxy for `127.*`. On Windows 11 22H2 and higher, `autoProxy` also brings the Windows proxy information into WSL.
- When both fail, first confirm that `/health` on the same address answers on Windows; if Windows is fine, check the configured WSL networking mode.
- When both work but a chat still returns 504, check the proxy settings of the client that starts the chat and the upstream service. An error page such as `volc-dcdn` cannot show where the request timed out; whether the request reached the bridge must be checked with `received` and `lastInbound` in the bridge `/health`.
- **Do not switch to a LAN address**: the bridge does not listen on a LAN address and rejects non-loopback clients, so such a request times out or is refused.

**Mirrored networking**

Per the [Microsoft documentation](https://learn.microsoft.com/windows/wsl/networking), on Windows 11 22H2 and higher you can set `networkingMode=mirrored` under `[wsl2]` in `%USERPROFILE%\.wslconfig`. The change may only take effect after restarting WSL: save all WSL work first, then run `wsl --shutdown` in PowerShell, which immediately terminates all running distributions and the WSL 2 virtual machine, and reopen WSL to retest. `localhostForwarding` is ignored in mirrored mode.

Run `magpie-trae wsl-check` for a read-only diagnosis. It reads the local `/health` and `%USERPROFILE%\.wslconfig`, probes `/health` inside WSL once with the proxy environment variables bypassed and once honouring them, and prints a `diagnosis` with guidance. It writes no file and changes no network or firewall setting; the exit code is 1 unless the `diagnosis` is `loopback_ok`.

The `diagnosis` follows measured results only: `loopback_ok`, `proxy_env_request_failed`, `loopback_unreachable`, `bridge_down`, `wsl_unavailable`, `probe_failed`, `probe_unavailable`. `wsl.configuredNetworkingMode` in the report is only the value read from `.wslconfig`; it is not a measurement of the networking mode in effect, and a missing or unknown value is never used to decide what is wrong.

Trae itself runs on Windows, so the synced endpoint stays `http://127.0.0.1:<port>/v1/chat/completions` and needs no change.

## Configuration and Environment Variables

Plugin options live in Magpie's plugin configuration; environment variables belong to the environment that starts Magpie. Options take precedence over environment variables.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `port` | option | `3498` | Bridge port; listens on `127.0.0.1` only |
| `strictBuildGuard` | option | `false` | Accept only whitelisted builds, disabling the evergreen `3.4.x` channel |
| `allowUnverifiedEmptyCatalog` | option | `true` | Allow provisional writes to an empty catalog for evergreen dual-library builds |
| `updateCheck` | option | `true` | Enable the notify-only version check |
| `TRAE_APP` | env | — | Resources directory containing `product.json` for a non-standard install |
| `TRAE_HOME` | env | `~/.trae` | Trae CLI configuration directory; model and MCP sync write `traecli.toml` inside it |
| `MAGPIE_TRAE_PORT` | env | `3498` | Port the `magpie-trae` CLI queries on `/health` |
| `MAGPIE_TRAE_STRICT_BUILD_GUARD` | env | unset | `1` equals `strictBuildGuard: true` |
| `MAGPIE_TRAE_REQUIRE_EXISTING_AK` | env | unset | `1` equals `allowUnverifiedEmptyCatalog: false` |
| `MAGPIE_TRAE_NO_UPDATE_CHECK` | env | unset | `1` disables the built-in version check |
| `MAGPIE_BIN` | env | — | Magpie executable used by `magpie-trae update` |

On macOS, `TRAE_CN_APP_ROOT` can also point at the resources directory.

Default options in `package.json`:

```json
{
  "magpie": {
    "options": {
      "port": 3498,
      "strictBuildGuard": false,
      "allowUnverifiedEmptyCatalog": true,
      "updateCheck": true
    }
  }
}
```

## CLI Reference

| Command | Purpose |
| --- | --- |
| `magpie-trae status` | Print `/health`: connection, sync state, `trust` channel, and the last request |
| `magpie-trae models` | Print the models the bridge currently serves |
| `magpie-trae setup` | Show platform, version, mode, `trust` channel, and the manual setup URL and token |
| `magpie-trae update [--check]` | Check GitHub Releases; without `--check`, hand the latest release tag to `magpie plugin add` |
| `magpie-trae serve` | Run only the bridge, without native sync, for troubleshooting |
| `magpie-trae wsl-check` | Read-only check of whether WSL can reach the local bridge, with a `diagnosis` and guidance |
| `magpie-trae restore-client` | Clean up only the 0.3.x Windows client loader |
| `magpie-trae reset-journal` | Archive the active journal as an account-isolated backup, clear the stuck `pending` record in every journal (entries are kept), and let the next sync re-check against the catalog |

`update` prints JSON. `action` is one of `checked`, `up_to_date`, `updated`, `failed`, or `error`. Only `failed` and `error` set exit code 1. A failed install includes a `hint` you can run by hand.

## Diagnostics and State Files

Run `magpie-trae status` for bridge and sync state, and `magpie-trae models` for the model list. `~` is the current user's home directory, `%USERPROFILE%` on Windows.

For error `4028`, expand the details in Trae. `sync.state: synced` only confirms catalog sync. Compare `received` and `lastInbound` at `http://127.0.0.1:3498/health` before and after sending a message.

- `-102` means connection refused. Check that Magpie is running and the ports match. A running plugin retries after an unexpected listener close. Restart Magpie if `status` still reports `bridge_connection_refused`. Check for a conflicting service if it reports `bridge_port_in_use`.
- If `received` did not increase, check reachability from Trae. In a remote environment, `127.0.0.1` points to that environment.
- For a new `401 local_auth_invalid`, reselect a synced model. For manual setup use the bridge marker from `magpie-trae setup`. Keep the Magpie gateway key out of Trae.

| File | Location | Contents |
| --- | --- | --- |
| Connection | `~/.config/magpie-trae/connection.json` | Magpie gateway URL, key, and selected models; may contain credentials |
| Recovery journal | `~/.config/magpie-trae/managed-models.json` | Active journal for the signed-in account, used for rollback on disconnect; may contain credentials |
| Account archive journals | `~/.config/magpie-trae/managed-models.<accountHash>.json` | Account-hash-isolated journals retained for a later switch back and orphan cleanup; may contain credentials |
| Sync status | `~/.config/magpie-trae/sync-status.json` | State, model count, MCP count, error code, `trust` channel; shared by Trae CN native sync and Trae CLI sync |
| Credential cache | `~/.config/magpie-trae/local-credential.json` | Encoded local bridge token, bound to the current build |
| Build cache | `~/.config/magpie-trae/verified-builds.json` | Library layout, SHA-256 hashes, and verification time |
| Update status | `~/.config/magpie-trae/update-status.json` | Current version, latest version, source, and check time |

The state directory is `0700` and files are `0600`.

| Error code | Meaning | Action |
| --- | --- | --- |
| `trae_credential_version_unsupported` | Version is outside the whitelist and does not qualify for evergreen `3.4.x` (or strict mode is on) | Upgrade the plugin, or use manual setup |
| `trae_credential_build_unsupported` | Library layout or hashes differ from the verified build | Check the Trae installation and reinstall if needed |
| `trae_credential_layout_unsupported` | A required library is missing or the layout is unsupported | Check the installation or use manual setup |
| `trae_credential_key_unverified` | The account has `ak` values, none decrypt with the local key | No model is written. Upgrade the plugin and retry |
| `trae_credential_empty_catalog_unverified` | The catalog has no `ak` to verify and the build cannot write provisionally | Create a custom model in Trae first |
| `trae_credential_profile_unknown` | Credential structure is missing or ambiguous, or cross-library checks failed | Check the installation and upgrade the plugin |
| `trae_credential_self_check_failed` | An encoded value does not decode back | Upgrade the plugin and report the logs |
| `model_edited_in_trae` | An entry was edited by hand in Trae | The plugin keeps it and stops overwriting |
| `trae_account_changed` | The legacy active journal belongs to another signed-in account | The plugin archives the old journal and loads the current account's archive. Run `magpie-trae reset-journal` to archive the active journal immediately |
| `sync_account_invalid` | The session or journal account is not a 64-character lowercase hexadecimal hash | The plugin refuses cloud reads and writes. Inspect the journal and use `magpie-trae reset-journal` |
| `sync_journal_account_mismatch` | The archive filename and journal account hash differ | The plugin refuses the archive. Repair or move the anomalous file, then retry |
| `trae_journal_scope_changed` | The enterprise tenant or API origin changed | Return to the original scope to finish withdrawal, or disconnect before reconnecting |
| `pending_model_missing_in_trae` | The entry an interrupted update targeted is no longer in the account catalog (earlier releases stayed stuck on `trae_pending_model_missing`) | The plugin drops only that journal record and re-evaluates it: a model that is still wanted is written again, and no delete or overwrite is issued |

For issue reports, share the plugin and Trae versions, error codes, and status information with credentials removed. Connection and recovery files may contain credentials; do not upload them.

## Rollback, Uninstall, and Legacy Cleanup

- Manual setup: disable Trae in Magpie, remove unwanted manual entries under **Settings → Models** in Trae, then uninstall the plugin.
- Native sync: disable Trae in Magpie, wait for the sync status to become `disconnected`, then uninstall. Keep the active journal and all `managed-models.<accountHash>.json` archives until rollback finishes. Trae CLI model and MCP managed blocks are removed automatically on disconnect.
- If an account switch leaves sync stuck, run `magpie-trae reset-journal`. It archives the active journal and clears the stuck `pending` record in the active journal and in every account archive; journaled entries are kept, and the next sync re-checks against the signed-in account and its catalog. When the entry an interrupted update targeted was deleted in Trae, sync now drops that record and continues on its own, so no manual cleanup is needed.
- Roll back a version: `magpie plugin add "github:lmy414/magpie-agent-trae#v0.4.1"`, or use the matching `.tgz`.

### Legacy 0.3.x cleanup

The plugin modifies Trae client files only when you run the cleanup command.

Older Windows installs may have a loader appended to `out/main.js`. For a standard Windows install, run `node cli.mjs restore-client` from a source checkout. It removes the loader only if it exactly matches the old version, and deletes `out/magpie-model-refresh.cjs`. On macOS the command reports `not_needed`.

`restore-client` only cleans 0.3.x leftovers; it does not restore model configuration.

## Security and Privacy Boundaries

| Boundary | Constraint |
| --- | --- |
| Network | The bridge listens on `127.0.0.1`, rejects browser `Origin`, and validates the local `Host` |
| Local auth | `Authorization` must equal the public local bridge marker, which is not an upstream key |
| Upstream key | The Magpie gateway key lives only in `connection.json`, is used only when forwarding, and never reaches logs or `/health` |
| Trae sign-in | Only the existing local session is read; no login, renewal, or modification |
| Native libraries | Read-only scans; the package ships no Trae client files and no embedded keys |
| Key material | Read at runtime. The build cache holds library fingerprints and the verification time |
| Cloud writes | Only entries this plugin created or adopted; Trae's SQLite cache is never written |
| Update check | Queries only GitHub Releases API (with ETag caching), and only notifies; it never installs |

## Development and Validation

Node.js 20 or later is required. No npm dependencies are needed.

```sh
npm test              # unit tests
npm run acceptance    # requires a local Magpie and its Bun host
npm pack --dry-run    # inspect the package contents
```

`npm test` covers credential channels, single- and dual-library scanning and hash verification, the circuit breaker, cold start, the sync journal, rollback, bridge authentication, and update checks. `npm run acceptance` uses a temporary home and local test servers to check Agent registration, catalog changes, forwarding, and Library restoration without calling real model accounts.

### Check macOS builds from Windows

Install the matching verified Windows build. Download the official arm64 and x64 macOS archives, check their SHA-512 hashes against the vendor update manifests and extract them separately. Pass both `.app` paths to the script.

```sh
node scripts/verify-macos-build.mjs "arm64/Trae CN.app" "x64/Trae CN.app"
```

The script reads only application files, checks the public bridge marker and empty SK in both directions and prints build fingerprints. Checking the model picker and chat still requires a signed-in Mac.

### Known issue

The long-session `3003 / SSE finish` error remains open. Diagnostics observed a failed continuation after a tool result was submitted, and HTTP 500 responses from Trae's cloud. The root cause is unconfirmed.

## License and Acknowledgments

The project uses the MIT license and ships without Trae client files. The login-state decoder comes from a community implementation, and icon attribution is documented separately. [LICENSE](LICENSE), [THIRD_PARTY.md](THIRD_PARTY.md), [ASSET_NOTICE.md](ASSET_NOTICE.md)

Windows multi-drive discovery follows CN-P5's [Magpie Trae Evergreen](https://github.com/CN-P5/magpie-trae-evergreen). The adapter uses Magpie's Agent interface and references the community plugins. [Magpie Agent docs](https://usemagpie.ai/docs/plugins#agents), [Magpie community plugins](https://github.com/magpie-community/plugins)
