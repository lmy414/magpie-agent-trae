// Read-only WSL reachability diagnostics for the loopback bridge.
//
// Nothing here changes the host, the distribution or the firewall: it reads the
// bridge /health endpoint, the .wslconfig file and one probe inside WSL. The
// bridge keeps listening on 127.0.0.1 only, keeps its local authentication and
// rejects non-loopback clients.
//
// Every conclusion below comes from a measurement: the Windows-side /health
// read and two probes inside WSL (one bypassing the proxy environment
// variables, one honouring them). The networking mode read from .wslconfig is
// reported as configured context only; it is never used to decide what is
// wrong, because a configured value is not a measurement of the effective mode.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function parseWslConfig(text = '') {
  const config = { networkingMode: null, localhostForwarding: null };
  if (typeof text !== 'string') return config;
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = line.match(/^\[(.+)\]$/);
    if (header) { section = header[1].trim().toLowerCase(); continue; }
    const pair = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!pair || section !== 'wsl2') continue;
    const key = pair[1].toLowerCase(), value = pair[2].trim().replace(/^"|"$/g, '');
    if (key === 'networkingmode') config.networkingMode = value.toLowerCase();
    else if (key === 'localhostforwarding') config.localhostForwarding = /^(true|1|yes)$/i.test(value);
  }
  return config;
}

// `wsl -l -q` answers in UTF-16, so the decoded text is NUL-interleaved.
export function parseDistros(text = '') {
  return String(text).replace(/\0/g, '').split(/\r?\n/)
    .map(line => line.replace(/^\*\s*/, '').trim())
    .filter(line => line && !/^NAME\s+STATE/i.test(line) && !/^Windows Subsystem for Linux/i.test(line));
}

// The probe runs inside the distribution. It only performs GET /health against
// the loopback bridge, twice: once with the proxy environment variables
// bypassed, once the way a client that honours http_proxy/https_proxy/no_proxy
// would send it. The port is validated before it is interpolated, and no other
// caller-controlled text reaches the shell.
export function probeScript(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_bridge_port');
  return `P=${port}
U="http://127.0.0.1:$P/health"
tool=none
has_bash=0
if command -v bash >/dev/null 2>&1; then has_bash=1; fi
if command -v curl >/dev/null 2>&1; then tool=curl
elif command -v wget >/dev/null 2>&1; then tool=wget
elif [ "$has_bash" = 1 ] && [ -n "\${BASH_VERSION:-}" ]; then tool=bash
fi
d_status=000
d_bridge=0
p_status=skipped
p_bridge=0
if [ "$tool" = curl ]; then
  out=$(curl -sS -m 6 --noproxy '*' -w '\\n%{http_code}' "$U" 2>/dev/null || true)
  d_status=$(printf '%s\\n' "$out" | tail -n 1)
  case "$out" in *magpie-trae*) d_bridge=1 ;; esac
  out=$(curl -sS -m 6 -w '\\n%{http_code}' "$U" 2>/dev/null || true)
  p_status=$(printf '%s\\n' "$out" | tail -n 1)
  case "$out" in *magpie-trae*) p_bridge=1 ;; esac
elif [ "$tool" = wget ]; then
  if out=$(wget -q -T 6 --no-proxy -O - "$U" 2>/dev/null); then
    d_status=200
    case "$out" in *magpie-trae*) d_bridge=1 ;; esac
  fi
  if out=$(wget -q -T 6 -O - "$U" 2>/dev/null); then
    p_status=200
    case "$out" in *magpie-trae*) p_bridge=1 ;; esac
  fi
elif [ "$tool" = bash ]; then
  resp=$( { exec 3<>/dev/tcp/127.0.0.1/$P && printf 'GET /health HTTP/1.1\\r\\nHost: 127.0.0.1:%s\\r\\nConnection: close\\r\\n\\r\\n' "$P" >&3 && cat <&3; } 2>/dev/null || true )
  d_status=$(printf '%s\\n' "$resp" | head -n 1 | awk '{print $2}')
  case "$d_status" in ''|*[!0-9]*) d_status=000 ;; esac
  case "$resp" in *magpie-trae*) d_bridge=1 ;; esac
fi
printf 'tool=%s\\nhas_bash=%s\\ndirect_status=%s\\ndirect_bridge=%s\\nproxied_status=%s\\nproxied_bridge=%s\\n' "$tool" "$has_bash" "$d_status" "$d_bridge" "$p_status" "$p_bridge"
printf 'http_proxy=%s\\nhttps_proxy=%s\\nno_proxy=%s\\n' "\${http_proxy:-\${HTTP_PROXY:-}}" "\${https_proxy:-\${HTTPS_PROXY:-}}" "\${no_proxy:-\${NO_PROXY:-}}"
`;
}

