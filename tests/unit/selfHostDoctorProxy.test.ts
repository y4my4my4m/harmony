/**
 * harmony doctor behind a proxy or a Cloudflare Tunnel. A tunnel hostname routed to
 * http://localhost:80, or a proxied record under SSL/TLS mode Flexible, reaches Caddy over HTTP,
 * and Caddy answers every request with a 308 to the same URL over HTTPS: browsers report too
 * many redirects. Observed 2026-12-13 on a 1.9.9 instance whose doctor reported 0 FAIL: with
 * internal TLS the checks went through the server's own port only, and the missing API name was
 * a WARN. The functions run against stand-in DNS and fetch answers.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const SELF_HOST = resolve(__dirname, '../../self-host')
const doctor = readFileSync(join(SELF_HOST, 'doctor.sh'), 'utf8')
const fn = (name: string) => {
  const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(doctor)?.[0]
  if (!body) throw new Error(`doctor.sh has no ${name}()`)
  return body
}
/** A top-level line of doctor.sh, by its start. */
const line = (start: string) => {
  const found = doctor.split('\n').find((l) => l.startsWith(start))
  if (!found) throw new Error(`doctor.sh has no line ${start}`)
  return found
}

const PUBLIC4 = '203.0.113.9'
const CLOUDFLARE = '104.16.0.1'
const ADD_HOST =
  'give it the extra host host.docker.internal:host-gateway: in docker compose, extra_hosts: ["host.docker.internal:host-gateway"] on its service, then docker compose up -d; ' +
  'started by docker run, start a second connector of the same tunnel with --add-host=host.docker.internal:host-gateway ' +
  '(a token tunnel: cloudflare/cloudflared tunnel run --token <tunnel token>; a credentials-file tunnel: the image, arguments and mounts of tunnel, docker inspect tunnel shows them), ' +
  'and once Cloudflare Zero Trust lists it, docker rm -f tunnel'
const LOOP_TUNNEL = (host: string) => `a Cloudflare Tunnel: public hostname ${host} to https://localhost:443, Origin Server Name ${host}, No TLS Verify on`

type Env = {
  internal?: boolean
  /** CADDY_TLS holds a certificate and key pair (OWN_TLS); internal is then false */
  own?: boolean
  /** PEM file served_cert answers with; none without */
  cert?: string
  /** SETUP in .env: public, tunnel or lan; empty for an install without that answer */
  setup?: string
  /** name -> its public A and AAAA records, as DNS-over-HTTPS answers; none without an answer */
  doh?: Record<string, string[]>
  public4?: string
  public6?: string
  /** name -> IPv4 */
  dns4?: Record<string, string>
  /** name -> IPv6 */
  dns6?: Record<string, string>
  /** Cloudflare zone of every name below it */
  zone?: string
  tunnelDnsOnly?: string
  voice?: boolean
  domain?: string
  dbDomain?: string
  /** stand-in fetch: public answer */
  pubCode?: string
  pubHdr?: string
  pubBody?: string
  localCode?: string
  localBody?: string
  /** name of a cloudflared container without a host.docker.internal extra host */
  unresolved?: string
  /** doctor's own fetch over a stand-in curl: exit status of a public request verified with the
   * system's roots, and the answer to one verified with Caddy's root (CA_ARGS when set): its exit
   * status, code and the address it connected to (%{remote_ip}; default 127.0.0.1, /etc/hosts).
   * at: the exit status of a request sent to that address (--resolve) instead. untrusted: a
   * request to this server passes with CA_ARGS only. */
  curl?: { systemRc: number; caRc?: number; caCode?: string; caIp?: string; ca?: boolean; at?: Record<string, number>; untrusted?: boolean }
}

