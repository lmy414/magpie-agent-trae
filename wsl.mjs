// Read-only WSL reachability diagnostics for the loopback bridge.
//
// Nothing here changes the host, the distribution or the firewall: it reads the
// bridge /health endpoint, the .wslconfig file and one probe inside WSL. The
// bridge keeps listening on 127.0.0.1 only, so a WSL client can reach it only
// when the distribution shares the Windows loopback (mirrored networking) and
// when no proxy sends the request somewhere else.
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
// the loopback bridge, twice: once bypassing any proxy, once the way a client
// that honours http_proxy would send it. The port is validated before it is
// interpolated, and no other caller-controlled text reaches the shell.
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

export function diagnose({ bridge, wsl, probe }) {
  if (!bridge?.ok) return 'bridge_down';
  if (!wsl?.available) return 'wsl_unavailable';
  if (!probe) return 'probe_failed';
  if (probe.tool === 'none') return 'probe_unavailable';
  if (probe.direct.bridge) return probe.proxied.skipped || probe.proxied.bridge ? 'loopback_ok' : 'proxy_intercepts_loopback';
  return wsl.networkingMode === 'mirrored' ? 'loopback_blocked' : 'nat_loopback_unreachable';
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
    zh: 'WSL 可以直接访问桥接。请让客户端使用 http://127.0.0.1:<端口>，不要改成局域网地址。',
    en: 'WSL reaches the bridge directly. Point the client at http://127.0.0.1:<port> and do not switch to a LAN address.',
  },
  proxy_intercepts_loopback: {
    zh: '直连正常，但遵循 http_proxy 的请求失败：代理把 127.0.0.1 也接走了。把 127.0.0.1 明确写进 no_proxy（curl 不识别 127.* 这类通配），或在客户端禁用代理。',
    en: 'The direct probe works but a request that honours http_proxy fails: the proxy also takes 127.0.0.1. List 127.0.0.1 explicitly in no_proxy (curl does not match wildcards such as 127.*), or disable the proxy for that client.',
  },
  loopback_blocked: {
    zh: '.wslconfig 已声明 mirrored，但回环仍不可达。执行 wsl --shutdown 后重试，并确认 WSL 不低于 2.0.5、Windows 为 11 23H2 及以上。',
    en: '.wslconfig declares mirrored networking but loopback is still unreachable. Run wsl --shutdown and retry, and confirm WSL 2.0.5 or newer on Windows 11 23H2 or newer.',
  },
  nat_loopback_unreachable: {
    zh: 'WSL 使用 NAT 网络，访问不到 Windows 的 127.0.0.1。请改用镜像网络：wsl --networking-mode mirrored，或在 %USERPROFILE%\\.wslconfig 的 [wsl2] 写入 networkingMode=mirrored 后执行 wsl --shutdown。不要改成局域网地址：桥接只监听 127.0.0.1 并拒绝非回环客户端，插件不会为此开放局域网或修改防火墙。',
    en: 'WSL uses NAT networking and cannot reach the Windows loopback. Switch to mirrored networking with wsl --networking-mode mirrored, or set networkingMode=mirrored under [wsl2] in %USERPROFILE%\\.wslconfig and run wsl --shutdown. Do not switch to a LAN address: the bridge listens on 127.0.0.1 only and rejects non-loopback clients, and the plugin will not open the LAN or change the firewall for it.',
  },
};

const NOTES = {
  zh: [
    '桥接只监听 127.0.0.1，只接受本机回环客户端，并要求本地桥接标记；诊断不会改变这一点。',
    '看到 504（例如 volc-dcdn）或 502 且响应来自代理或 CDN，说明请求没有到达桥接。',
    '诊断只读取 /health、.wslconfig 和 WSL 内的探测结果，不写任何文件，不修改防火墙或网络配置。',
  ],
  en: [
    'The bridge listens on 127.0.0.1 only, accepts loopback clients only and requires the local bridge marker; the check does not change that.',
    'A 504 (for example volc-dcdn) or a 502 that comes from a proxy or CDN means the request never reached the bridge.',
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

  const wsl = { available: false, distros: [], networkingMode: null, localhostForwarding: null, distro: null };
  let probe = null;
  if (platform === 'win32') {
    let config = '';
    try { config = fs.readFileSync(path.join(home, '.wslconfig'), 'utf8'); } catch { /* The file is optional. */ }
    Object.assign(wsl, parseWslConfig(config));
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