function redactProxy(value) {
  if (typeof value !== 'string' || !value) return '';
  // A proxy URL can carry credentials; keep only the host part in the report.
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1').slice(0, 200);
}

export function parseProbe(stdout = '') {
  const values = {};
  for (const line of String(stdout).split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index > 0) values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  const status = value => (value === undefined || value === '' || value === 'skipped' ? null : /^\d{3}$/.test(value) ? Number(value) : null);
  return {
    tool: values.tool || 'none',
    hasBash: values.has_bash === '1',
    direct: { status: status(values.direct_status), bridge: values.direct_bridge === '1' },
    proxied: { status: status(values.proxied_status), bridge: values.proxied_bridge === '1', skipped: values.proxied_status === 'skipped' },
    proxy: { http: redactProxy(values.http_proxy), https: redactProxy(values.https_proxy), noProxy: (values.no_proxy || '').slice(0, 400) },
  };
}

/**
 * diagnose decides only from measurements. `wsl.configuredNetworkingMode` is
 * deliberately not an input: a value read from .wslconfig does not show which
 * mode is in effect, and an absent value does not prove NAT is running.
 */
export function diagnose({ bridge, wsl, probe }) {
  if (!bridge?.ok) return 'bridge_down';
  if (!wsl?.available) return 'wsl_unavailable';
  if (!probe) return 'probe_failed';
  if (probe.tool === 'none') return 'probe_unavailable';
  if (!probe.direct.bridge) return 'loopback_unreachable';
  if (probe.proxied.skipped || probe.proxied.bridge) return 'loopback_ok';
  return 'proxy_env_request_failed';
}

const GUIDANCE = {
  bridge_down: {
    zh: '桥接没有在 127.0.0.1 上应答。请保持 Magpie 运行并启用 Trae 接入，再用 magpie-trae status 复查。',
    en: 'The bridge is not answering on 127.0.0.1. Keep Magpie running with the Trae connection enabled, then check magpie-trae status.',
  },
  wsl_unavailable: {
    zh: '没有检测到可用的 WSL 发行版，或当前系统不是 Windows。',
    en: 'No usable WSL distribution was found, or this is not Windows.',
  },
  probe_failed: {
    zh: '无法在 WSL 中运行探测命令。请确认该发行版可以启动。',
    en: 'The probe could not run inside WSL. Check that the distribution starts.',
  },
  probe_unavailable: {
    zh: '发行版里没有 curl、wget 或可用的 bash，无法探测。安装 curl 或 wget 后重试。',
    en: 'The distribution has no curl, wget or usable bash. Install curl or wget and retry.',
  },
  loopback_ok: {
    zh: 'WSL 内的两次探测都拿到了桥接响应。请让客户端使用 http://127.0.0.1:<端口>，不要改成局域网地址：桥接只监听 127.0.0.1 并拒绝非回环客户端。',
    en: 'Both probes inside WSL got a bridge response. Point the client at http://127.0.0.1:<port> and do not switch to a LAN address: the bridge listens on 127.0.0.1 only and rejects non-loopback clients.',
  },
  proxy_env_request_failed: {
    zh: '绕过代理环境变量的探测拿到了桥接响应，遵循 http_proxy/https_proxy/no_proxy 的探测没有拿到。请在客户端的代理例外里加入 127.0.0.1 和 localhost；使用 curl 时请显式写入 no_proxy 并保留原有条目（本机实测 curl 8.18 没有按 127.* 跳过代理）。本诊断不判断是哪一段代理链路造成的。',
    en: 'The probe that bypasses the proxy environment variables got a bridge response; the probe that honours http_proxy/https_proxy/no_proxy did not. Add 127.0.0.1 and localhost to the client proxy exceptions; with curl write them explicitly in no_proxy and keep the existing entries (on the machine we measured, curl 8.18 did not skip the proxy for 127.*). This check does not decide which hop of the proxy path is responsible.',
  },
  loopback_unreachable: {
    zh: 'Windows 上的桥接健康检查正常，但 WSL 内绕过代理的探测没有拿到桥接响应。这一条只说明探测结果，不能据此判断是网络模式、防火墙还是其他原因。可核对：Windows 上同一地址的 /health 是否仍然正常；WSL 的网络模式配置。按微软文档，Windows 11 22H2 及以上可在 %USERPROFILE%\\.wslconfig 的 [wsl2] 段设置 networkingMode=mirrored；改动可能需要先保存所有 WSL 工作，再在 PowerShell 执行 wsl --shutdown（它会终止所有正在运行的发行版和 WSL 2 虚拟机）后重新打开 WSL 才生效。不要改成局域网地址：桥接只监听 127.0.0.1 并拒绝非回环客户端，插件不会为此开放局域网或修改防火墙。',
    en: 'The bridge health check on Windows is fine, but the probe inside WSL that bypasses the proxy did not get a bridge response. That is the measured result only; it does not show whether the networking mode, a firewall or something else is responsible. Check that /health on the same address is still fine on Windows, and check the configured WSL networking mode. Per the Microsoft documentation, on Windows 11 22H2 and higher you can set networkingMode=mirrored under [wsl2] in %USERPROFILE%\\.wslconfig; the change may only take effect after you save all WSL work and run wsl --shutdown in PowerShell, which terminates all running distributions and the WSL 2 virtual machine, and then reopen WSL. Do not switch to a LAN address: the bridge listens on 127.0.0.1 only and rejects non-loopback clients, and the plugin will not open the LAN or change the firewall for it.',
  },
};