/** One report per line: LEVEL|check|detail|fix; then `calls:` and the fetches made. */
const run = (env: Env, body: string) => {
  const domain = env.domain ?? 'chat.example.com'
  const table = (m: Record<string, string> = {}) => Object.entries(m).map(([k, v]) => `${k} ${v}`).join('\n')
  const r = spawnSync('bash', ['-c', `set -uo pipefail
source "${join(SELF_HOST, 'lib.sh')}"
report() { printf '%s|%s|%s|%s\\n' "$1" "$2" "$3" "\${4:-}"; }
section() { :; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
printf '%s\\n' "$DNS4_TABLE" > "$TMP/dns4"; printf '%s\\n' "$DNS6_TABLE" > "$TMP/dns6"
printf '%s\\n' "$DOH_TABLE" > "$TMP/doh"; printf '%s\\n' "$AT_TABLE" > "$TMP/at"
${fn('fetch')}${fn('public_records')}${fn('fail_own_public')}${fn('fail_own_record')}${fn('behind_proxy')}${fn('public_path')}${fn('explain_public')}${fn('probe')}${fn('check_realtime_socket')}${fn('check_dns')}${fn('check_tls')}
resolve4() { awk -v n="$1" '$1 == n {print $2}' "$TMP/dns4"; }
resolve6() { awk -v n="$1" '$1 == n {print $2}' "$TMP/dns6"; }
tunnel_dns_only() { [[ "$1" == "$TUNNEL_DNS_ONLY" ]]; }
cloudflare_zone() { [[ -n "$CF_ZONE" && "$1" == *".$CF_ZONE" ]] && printf '%s' "$CF_ZONE"; return 0; }
edge_cert_missing() { return 1; }
cloudflared_host() { if [[ -n "$T_UNRESOLVED" ]]; then printf host.docker.internal; else printf localhost; fi; }
cloudflared_unresolved() { [[ -n "$T_UNRESOLVED" ]] && printf '%s' "$T_UNRESOLVED"; }
env_get() { if [[ "$2" == SETUP ]]; then printf '%s' "$T_SETUP"; else printf anon; fi; }
doh_records() { awk -v n="$1" -v t="$2" '$1 == n && (t == "AAAA") == ($2 ~ /:/) {print $2}' "$TMP/doh"; }
served_cert() { echo "served_cert $1" >> "$TMP/calls"; [[ -z "$T_CERT" ]] || cat "$T_CERT"; }
instance_names() { printf '%s\\n' "$DOMAIN" "$DB_DOMAIN"; $VOICE && printf '%s\\n' "$LIVEKIT_DOMAIN"; return 0; }
if [[ -z "$T_CURL" ]]; then
fetch() {
  local where="$1" url="$2" out="$3"
  printf '%s %s\\n' "$where" "\${url%%\\?*}" >> "$TMP/calls"
  if [[ "$where" == public ]]; then
    printf '%b' "$PUB_HDR" > "$out.hdr"; printf '%s' "$PUB_BODY" > "$out"; printf '%s' "$PUB_CODE"
  else
    printf '%s' "$LOCAL_BODY" > "$out"; printf '%s' "$LOCAL_CODE"
  fi
}
else
read -r T_SYSTEM_RC T_CA_RC T_CA_CODE T_CA_IP <<<"$T_CURL"
curl() {
  local a out="" at="" ca="" w="" rc="$T_SYSTEM_RC" ip="$T_CA_IP"
  local -a args=("$@")
  for ((a = 0; a < \${#args[@]}; a++)); do
    case "\${args[a]}" in -o) out="\${args[a + 1]}" ;; -w) w="\${args[a + 1]}" ;; --resolve) at="\${args[a + 1]#*:*:}" ;; --cacert) ca=' with Caddy root' ;; -k) ca=' with -k' ;; esac
  done
  if [[ "$at" == 127.0.0.1 ]]; then
    echo "local \${args[\${#args[@]} - 1]%%\\?*}" >> "$TMP/calls"
    [[ -z "$T_UNTRUSTED" || -n "$ca" ]] || { printf 000; return 60; }
    printf '%s' "$LOCAL_BODY" > "$out"; printf '%s' "$LOCAL_CODE"; return 0
  fi
  if [[ -n "$at" ]]; then rc="$(awk -v n="$at" '$1 == n {print $2}' "$TMP/at")"; ip="$at"; fi
  echo "public\${at:+ at $at}$ca \${args[\${#args[@]} - 1]%%\\?*}" >> "$TMP/calls"
  if [[ "$rc" == 0 ]]; then printf '%s' "$PUB_BODY" > "$out"; printf '%s' "$PUB_CODE"; return 0; fi
  if [[ -n "$ca" ]]; then
    [[ "$T_CA_RC" == 0 || "$T_CA_RC" == 28 ]] && printf '%s' "$PUB_BODY" > "$out"
    printf '%s' "$T_CA_CODE"; [[ "$w" != *remote_ip* ]] || printf ' %s' "$ip"
    return "$T_CA_RC"
  fi
  echo "curl: ($rc) SSL certificate problem: unable to get local issuer certificate" >&2
  printf 000; return "$rc"
}
fi
DOMAIN="$T_DOMAIN"; DB_DOMAIN="$T_DB_DOMAIN"; LIVEKIT_DOMAIN="$T_LK_DOMAIN"
INTERNAL_TLS=$T_INTERNAL; OWN_TLS=$T_OWN; OFFLINE=false; VOICE=$T_VOICE; SETUP="$T_SETUP"; ENV_FILE=.env
${line('LAN_ANSWER=')}
PUBLIC4="$T_PUBLIC4"; PUBLIC6="$T_PUBLIC6"; LOCAL_ADDR=127.0.0.1; LOCAL_PORT=443; CA_ARGS=()
${line('$OWN_TLS && CA_ARGS=')}
[[ -z "$T_CA" ]] || CA_ARGS=(--cacert "$TMP/root.crt")
${body}
echo calls:; cat "$TMP/calls" 2>/dev/null`], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DNS4_TABLE: table(env.dns4),
      DNS6_TABLE: table(env.dns6),
      DOH_TABLE: Object.entries(env.doh ?? {}).flatMap(([name, addrs]) => addrs.map((a) => `${name} ${a}`)).join('\n'),
      AT_TABLE: Object.entries(env.curl?.at ?? {}).map(([addr, rc]) => `${addr} ${rc}`).join('\n'),
      T_UNTRUSTED: env.curl?.untrusted ? '1' : '',
      TUNNEL_DNS_ONLY: env.tunnelDnsOnly ?? '',
      CF_ZONE: env.zone ?? '',
      T_DOMAIN: domain,
      T_DB_DOMAIN: env.dbDomain ?? `db.${domain}`,
      T_LK_DOMAIN: `live.${domain}`,
      T_INTERNAL: String(env.own ? false : (env.internal ?? true)),
      T_OWN: String(env.own ?? false),
      T_CERT: env.cert ?? '',
      T_SETUP: env.setup ?? '',
      T_VOICE: String(env.voice ?? false),
      T_PUBLIC4: env.public4 ?? PUBLIC4,
      T_PUBLIC6: env.public6 ?? '',
      PUB_CODE: env.pubCode ?? '000',
      PUB_HDR: env.pubHdr ?? '',
      PUB_BODY: env.pubBody ?? '',
      LOCAL_CODE: env.localCode ?? '200',
      LOCAL_BODY: env.localBody ?? '',
      T_UNRESOLVED: env.unresolved ?? '',
      T_CURL: env.curl ? `${env.curl.systemRc} ${env.curl.caRc ?? 0} ${env.curl.caCode ?? '200'} ${env.curl.caIp ?? '127.0.0.1'}` : '',
      T_CA: env.curl && env.curl.ca !== false && env.internal !== false && !env.own ? '1' : '',
    },
  })
  expect(r.stderr).toBe('')
  const [reports, calls] = r.stdout.split('calls:\n')
  return { lines: reports.trim().split('\n').filter(Boolean), calls: calls.trim().split('\n').filter(Boolean) }
}

const explain = (env: Env, code: string, hdr: string, url: string) =>
  run(env, `printf '%b' "${hdr}" > "$TMP/x.hdr"
explain_public ${code} "$TMP/x" '${url}'
printf '%s|%s\\n' "$PUBLIC_WHY" "$PUBLIC_FIX"`).lines[0]

const CF = 'cf-ray: 8f00000000000000-NRT\\r\\nserver: cloudflare\\r\\n'