const NOTES = {
  zh: [
    '桥接只监听 127.0.0.1，只接受本机回环客户端，并要求本地桥接标记；诊断不会改变这一点。',
    'wsl.configuredNetworkingMode 只是从 .wslconfig 读到的配置值，不是对当前生效网络模式的测量。',
    '响应来自代理或 CDN（例如 504 或 502 的错误页）只能说明该响应由中间环节产生；请求是否到达桥接，请用桥接 /health 里的 received 和 lastInbound 核对，不要仅凭错误页下结论。',
    '诊断只读取 /health、.wslconfig 和 WSL 内的探测结果，不写任何文件，不修改防火墙或网络配置。',
  ],
  en: [
    'The bridge listens on 127.0.0.1 only, accepts loopback clients only and requires the local bridge marker; the check does not change that.',
    'wsl.configuredNetworkingMode is only the value read from .wslconfig; it is not a measurement of the networking mode in effect.',
    'A response that comes from a proxy or CDN (for example a 504 or 502 error page) only shows that the intermediary produced it; whether the request reached the bridge must be checked with received and lastInbound in the bridge /health, not inferred from an error page.',
    'The check only reads /health, .wslconfig and a probe inside WSL. It writes no file and changes no firewall or network setting.',
  ],
};

export async function checkWslAccess({ port, platform = process.platform, home = os.homedir(),
  fetchImpl = fetch, execFileImpl = run, timeoutMs = 30000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_bridge_port');
  const bridge = { port, ok: false, state: 'unreachable' };
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.name === 'magpie-trae') {
      bridge.ok = true; bridge.state = 'ok';
      if (typeof body.version === 'string') bridge.version = body.version;
      bridge.connected = !!body.connected;
    } else bridge.state = 'not_trae_bridge';
  } catch { /* The bridge is not answering. */ }

  const wsl = { available: false, distros: [], configuredNetworkingMode: null, configuredLocalhostForwarding: null, distro: null };
  let probe = null;
  if (platform === 'win32') {
    let config = '';
    try { config = fs.readFileSync(path.join(home, '.wslconfig'), 'utf8'); } catch { /* The file is optional. */ }
    const parsed = parseWslConfig(config);
    wsl.configuredNetworkingMode = parsed.networkingMode;
    wsl.configuredLocalhostForwarding = parsed.localhostForwarding;
    try {
      const { stdout } = await execFileImpl('wsl.exe', ['-l', '-q'], { windowsHide: true, timeout: 15000, encoding: 'utf8' });
      wsl.distros = parseDistros(stdout);
      wsl.available = wsl.distros.length > 0;
    } catch { wsl.available = false; }
    if (wsl.available) {
      wsl.distro = wsl.distros[0];
      const script = probeScript(port);
      const attempt = async shell => {
        const { stdout } = await execFileImpl('wsl.exe', ['-d', wsl.distro, '-e', shell, '-c', script],
          { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' });
        return parseProbe(stdout);
      };
      try {
        probe = await attempt('sh');
        // A distribution without curl or wget needs bash for the /dev/tcp probe.
        if (probe.tool === 'none' && probe.hasBash) probe = await attempt('bash');
      } catch { probe = null; }
    }
  }

  const diagnosis = diagnose({ bridge, wsl, probe });
  return { bridge, wsl, probe, diagnosis, ok: diagnosis === 'loopback_ok',
    guidance: GUIDANCE[diagnosis].zh, guidanceEn: GUIDANCE[diagnosis].en, notes: NOTES.zh, notesEn: NOTES.en };
}