describe('explain_public', () => {
  const url = 'https://chat.example.com/.well-known/nodeinfo'

  it('names a redirect to the same URL through Cloudflare: the tunnel route, or mode Full with internal TLS', () => {
    expect(explain({}, '308', `HTTP/2 308\\r\\nlocation: ${url}\\r\\n${CF}`, url)).toBe(
      'HTTP 308 to the same URL, a redirect loop (browsers: too many redirects): the proxy in front connects to Caddy over HTTP, which Caddy redirects to HTTPS|' +
        `${LOOP_TUNNEL('chat.example.com')}; a proxied record: Cloudflare, SSL/TLS, encryption mode Full, not Flexible`,
    )
  })

  it('asks for Full (strict) with Let\'s Encrypt', () => {
    expect(explain({ internal: false }, '308', `HTTP/2 308\\r\\nLocation: ${url}\\r\\n${CF}`, url)).toMatch(/encryption mode Full \(strict\), not Flexible$/)
  })

  it('compares without the query: Caddy echoes the request URI', () => {
    const q = 'https://chat.example.com/.well-known/webfinger?resource=acct:admin@chat.example.com'
    expect(explain({}, '308', `HTTP/2 308\\r\\nlocation: ${q}\\r\\n${CF}`, q)).toMatch(/^HTTP 308 to the same URL/)
  })

  it('reads a redirect elsewhere as a login in front of the instance', () => {
    expect(explain({}, '301', `HTTP/2 301\\r\\nlocation: https://chat.example.com/login\\r\\n${CF}`, url)).toBe(
      'HTTP 301 (Server: cloudflare) from Cloudflare, a redirect to https://chat.example.com/login: usually a login in front of the instance|' +
        'exempt chat.example.com from the login (Cloudflare Access, an SSO proxy): other servers and the apps call it without one',
    )
    expect(
      explain({}, '302', 'HTTP/2 302\\r\\nlocation: https://team.cloudflareaccess.com/cdn-cgi/access/login/chat.example.com?kid=1\\r\\n', url),
    ).toMatch(/^HTTP 302 from the proxy in front of this server, a redirect to https:\/\/team\.cloudflareaccess\.com\/cdn-cgi\/access\/login\/chat\.example\.com: /)
  })

  it('names another proxy without Cloudflare\'s settings', () => {
    expect(explain({}, '308', `HTTP/1.1 308\\r\\nLocation: ${url}\\r\\n`, url)).toMatch(/\|the proxy in front must connect to Caddy over HTTPS, port 443$/)
  })

  it('reads Cloudflare\'s origin errors', () => {
    expect(explain({}, '526', `HTTP/2 526\\r\\n${CF}`, url)).toBe(
      "Cloudflare refuses the certificate Caddy serves (HTTP 526)|Cloudflare, SSL/TLS: encryption mode Full, not Full (strict); Caddy's certificates come from its own CA",
    )
    expect(explain({ internal: false }, '526', `HTTP/2 526\\r\\n${CF}`, url)).toMatch(/\|harmony logs caddy: the Let's Encrypt certificate is missing or expired$/)
    expect(explain({}, '530', `HTTP/2 530\\r\\n${CF}`, url)).toMatch(/^Cloudflare finds no origin for chat.example.com \(HTTP 530\).*\|start cloudflared/)
    expect(explain({}, '502', `HTTP/2 502\\r\\n${CF}`, url)).toBe(`Cloudflare has no usable answer from this server (HTTP 502)|${LOOP_TUNNEL('chat.example.com')}`)
    expect(explain({}, '522', `HTTP/2 522\\r\\n${CF}`, url)).toMatch(/^Cloudflare cannot connect to this server \(HTTP 522\)\|port 443 open/)
  })

  it('names the cloudflared container a 502 route to host.docker.internal needs the --add-host for', () => {
    expect(explain({ unresolved: 'tunnel' }, '502', `HTTP/2 502\\r\\n${CF}`, url)).toBe(
      'Cloudflare has no usable answer from this server (HTTP 502)|a Cloudflare Tunnel: public hostname chat.example.com to https://host.docker.internal:443, ' +
        `Origin Server Name chat.example.com, No TLS Verify on; cloudflared's container tunnel cannot resolve host.docker.internal: ${ADD_HOST}`,
    )
  })

  it('keeps the --add-host advice to Cloudflare\'s 502, the answer a route cloudflared cannot resolve gets', () => {
    const tunnel = 'a Cloudflare Tunnel: public hostname chat.example.com to https://host.docker.internal:443, Origin Server Name chat.example.com, No TLS Verify on'
    expect(explain({ unresolved: 'tunnel' }, '308', `HTTP/2 308\\r\\nlocation: ${url}\\r\\n${CF}`, url)).toMatch(
      new RegExp(`\\|${tunnel}; a proxied record: Cloudflare, SSL/TLS, encryption mode Full, not Flexible$`),
    )
    expect(explain({ unresolved: 'tunnel' }, '522', `HTTP/2 522\\r\\n${CF}`, url)).toBe(
      `Cloudflare cannot connect to this server (HTTP 522)|port 443 open to the internet at the firewall and the router; or ${tunnel}`,
    )
    expect(explain({ unresolved: 'tunnel' }, '502', 'HTTP/1.1 502\\r\\nserver: nginx\\r\\n', url)).not.toContain('host.docker.internal')
  })

  it('names another proxy\'s answer by its code and Server header, with the code\'s usual cause', () => {
    expect(explain({}, '502', 'HTTP/1.1 502\\r\\nserver: nginx\\r\\n', url)).toBe(
      'HTTP 502 (Server: nginx) from the proxy in front of this server, which has no usable answer from Caddy|' +
        "the proxy's upstream for chat.example.com: https://<this server>:443, TLS server name chat.example.com, certificate check off or Caddy's root trusted",
    )
    expect(explain({ internal: false }, '504', 'HTTP/1.1 504\\r\\nServer: HAProxy\\r\\n', url)).toBe(
      'HTTP 504 (Server: HAProxy) from the proxy in front of this server, which has no usable answer from Caddy|' +
        "the proxy's upstream for chat.example.com: https://<this server>:443, TLS server name chat.example.com",
    )
    expect(explain({}, '403', 'HTTP/1.1 403\\r\\nServer: Traefik\\r\\n', url)).toBe(
      'HTTP 403 (Server: Traefik) from the proxy in front of this server, which refuses the request: an address allowlist or an access rule|' +
        'let every address reach chat.example.com without a login (an IP allowlist, a WAF rule, Bot Fight Mode, Cloudflare Access): other servers and the apps call it',
    )
    expect(explain({}, '403', `HTTP/2 403\\r\\n${CF}`, url)).toMatch(/^HTTP 403 \(Server: cloudflare\) from Cloudflare, which refuses the request/)
    expect(explain({}, '530', 'HTTP/1.1 530\\r\\n', url)).toBe('HTTP 530 from the proxy in front of this server|')
    expect(explain({}, '404', 'HTTP/1.1 404\\r\\nserver: nginx\\r\\n', url)).toBe('HTTP 404 (Server: nginx) from the proxy in front of this server|')
  })

  it('leaves no answer unexplained', () => {
    expect(explain({}, '000', '', url)).toBe('|')
  })
})

describe('probe with internal TLS', () => {
  const nodeinfo = `probe nodeinfo "/.well-known/nodeinfo" '"links"' "harmony logs federation-server"`
  const loop = (url: string) => `HTTP/2 308\\r\\nlocation: ${url}\\r\\n${CF}`

  it('fails a name behind a tunnel that loops, though this server answers', () => {
    const url = 'https://chat.example.com/.well-known/nodeinfo'
    const { lines, calls } = run({ dns4: { 'chat.example.com': CLOUDFLARE }, pubCode: '308', pubHdr: loop(url), localBody: '{"links":[]}' }, nodeinfo)
    expect(lines).toEqual([
      `FAIL|nodeinfo|answers on this server but not at ${url} from here: HTTP 308 to the same URL, a redirect loop (browsers: too many redirects): the proxy in front connects to Caddy over HTTP, which Caddy redirects to HTTPS|` +
        `${LOOP_TUNNEL('chat.example.com')}; a proxied record: Cloudflare, SSL/TLS, encryption mode Full, not Flexible`,
    ])
    expect(calls).toEqual([`public ${url}`, `local ${url}`])
  })

  it('passes a name behind a tunnel that answers', () => {
    const { lines } = run({ dns4: { 'chat.example.com': CLOUDFLARE }, pubCode: '200', pubBody: '{"links":[]}' }, nodeinfo)
    expect(lines).toEqual(['OK|nodeinfo|https://chat.example.com/.well-known/nodeinfo|'])
  })

  it('checks a LAN name through this server only, as before', () => {
    const { lines, calls } = run({ dns4: { 'chat.example.com': '192.168.1.5' }, localBody: '{"links":[]}' }, nodeinfo)
    expect(lines).toEqual(['OK|nodeinfo|https://chat.example.com/.well-known/nodeinfo (internal TLS; checked through 127.0.0.1:443)|'])
    expect(calls).toEqual(['local https://chat.example.com/.well-known/nodeinfo'])
  })

  it('checks through this server only while its own address is unknown', () => {
    const { calls } = run({ public4: '', dns4: { 'chat.example.com': CLOUDFLARE }, localBody: '{"links":[]}' }, nodeinfo)
    expect(calls).toEqual(['local https://chat.example.com/.well-known/nodeinfo'])
  })

  it('keeps the DNS, firewall or NAT fix for no answer with Let\'s Encrypt', () => {
    const { lines } = run({ internal: false, dns4: { 'chat.example.com': PUBLIC4 }, localBody: '{"links":[]}' }, nodeinfo)
    expect(lines).toEqual([
      'FAIL|nodeinfo|answers on this server but not at https://chat.example.com/.well-known/nodeinfo from here|DNS of chat.example.com, the firewall (80/443) or NAT',
    ])
  })

  it('names the code another proxy answers with, not DNS or NAT', () => {
    const url = 'https://chat.example.com/.well-known/nodeinfo'
    const proxied = { dns4: { 'chat.example.com': '198.51.100.7' }, localBody: '{"links":[]}' }
    expect(run({ ...proxied, pubCode: '503', pubHdr: 'HTTP/1.1 503\\r\\nServer: nginx\\r\\n' }, nodeinfo).lines).toEqual([
      `FAIL|nodeinfo|answers on this server but not at ${url} from here: HTTP 503 (Server: nginx) from the proxy in front of this server, which has no usable answer from Caddy|` +
        "the proxy's upstream for chat.example.com: https://<this server>:443, TLS server name chat.example.com, certificate check off or Caddy's root trusted",
    ])
    expect(run({ ...proxied, pubCode: '404', pubHdr: 'HTTP/1.1 404\\r\\n' }, nodeinfo).lines).toEqual([
      `FAIL|nodeinfo|answers on this server but not at ${url} from here: HTTP 404 from the proxy in front of this server|` +
        'the proxy in front must pass chat.example.com to this server: https://<this server>:443, TLS server name chat.example.com',
    ])
  })
})

describe('probe with internal TLS, answered by this server\'s own Caddy', () => {
  const nodeinfo = `probe nodeinfo "/.well-known/nodeinfo" '"links"' "harmony logs federation-server"`
  const url = 'https://chat.example.com/.well-known/nodeinfo'
  const local = 'https://chat.example.com:443/.well-known/nodeinfo'
  // /etc/hosts maps the domain here while public DNS names Cloudflare.
  const own = { dns4: { 'chat.example.com': CLOUDFLARE }, pubBody: '{"links":[]}', localBody: '{"links":[]}' }

  it('passes a public request whose certificate only Caddy\'s root verifies', () => {
    const { lines, calls } = run({ ...own, curl: { systemRc: 60 } }, nodeinfo)
    expect(lines).toEqual([`OK|nodeinfo|${url} (answered by this server's own Caddy)|`])
    expect(calls).toEqual([`public ${url}`, `public with Caddy root ${url}`])
  })

  it('fails as before when Caddy\'s root does not verify it either: another server answered', () => {
    const { lines, calls } = run({ ...own, curl: { systemRc: 60, caRc: 60, caCode: '000' } }, nodeinfo)
    expect(lines).toEqual([`FAIL|nodeinfo|answers on this server but not at ${url} from here|DNS of chat.example.com, the firewall (80/443) or NAT`])
    expect(calls).toEqual([`public ${url}`, `public with Caddy root ${url}`, `local ${local}`])
  })

  it('retries nothing without Caddy\'s root, for another curl error, or with Let\'s Encrypt', () => {
    expect(run({ ...own, curl: { systemRc: 60, ca: false } }, nodeinfo).calls).toEqual([`public ${url}`, `local ${local}`])
    expect(run({ ...own, curl: { systemRc: 7 } }, nodeinfo).calls).toEqual([`public ${url}`, `local ${local}`])
    expect(run({ ...own, internal: false, curl: { systemRc: 60 } }, nodeinfo).calls).toEqual([`public ${url}`, `local ${local}`])
  })

  it('passes the realtime upgrade the same way', () => {
    const { lines } = run({ dns4: { 'db.chat.example.com': CLOUDFLARE }, localCode: '101', curl: { systemRc: 60, caCode: '101' } }, 'check_realtime_socket')
    expect(lines).toEqual(["OK|realtime|wss://db.chat.example.com/realtime/v1/websocket upgrades (answered by this server's own Caddy)|"])
  })

  it('notes the realtime upgrade that holds the connection until --max-time (curl exit 28)', () => {
    const { lines } = run({ dns4: { 'db.chat.example.com': CLOUDFLARE }, localCode: '101', curl: { systemRc: 60, caRc: 28, caCode: '101' } }, 'check_realtime_socket')
    expect(lines).toEqual(["OK|realtime|wss://db.chat.example.com/realtime/v1/websocket upgrades (answered by this server's own Caddy)|"])
  })

  it('passes only at a loopback or private address: this host and its network', () => {
    for (const caIp of ['127.0.1.1', '::1', '10.1.2.3', '172.20.0.4', '192.168.1.5', '100.64.0.9', 'fd12:3456::1', 'fe80::1']) {
      expect(run({ ...own, curl: { systemRc: 60, caIp } }, nodeinfo).lines, caIp).toEqual([`OK|nodeinfo|${url} (answered by this server's own Caddy)|`])
    }
  })

  it('fails at a public address: visitors there get Caddy\'s own certificate', () => {
    const fix = (host: string, addr: string) =>
      `route ${host} through a proxy or a Cloudflare Tunnel instead of straight to ${addr}, or use Let's Encrypt (harmony config, answer 1)`
    for (const caIp of ['198.51.100.7', '2001:db8:1::7', '100.128.0.1']) {
      const { lines, calls } = run({ ...own, doh: { 'chat.example.com': [caIp] }, curl: { systemRc: 60, caIp } }, nodeinfo)
      expect(lines, caIp).toEqual([
        `FAIL|nodeinfo|${url} answers from this server's own Caddy at ${caIp}, a public address: visitors and other servers that connect there get a certificate from Caddy's own CA and refuse it|${fix('chat.example.com', caIp)}`,
      ])
      expect(calls).toEqual([`public ${url}`, `public with Caddy root ${url}`])
    }
    expect(run({ ...own, doh: { 'chat.example.com': ['198.51.100.7'] }, curl: { systemRc: 60, caCode: '404', caIp: '198.51.100.7' } }, nodeinfo).lines[0]).toMatch(/^FAIL\|nodeinfo\|.* at 198\.51\.100\.7, a public address: /)
    const { lines } = run(
      { dns4: { 'db.chat.example.com': CLOUDFLARE }, doh: { 'db.chat.example.com': ['198.51.100.7'] }, localCode: '101', curl: { systemRc: 60, caRc: 28, caCode: '101', caIp: '198.51.100.7' } },
      'check_realtime_socket',
    )
    expect(lines).toEqual([
      "FAIL|realtime|wss://db.chat.example.com/realtime/v1/websocket answers from this server's own Caddy at 198.51.100.7, a public address: visitors and other servers that connect there get a certificate from Caddy's own CA and refuse it|" +
        fix('db.chat.example.com', '198.51.100.7'),
    ])
  })

  it('passes at a public address only this network\'s DNS gives, and under SETUP=lan at any', () => {
    // The LAN's DNS answers with the server's stable global IPv6; its outgoing one (PUBLIC6) is another.
    const V6 = '2001:db8:5::10'
    const lan: Env = {
      public6: '2001:db8:5:0:aaaa::1', pubBody: '{"links":[]}', localBody: '{"links":[]}', curl: { systemRc: 60, caIp: V6 },
      dns4: { 'chat.example.com': '192.168.1.5', 'db.chat.example.com': '192.168.1.5' }, dns6: { 'chat.example.com': V6, 'db.chat.example.com': V6 },
    }
    const held = { 'chat.example.com': [V6], 'db.chat.example.com': [V6] }
    const socket: Env = { ...lan, localCode: '101', curl: { systemRc: 60, caRc: 28, caCode: '101', caIp: V6 } }
    const ok = [`OK|nodeinfo|${url} (answered by this server's own Caddy)|`]
    const okSocket = ["OK|realtime|wss://db.chat.example.com/realtime/v1/websocket upgrades (answered by this server's own Caddy)|"]
    for (const env of [{ setup: 'lan' }, { setup: 'lan', doh: held }, {}, { doh: { 'chat.example.com': [CLOUDFLARE], 'db.chat.example.com': [CLOUDFLARE] } }] as Env[]) {
      expect(run({ ...lan, ...env }, nodeinfo).lines, JSON.stringify(env)).toEqual(ok)
      expect(run({ ...socket, ...env }, 'check_realtime_socket').lines, JSON.stringify(env)).toEqual(okSocket)
    }
    expect(run({ ...lan, doh: held }, nodeinfo).lines[0]).toContain(`FAIL|nodeinfo|${url} answers from this server's own Caddy at ${V6}, a public address: `)
    expect(run({ ...socket, doh: held }, 'check_realtime_socket').lines[0]).toMatch(/^FAIL\|realtime\|.* at 2001:db8:5::10, a public address: /)
  })
})

describe('internal TLS whose public record is this server\'s own address', () => {
  const nodeinfo = `probe nodeinfo "/.well-known/nodeinfo" '"links"' "harmony logs federation-server"`
  const url = 'https://chat.example.com/.well-known/nodeinfo'
  const names = (addr: string) => ({ 'chat.example.com': addr, 'db.chat.example.com': addr })
  const records = (...addrs: string[]) => ({ 'chat.example.com': addrs, 'db.chat.example.com': addrs })
  /** Requests to the own address fail the system's roots and pass Caddy's: it is this Caddy. */
  const direct: Env = { dns4: names(PUBLIC4), doh: records(PUBLIC4), pubCode: '200', pubBody: '{"links":[]}', localBody: '{"links":[]}', curl: { systemRc: 60, at: { [PUBLIC4]: 60 } } }
  const fail = (check: string, shown: string, host: string, addr: string) =>
    `FAIL|${check}|${shown} answers from this server's own Caddy at ${addr}, a public address: visitors and other servers that connect there get a certificate from Caddy's own CA and refuse it|` +
    `route ${host} through a proxy or a Cloudflare Tunnel instead of straight to ${addr}, or use Let's Encrypt (harmony config, answer 1)`
  const local = [`OK|nodeinfo|${url} (internal TLS; checked through 127.0.0.1:443)|`]

  it('fails when Caddy\'s own CA answers there, asked once for every check of a name', () => {
    const { lines, calls } = run(direct, `${nodeinfo}\n${nodeinfo}`)
    expect(lines).toEqual(Array(2).fill(fail('nodeinfo', url, 'chat.example.com', PUBLIC4)))
    expect(calls).toEqual([`public at ${PUBLIC4} https://chat.example.com/`, `public at ${PUBLIC4} with Caddy root https://chat.example.com/`])
    expect(run({ ...direct, localCode: '101' }, 'check_realtime_socket').lines).toEqual([
      fail('realtime', 'wss://db.chat.example.com/realtime/v1/websocket', 'db.chat.example.com', PUBLIC4),
    ])
  })

  it('fails behind a split-horizon or /etc/hosts answer too, and at the IPv6 address', () => {
    const V6 = '2001:db8:5::10'
    expect(run({ ...direct, dns4: names('192.168.1.5') }, nodeinfo).lines).toEqual([fail('nodeinfo', url, 'chat.example.com', PUBLIC4)])
    expect(run({ ...direct, dns4: names('127.0.1.1') }, nodeinfo).lines).toEqual([fail('nodeinfo', url, 'chat.example.com', PUBLIC4)])
    const six: Env = { ...direct, public6: V6, doh: records(PUBLIC4, V6), curl: { systemRc: 60, at: { [PUBLIC4]: 7, [V6]: 60 } } }
    expect(run(six, nodeinfo).lines).toEqual([fail('nodeinfo', url, 'chat.example.com', V6)])
  })

  it('keeps the local result without an answer there (no hairpin NAT), or with a proxy\'s certificate', () => {
    for (const rc of [7, 28, 0]) expect(run({ ...direct, curl: { systemRc: 60, at: { [PUBLIC4]: rc } } }, nodeinfo).lines, `curl ${rc}`).toEqual(local)
    // 60 twice: another server's certificate, which neither the system nor Caddy's root verifies.
    expect(run({ ...direct, curl: { systemRc: 60, caRc: 60, caCode: '000', at: { [PUBLIC4]: 60 } } }, nodeinfo).lines).toEqual(local)
  })

  it('asks nothing under SETUP=lan or tunnel, without a public record, or for another address', () => {
    const here = ['local https://chat.example.com:443/.well-known/nodeinfo']
    for (const env of [{ setup: 'lan' }, { setup: 'tunnel' }, { doh: {} }, { doh: records('198.51.100.7') }, { public4: '' }] as Env[]) {
      const { lines, calls } = run({ ...direct, ...env }, nodeinfo)
      expect(lines, JSON.stringify(env)).toEqual(local)
      expect(calls, JSON.stringify(env)).toEqual(here)
    }
  })
})

describe('check_realtime_socket with internal TLS', () => {
  it('fails an API name behind a tunnel that loops', () => {
    const url = 'https://db-chat.example.com/realtime/v1/websocket?apikey=anon&vsn=1.0.0'
    const { lines } = run(
      { dbDomain: 'db-chat.example.com', dns4: { 'db-chat.example.com': CLOUDFLARE }, localCode: '101', pubCode: '308', pubHdr: `HTTP/1.1 308\\r\\nLocation: ${url}\\r\\n${CF}` },
      'check_realtime_socket',
    )
    expect(lines).toEqual([
      'FAIL|realtime|upgrades on this server but not at wss://db-chat.example.com/realtime/v1/websocket from here: HTTP 308 to the same URL, a redirect loop (browsers: too many redirects): the proxy in front connects to Caddy over HTTP, which Caddy redirects to HTTPS|' +
        `${LOOP_TUNNEL('db-chat.example.com')}; a proxied record: Cloudflare, SSL/TLS, encryption mode Full, not Flexible`,
    ])
  })

  it('names the code another proxy answers an upgrade with', () => {
    const dns4 = { 'db.chat.example.com': '198.51.100.7' }
    expect(run({ dns4, localCode: '101', pubCode: '502', pubHdr: 'HTTP/1.1 502\\r\\nServer: nginx\\r\\n' }, 'check_realtime_socket').lines[0]).toMatch(
      /^FAIL\|realtime\|upgrades on this server but not at wss:\/\/db\.chat\.example\.com\/realtime\/v1\/websocket from here: HTTP 502 \(Server: nginx\) from the proxy in front of this server, which has no usable answer from Caddy\|the proxy's upstream for db\.chat\.example\.com: /,
    )
    expect(run({ dns4, localCode: '101', pubCode: '200', pubHdr: 'HTTP/1.1 200\\r\\nServer: nginx\\r\\n' }, 'check_realtime_socket').lines).toEqual([
      'FAIL|realtime|upgrades on this server but not at wss://db.chat.example.com/realtime/v1/websocket from here: HTTP 200 (Server: nginx) from the proxy in front of this server|' +
        'a proxy in front of Caddy must pass WebSocket upgrades (Cloudflare: Network, WebSockets on)',
    ])
  })

  it('passes a LAN API name on this server\'s answer', () => {
    const { lines, calls } = run({ dns4: { 'db.chat.example.com': '192.168.1.5' }, localCode: '101' }, 'check_realtime_socket')
    expect(lines).toEqual(['OK|realtime|wss://db.chat.example.com/realtime/v1/websocket upgrades|'])
    expect(calls).toEqual(['local https://db.chat.example.com/realtime/v1/websocket'])
  })
})

describe('check_dns: a missing API or voice name', () => {
  const app = 'har.example.com'

  it('fails behind Cloudflare and names a flat replacement the free certificate covers', () => {
    const { lines } = run({ domain: app, zone: 'example.com', voice: true, dns4: { [app]: CLOUDFLARE } }, 'check_dns')
    expect(lines).toEqual([
      `OK|${app}|${CLOUDFLARE}, not this server (${PUBLIC4}): served through a proxy or tunnel, which internal TLS allows|`,
      `FAIL|db.${app}|no DNS record; the app at https://${app} calls it for sign-in, data, uploads and live updates|` +
        `HARMONY_DB_DOMAIN=db-har.example.com harmony install, with db-har.example.com routed like ${app}: Cloudflare's free certificate covers example.com and *.example.com only; or db.${app} routed like ${app} with an Advanced certificate`,
      `FAIL|live.${app}|no DNS record; the app at https://${app} calls it for voice and video|` +
        `HARMONY_LIVEKIT_DOMAIN=live-har.example.com harmony install, with live-har.example.com routed like ${app}: Cloudflare's free certificate covers example.com and *.example.com only; or live.${app} routed like ${app} with an Advanced certificate`,
    ])
  })

  it('fails behind a tunnel record set to DNS only, the app meant to be public', () => {
    const { lines } = run({ domain: app, zone: 'example.com', tunnelDnsOnly: app, dns6: { [app]: 'fd10:aec2:5dae::' } }, 'check_dns')
    expect(lines[0]).toMatch(new RegExp(`^FAIL\\|${app}\\|a Cloudflare Tunnel name set to DNS only`))
    expect(lines[1]).toMatch(new RegExp(`^FAIL\\|db\\.${app}\\|no DNS record; .*\\|HARMONY_DB_DOMAIN=db-har\\.example\\.com harmony install`))
  })

  it('names the record to create for a name one level below the zone', () => {
    const { lines } = run({ zone: 'example.com', dbDomain: 'db-chat.example.com', dns4: { 'chat.example.com': CLOUDFLARE } }, 'check_dns')
    expect(lines[1]).toBe(
      'FAIL|db-chat.example.com|no DNS record; the app at https://chat.example.com calls it for sign-in, data, uploads and live updates|create db-chat.example.com, routed like chat.example.com (the same tunnel, or a proxied record)',
    )
  })

  it('keeps an A record to this server as the fix without a proxy', () => {
    const { lines } = run({ internal: false, domain: app, zone: 'example.com', dns4: { [app]: PUBLIC4 } }, 'check_dns')
    expect(lines[1]).toBe(`FAIL|db.${app}|no DNS record; the app at https://${app} calls it for sign-in, data, uploads and live updates|create: A db.${app} -> ${PUBLIC4}`)
  })

  it('warns on a LAN install', () => {
    const { lines } = run({ dns4: { 'chat.example.com': '192.168.1.5' } }, 'check_dns')
    expect(lines[1]).toMatch(/^WARN\|db\.chat\.example\.com\|no DNS record\|create: A db\.chat\.example\.com -> this server's address/)
  })
})

describe('edge_flat', () => {
  const flat = (name: string) =>
    spawnSync('bash', ['-c', `source "${join(SELF_HOST, 'lib.sh')}"
cloudflare_zone() { [[ "$1" == *.example.com ]] && printf example.com; return 0; }
edge_flat "$1" && printf '%s %s' "$EDGE_ZONE" "$EDGE_FLAT" || printf 'no %s%s' "$EDGE_ZONE" "$EDGE_FLAT"`, 'x', name], { encoding: 'utf8' }).stdout

  it('flattens a name two or more levels below the zone', () => {
    expect(flat('db.har.example.com')).toBe('example.com db-har.example.com')
    expect(flat('a.b.c.example.com')).toBe('example.com a-b-c.example.com')
  })

  it('leaves a name the free certificate covers, or outside Cloudflare', () => {
    expect(flat('har.example.com')).toBe('no ')
    expect(flat('db.har.example.org')).toBe('no ')
  })
})

describe('check_dns reads the setup kind', () => {
  const app = 'har.example.com'
  const route = (name: string) =>
    `add ${name} to the Cloudflare Tunnel as a public hostname (https://localhost:443, Origin Server Name ${name}, No TLS Verify on), which creates its Proxied record`

  it('passes a tunnel install whose names resolve to Cloudflare', () => {
    const { lines } = run({ setup: 'tunnel', domain: app, dbDomain: 'db-har.example.com', dns4: { [app]: CLOUDFLARE, 'db-har.example.com': '104.16.0.2' } }, 'check_dns')
    expect(lines).toEqual([
      `OK|${app}|${CLOUDFLARE}: Cloudflare, Proxied|`,
      'OK|db-har.example.com|104.16.0.2: Cloudflare, Proxied|',
    ])
  })

  it('warns on a tunnel install whose name points at this server', () => {
    const { lines } = run({ setup: 'tunnel', domain: app, dbDomain: 'db-har.example.com', dns4: { [app]: CLOUDFLARE, 'db-har.example.com': PUBLIC4 } }, 'check_dns')
    expect(lines[1]).toBe(
      `WARN|db-har.example.com|points at this server (${PUBLIC4}), not at the Cloudflare Tunnel this instance is set up for|` +
        `delete the A and AAAA records of db-har.example.com, then ${route('db-har.example.com')}`,
    )
  })

  it('warns on a tunnel install whose name is an A record elsewhere, a private one included', () => {
    const { lines } = run(
      { setup: 'tunnel', voice: true, domain: app, dbDomain: 'db-har.example.com', dns4: { [app]: '198.51.100.7', 'db-har.example.com': CLOUDFLARE, 'live.har.example.com': '192.168.1.5' } },
      'check_dns',
    )
    expect(lines[0]).toBe(
      `WARN|${app}|points to 198.51.100.7, not Cloudflare: not through the Cloudflare Tunnel this instance is set up for|delete the A and AAAA records of ${app}, then ${route(app)}`,
    )
    expect(lines[2]).toMatch(/^WARN\|live\.har\.example\.com\|points to 192\.168\.1\.5, not Cloudflare/)
  })

  it('leaves a cloudflared container without host.docker.internal to the probes, and routes there', () => {
    const { lines } = run({ setup: 'tunnel', unresolved: 'tunnel', domain: app, dbDomain: 'db-har.example.com', dns4: { [app]: CLOUDFLARE, 'db-har.example.com': CLOUDFLARE } }, 'check_dns')
    expect(lines).toEqual([`OK|${app}|${CLOUDFLARE}: Cloudflare, Proxied|`, `OK|db-har.example.com|${CLOUDFLARE}: Cloudflare, Proxied|`])
    expect(run({ setup: 'tunnel', unresolved: 'tunnel', domain: app, dbDomain: 'db-har.example.com' }, 'check_dns').lines[0]).toBe(
      `FAIL|${app}|no DNS record|add ${app} to the Cloudflare Tunnel as a public hostname (https://host.docker.internal:443, Origin Server Name ${app}, No TLS Verify on), which creates its Proxied record`,
    )
  })

  it('fails a tunnel install without records, and names the public hostname to add', () => {
    const { lines } = run({ setup: 'tunnel', domain: app, dbDomain: 'db-har.example.com' }, 'check_dns')
    expect(lines).toEqual([`FAIL|${app}|no DNS record|${route(app)}`, `FAIL|db-har.example.com|no DNS record|${route('db-har.example.com')}`])
  })

  it('names the public hostname for a missing API name outside Cloudflare\'s free certificate check', () => {
    const { lines } = run({ setup: 'tunnel', domain: app, dbDomain: 'api.example.org', dns4: { [app]: CLOUDFLARE } }, 'check_dns')
    expect(lines[1]).toBe(`FAIL|api.example.org|no DNS record; the app at https://${app} calls it for sign-in, data, uploads and live updates|${route('api.example.org')}`)
  })

  it('tells a LAN install where the names resolve', () => {
    const { lines } = run({ setup: 'lan', dns4: { 'chat.example.com': '192.168.1.5' } }, 'check_dns')
    expect(lines[1]).toBe(
      "WARN|db.chat.example.com|no DNS record|resolve db.chat.example.com to this server on the network: a local DNS server, the router's DNS, or /etc/hosts on each device",
    )
  })

  it('keeps the A record check of a public install', () => {
    const { lines } = run({ setup: 'public', internal: false, dns4: { 'chat.example.com': CLOUDFLARE, 'db.chat.example.com': PUBLIC4 } }, 'check_dns')
    expect(lines[0]).toBe(
      `FAIL|chat.example.com|points to ${CLOUDFLARE}, this server is ${PUBLIC4}|set: A chat.example.com -> ${PUBLIC4} (DNS only, not proxied, while certificates are issued)`,
    )
    expect(lines[1]).toBe(`OK|db.chat.example.com|${PUBLIC4}|`)
  })
})

describe('a certificate and key pair of the admin\'s own (CADDY_TLS=CERT KEY)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harmony-own-cert-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  /** A self-signed certificate valid DAYS days, issued by SUBJECT, for NAMES. */
  const cert = (file: string, days: number, subject: string, names: string[]) => {
    const out = join(dir, file)
    const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, `${file}.key`),
      '-subj', subject, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`, '-days', String(days), '-out', out], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    return out
  }
  const both = ['chat.example.com', 'db.chat.example.com']
  const dns4 = { 'chat.example.com': PUBLIC4, 'db.chat.example.com': PUBLIC4 }
  const fix = 'replace the certificate and key CADDY_TLS names, then docker compose restart caddy'

  it('names it in the header, apart from Let\'s Encrypt and the internal CA', () => {
    const doctor = readFileSync(join(SELF_HOST, 'doctor.sh'), 'utf8')
    const kind = /^TLS="\$\(env_get "\$ENV_FILE" CADDY_TLS\)"\n[\s\S]*?^esac\n/m.exec(doctor)?.[0]
    const header = /^printf '%sHarmony doctor.*\n/m.exec(doctor)?.[0]
    expect(kind && header).toBeTruthy()
    const head = (tls: string) =>
      spawnSync('bash', ['-c', `set -uo pipefail\nenv_get() { printf '%s' "$T_TLS"; }\nENV_FILE=x; c_bold=""; c_reset=""; DOMAIN=chat.example.com; VERSION=1.9.10; reached=""\n${kind}${header}`], {
        encoding: 'utf8',
        env: { ...process.env, T_TLS: tls },
      }).stdout
    expect(head('/certs/fullchain.pem /certs/privkey.pem')).toBe('Harmony doctor  https://chat.example.com  (images 1.9.10, TLS own certificate)\n')
    expect(head('admin@example.com')).toBe("Harmony doctor  https://chat.example.com  (images 1.9.10, TLS Let's Encrypt)\n")
    expect(head('internal')).toBe('Harmony doctor  https://chat.example.com  (images 1.9.10, TLS internal CA)\n')
    expect(head('')).toBe('Harmony doctor  https://chat.example.com  (images 1.9.10, TLS internal CA)\n')
  })

  it('checks the certificate Caddy serves here, not a proxy\'s, and passes one that covers the name', () => {
    const { lines, calls } = run({ own: true, dns4, cert: cert('ok.pem', 90, '/O=Example CA/CN=chat.example.com', both) }, 'check_tls')
    expect(lines).toHaveLength(2)
    for (const [i, name] of both.entries()) expect(lines[i]).toMatch(new RegExp(`^OK\\|${name.replace(/\./g, '\\.')}\\|valid (89|90) more days \\(Example CA\\), a certificate of your own\\|$`))
    expect(calls).toEqual(['served_cert 127.0.0.1:443', 'served_cert 127.0.0.1:443'])
  })

  it('fails a name the certificate does not cover', () => {
    const { lines } = run({ own: true, dns4, cert: cert('one.pem', 90, '/O=Example CA/CN=chat.example.com', ['chat.example.com']) }, 'check_tls')
    expect(lines[1]).toMatch(/^FAIL\|db\.chat\.example\.com\|the certificate CADDY_TLS names does not cover it \(.*Example CA.*\)\|/)
    expect(lines[1].endsWith(`|${fix}, with db.chat.example.com among its names (a wildcard covers one level)`)).toBe(true)
  })

  it('warns before it expires and fails near the end, without renewal advice', () => {
    let { lines } = run({ own: true, dns4, cert: cert('soon.pem', 15, '/O=Example CA/CN=chat.example.com', both) }, 'check_tls')
    expect(lines[0]).toMatch(new RegExp(`^WARN\\|chat\\.example\\.com\\|expires in 1[45] days; Caddy does not renew a certificate of your own\\|${fix}$`))
    ;({ lines } = run({ own: true, dns4, cert: cert('end.pem', 5, '/O=Example CA/CN=chat.example.com', both) }, 'check_tls'))
    expect(lines[0]).toMatch(new RegExp(`^FAIL\\|chat\\.example\\.com\\|expires in [45] days \\(.*\\); Caddy does not renew a certificate of your own\\|${fix}$`))
    expect(lines.join('\n')).not.toMatch(/Let's Encrypt|renewal is failing|renews 30 days/)
  })

  it('fails Caddy\'s internal CA and no certificate in its own words', () => {
    let { lines } = run({ own: true, dns4, cert: cert('caddy.pem', 1, '/CN=Caddy Local Authority - ECC Intermediate', both) }, 'check_tls')
    expect(lines[0]).toBe("FAIL|chat.example.com|served by Caddy's internal CA, not the certificate CADDY_TLS names|harmony logs caddy")
    ;({ lines } = run({ own: true, dns4 }, 'check_tls'))
    expect(lines[0]).toBe('FAIL|chat.example.com|no certificate served|harmony logs caddy: Caddy loads the certificate and key CADDY_TLS names, paths inside the caddy container')
  })

  it('keeps Let\'s Encrypt\'s checks for an email', () => {
    const { lines, calls } = run({ internal: false, dns4, cert: cert('le.pem', 15, '/O=Let\'s Encrypt/CN=chat.example.com', both) }, 'check_tls')
    expect(lines[0]).toMatch(/^WARN\|chat\.example\.com\|expires in 1[45] days; Caddy renews 30 days ahead\|harmony logs caddy$/)
    expect(calls[0]).toBe('served_cert chat.example.com:443')
  })

  it('reads DNS without Let\'s Encrypt\'s rules: a proxy in front passes, an AAAA record needs no issuance', () => {
    const { lines } = run(
      { own: true, setup: 'public', dns4: { 'chat.example.com': CLOUDFLARE, 'db.chat.example.com': PUBLIC4 }, dns6: { 'db.chat.example.com': '2001:db8::9' } },
      'check_dns',
    )
    expect(lines).toEqual([
      `OK|chat.example.com|${CLOUDFLARE}, not this server (${PUBLIC4}): served through a proxy, which a certificate of your own allows|`,
      'WARN|db.chat.example.com|has AAAA 2001:db8::9 but this server has no public IPv6: clients that try IPv6 first do not reach it|remove the AAAA record of db.chat.example.com',
    ])
    expect(run({ own: true, setup: 'public' }, 'check_dns').lines[0]).toBe(`FAIL|chat.example.com|no DNS record|create: A chat.example.com -> ${PUBLIC4}`)
    expect(run({ own: true, setup: 'lan' }, 'check_dns').lines[0]).toMatch(/^WARN\|chat\.example\.com\|no DNS record\|/)
  })

  describe('from a CA this server does not trust', () => {
    const nodeinfo = `probe nodeinfo "/.well-known/nodeinfo" '"links"' "harmony logs federation-server"`
    const url = 'https://chat.example.com/.well-known/nodeinfo'
    const own: Env = { own: true, dns4, pubBody: '{"links":[]}', localBody: '{"links":[]}' }

    it('answers the checks through this server\'s own port (a Cloudflare Origin CA)', () => {
      const { lines } = run({ ...own, curl: { systemRc: 0, untrusted: true } }, `fetch local ${url} "$TMP/x"`)
      expect(lines).toEqual(['200'])
      // Let's Encrypt: verified as before.
      expect(run({ ...own, own: false, internal: false, curl: { systemRc: 0, untrusted: true, ca: false } }, `fetch local ${url} "$TMP/x"`).lines).toEqual(['000'])
      const edge = { 'db.chat.example.com': CLOUDFLARE }
      expect(run({ ...own, dns4: edge, localCode: '101', pubCode: '101', curl: { systemRc: 0, untrusted: true } }, 'check_realtime_socket').lines).toEqual([
        'OK|realtime|wss://db.chat.example.com/realtime/v1/websocket upgrades|',
      ])
    })

    it('passes a name that resolves to this network (a company CA on a LAN)', () => {
      const lan: Env = { ...own, setup: 'lan', dns4: { 'chat.example.com': '192.168.1.5', 'db.chat.example.com': '192.168.1.5' }, curl: { systemRc: 60, caIp: '192.168.1.5', untrusted: true } }
      const { lines, calls } = run(lan, nodeinfo)
      expect(lines).toEqual([`OK|nodeinfo|${url}|`])
      expect(calls).toEqual([`public ${url}`, `public with -k ${url}`])
      expect(run({ ...lan, localCode: '101', curl: { ...lan.curl!, caRc: 28, caCode: '101' } }, 'check_realtime_socket').lines).toEqual([
        'OK|realtime|wss://db.chat.example.com/realtime/v1/websocket upgrades|',
      ])
    })

    it('still fails at a public address, where visitors refuse it, and names the certificate', () => {
      const fail = (check: string, shown: string, host: string) =>
        `FAIL|${check}|${shown} answers at ${PUBLIC4}, a public address, with a certificate that visitors and other servers refuse: SSL certificate problem: unable to get local issuer certificate|` +
        `a certificate from a public CA in CADDY_TLS, or a proxy that accepts this one in front of ${host} (a Cloudflare Origin CA certificate: a Proxied record)`
      const direct: Env = { ...own, setup: 'public', curl: { systemRc: 60, caIp: PUBLIC4, untrusted: true } }
      expect(run(direct, nodeinfo).lines).toEqual([fail('nodeinfo', url, 'chat.example.com')])
      expect(run({ ...direct, localCode: '101', curl: { ...direct.curl!, caRc: 28, caCode: '101' } }, 'check_realtime_socket').lines).toEqual([
        fail('realtime', 'wss://db.chat.example.com/realtime/v1/websocket', 'db.chat.example.com'),
      ])
      expect(run({ ...direct, setup: 'lan' }, nodeinfo).lines).toEqual([`OK|nodeinfo|${url}|`])
    })

    it('keeps DNS, the firewall or NAT as the fix when nothing answers', () => {
      const { lines } = run({ ...own, curl: { systemRc: 7, untrusted: true } }, nodeinfo)
      expect(lines).toEqual([`FAIL|nodeinfo|answers on this server but not at ${url} from here|DNS of chat.example.com, the firewall (80/443) or NAT`])
    })
  })

  it('reads Cloudflare\'s answers for a certificate of its own', () => {
    const url = 'https://chat.example.com/.well-known/nodeinfo'
    expect(explain({ own: true }, '526', `HTTP/2 526\\r\\n${CF}`, url)).toBe(
      'Cloudflare refuses the certificate Caddy serves (HTTP 526)|the certificate CADDY_TLS names has expired, does not cover chat.example.com, or comes from a CA Cloudflare does not trust: ' +
        'replace it (a public CA, or a Cloudflare Origin CA certificate), or Cloudflare, SSL/TLS: encryption mode Full',
    )
    expect(explain({ own: true }, '308', `HTTP/2 308\\r\\nlocation: ${url}\\r\\n${CF}`, url)).toMatch(
      /encryption mode Full \(strict\), or Full for a certificate whose CA Cloudflare does not trust, not Flexible$/,
    )
  })
})
