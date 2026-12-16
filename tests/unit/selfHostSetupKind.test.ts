/**
 * The setup kind of a self-hosted instance: how people reach it. `harmony install` asks it right
 * after the domain (public: its own IP and Let's Encrypt; tunnel: a Cloudflare Tunnel; lan: this
 * network only), stores it as SETUP in self-host/.env, and reads DNS as that kind expects. Case of
 * 2026-12-13: a 1.9.9 install behind a Cloudflare Tunnel, routed to http://localhost:80 (a
 * redirect loop), with db.har.<zone> as its API name, two levels below the zone and outside
 * Cloudflare's free certificate. The functions run against stand-in DNS, docker and answers.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SELF_HOST = resolve(__dirname, '../../self-host')
const LIB = join(SELF_HOST, 'lib.sh')
const source = (file: string) => readFileSync(join(SELF_HOST, file), 'utf8')
const fnIn = (text: string, file: string) => (name: string) => {
  const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(text)?.[0]
  if (!body) throw new Error(`${file} has no ${name}()`)
  return body
}
const installFn = fnIn(source('install.sh'), 'install.sh')

const PUBLIC4 = '203.0.113.9'
const CLOUDFLARE = '104.16.0.1'
/** cloudflare/cloudflared's entrypoint, cloudflared --no-autoupdate, run with a tunnel token */
const CONNECTOR = 'cloudflare/cloudflared:2026.11.1 cloudflared --no-autoupdate tunnel run --token eyJhIjoiMSJ9'
/** Pi-hole's DNS-over-HTTPS upstream: cloudflared, no tunnel */
const DOH = '/doh bridge|crazymax/cloudflared:2025.11.1 cloudflared proxy-dns --address 0.0.0.0 --port 5053 --upstream https://1.1.1.1/dns-query'
const ADD_HOST = (name: string) =>
  'give it the extra host host.docker.internal:host-gateway: in docker compose, extra_hosts: ["host.docker.internal:host-gateway"] on its service, then docker compose up -d; ' +
  'started by docker run, start a second connector of the same tunnel with --add-host=host.docker.internal:host-gateway ' +
  `(a token tunnel: cloudflare/cloudflared tunnel run --token <tunnel token>; a credentials-file tunnel: the image, arguments and mounts of ${name}, docker inspect ${name} shows them), ` +
  `and once Cloudflare Zero Trust lists it, docker rm -f ${name}`

type Stage = {
  /** name -> IPv4 */
  dns4?: Record<string, string>
  /** name -> IPv6 */
  dns6?: Record<string, string>
  /** Cloudflare zone of every name below it */
  zone?: string
  /** names that are Cloudflare Tunnel records set to DNS only */
  tunnelDnsOnly?: string[]
  /** names Cloudflare proxies without an edge certificate */
  edgeMissing?: string[]
  /** network mode of a running cloudflared tunnel connector container, then its extra hosts; none without */
  cloudflared?: string
  /** other running containers, listed before the connector as cloudflared_container's docker
   * inspect prints them: /NAME NETWORK [EXTRA HOST...]|IMAGE PATH ARGS */
  containers?: string[]
  /** a cloudflared tunnel connector runs on the host as a process */
  cloudflaredProcess?: boolean
  /** self-host/.env */
  env?: string
  /** answers typed at the prompts, one per line; none: not interactive */
  answers?: string[]
  vars?: Record<string, string>
}

/** lib.sh with stand-ins for DNS, DoH, docker and the prompts; then BODY. */
const run = (s: Stage, body: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'harmony-setup-'))
  const table = (m: Record<string, string> = {}) => Object.entries(m).map(([k, v]) => `${k} ${v}`).join('\n')
  writeFileSync(join(dir, 'dns4'), `${table(s.dns4)}\n`)
  writeFileSync(join(dir, 'dns6'), `${table(s.dns6)}\n`)
  writeFileSync(join(dir, '.env'), s.env ?? '')
  const containers = [...(s.containers ?? []), ...(s.cloudflared ? [`/tunnel ${s.cloudflared}|${CONNECTOR}`] : [])]
  writeFileSync(join(dir, 'containers'), containers.map((c) => `${c}\n`).join(''))
  if (s.answers) writeFileSync(join(dir, 'answers'), s.answers.map((a) => `${a}\n`).join(''))
  const r = spawnSync('bash', ['-c', `set -euo pipefail
source "${LIB}"
ENV_FILE="$T_DIR/.env"
${installFn('ask_setup')}${installFn('flat_name')}${installFn('propose_flat_names')}${installFn('tunnel_routes')}${installFn('check_dns')}${installFn('setup_shown')}${installFn('final_summary')}
resolve4() { awk -v n="$1" '$1 == n {print $2}' "$T_DIR/dns4"; }
resolve6() { awk -v n="$1" '$1 == n {print $2}' "$T_DIR/dns6"; }
tunnel_dns_only() { [[ " $T_TUNNEL_DNS_ONLY " == *" $1 "* ]]; }
cloudflare_zone() { [[ -n "$T_ZONE" && ( "$1" == *".$T_ZONE" || "$1" == "$T_ZONE" ) ]] && printf '%s' "$T_ZONE"; return 0; }
edge_cert_missing() {
	edge_flat "$1" || return 1
	[[ " $T_EDGE_MISSING " == *" $1 "* ]] || { EDGE_ZONE=""; EDGE_FLAT=""; return 1; }
}
public_ip4() { echo public_ip4 >> "$T_DIR/calls"; printf '%s' "$T_PUBLIC4"; }
docker() {
	case "$1" in
		ps) [[ ! -s "$T_DIR/containers" ]] || printf 'c1\\nc2\\n' ;;
		inspect) cat "$T_DIR/containers" ;;
	esac
}
cloudflared_process() { [[ -n "$T_CLOUDFLARED_PROCESS" ]]; }
sleep() { :; }
interactive() { [[ -f "$T_DIR/answers" ]]; }
[[ ! -f "$T_DIR/answers" ]] || exec 9<"$T_DIR/answers"
ask() {
	local __typed=""
	if interactive; then IFS= read -r __typed <&9 || __typed=""; fi
	printf -v "$1" '%s' "\${__typed:-\${3:-}}"
}
${body}`], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HARMONY_SETUP: '',
      HARMONY_TLS: '',
      HARMONY_DB_DOMAIN: '',
      HARMONY_LIVEKIT_DOMAIN: '',
      HARMONY_NONINTERACTIVE: '',
      T_DIR: dir,
      T_TUNNEL_DNS_ONLY: (s.tunnelDnsOnly ?? []).join(' '),
      T_EDGE_MISSING: (s.edgeMissing ?? []).join(' '),
      T_ZONE: s.zone ?? '',
      T_PUBLIC4: PUBLIC4,
      T_CLOUDFLARED_PROCESS: s.cloudflaredProcess ? '1' : '',
      ...s.vars,
    },
  })
  let calls = ''
  try {
    calls = readFileSync(join(dir, 'calls'), 'utf8')
  } catch {}
  rmSync(dir, { recursive: true, force: true })
  return { ...r, calls }
}

describe('lib.sh Cloudflare edge ranges', () => {
  it('match the Caddyfile\'s trusted proxies', () => {
    const caddy = /trusted_proxies static private_ranges \{\$CADDY_TRUSTED_PROXIES:\} (.+)/.exec(source('Caddyfile'))?.[1].trim().split(/\s+/)
    const lib = source('lib.sh')
    const ranges = ['V4', 'V6'].flatMap((v) => new RegExp(`^CLOUDFLARE_${v}="([^"]+)"`, 'm').exec(lib)?.[1].split(' ') ?? [])
    expect(ranges.length).toBeGreaterThan(20)
    expect(ranges).toEqual(caddy)
  })

  it('place an address in or out of them', () => {
    const r = run({}, `for a in 104.16.0.1 104.23.255.255 172.67.140.5 162.159.1.1 131.0.75.1 104.27.255.254 104.28.0.1 1.1.1.1 ${PUBLIC4} 192.168.1.5 08.8.8.8 2606:4700:3030::6815:1 2a06:98c7::1 2a06:98c8::1 2400:cb00::1 fe80::1 ::1 nonsense; do
	if is_cloudflare_addr "$a"; then echo "$a cf"; else echo "$a -"; fi
done`)
    expect(r.stderr).toBe('')
    expect(r.stdout.trim().split('\n')).toEqual([
      '104.16.0.1 cf', '104.23.255.255 cf', '172.67.140.5 cf', '162.159.1.1 cf', '131.0.75.1 cf', '104.27.255.254 cf', '104.28.0.1 -',
      '1.1.1.1 -', `${PUBLIC4} -`, '192.168.1.5 -', '08.8.8.8 -',
      '2606:4700:3030::6815:1 cf', '2a06:98c7::1 cf', '2a06:98c8::1 -', '2400:cb00::1 cf', 'fe80::1 -', '::1 -', 'nonsense -',
    ])
  })
})

describe('env_get', () => {
  // Each shape as `docker compose config` (Compose 5.6.1) resolves it.
  const shapes: [string, string][] = [
    ['CADDY_TLS=internal # behind the tunnel\n', 'internal'],
    ['CADDY_TLS=internal \n', 'internal'],
    ['CADDY_TLS=internal\r\n', 'internal'],
    ['CADDY_TLS=internal\t\r\n', 'internal'],
    ['CADDY_TLS= internal\n', 'internal'],
    ['CADDY_TLS="internal"\r\n', 'internal'],
    ["CADDY_TLS='internal'  # c\n", 'internal'],
    ['CADDY_TLS="internal # x"\n', 'internal # x'],
    ["CADDY_TLS='a # b ' # c\n", 'a # b '],
    ['CADDY_TLS=internal\t# c\n', 'internal\t# c'],
    ['CADDY_TLS=admin@example.com#x\n', 'admin@example.com#x'],
    ['CADDY_TLS=/certs/fullchain.pem /certs/privkey.pem  # own\n', '/certs/fullchain.pem /certs/privkey.pem'],
    ['CADDY_TLS=\n', ''],
    ['CADDY_TLS=""\n', ''],
    ['OTHER=1\n', ''],
    ['CADDY_TLS=one\nCADDY_TLS=two\n', 'two'],
    ['CADDY_TLS=one\nCADDY_TLS=two # c\n', 'two'],
    ['CADDY_TLS=one\nCADDY_TLS=\n', ''],
    ['CADDY_TLS=one\n#CADDY_TLS=two\n', 'one'],
    ['CADDY_TLS=one\nCADDY_TLS="two"\r\nCADDY_TLS_X=three\n', 'two'],
    ['CADDY_TLS=one\nCADDY_TLS=two\nCADDY_TLS=three\n', 'three'],
  ]
  const read = (file: string, text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'harmony-envget-'))
    writeFileSync(join(dir, 'e'), text)
    const fn = fnIn(source(file), file)(file === 'bootstrap.sh' ? 'val' : 'env_get')
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fn}${file === 'bootstrap.sh' ? 'val' : 'env_get'} "$1" CADDY_TLS`, 'x', join(dir, 'e')], { encoding: 'utf8' })
    rmSync(dir, { recursive: true, force: true })
    expect(r.stderr).toBe('')
    return r.stdout.replace(/\n$/, '')
  }

  it('reads a value as Docker Compose does: comment, trailing blanks and CR dropped, quotes kept whole', () => {
    for (const [line, value] of shapes) expect(read('lib.sh', `DOMAIN=chat.example.com\n${line}SETUP=tunnel\n`), JSON.stringify(line)).toBe(value)
  })

  it('writes the last KEY= line, the one Compose reads, and leaves earlier ones', () => {
    for (const file of ['lib.sh', 'configure.sh']) {
      const dir = mkdtempSync(join(tmpdir(), 'harmony-envset-'))
      const env = join(dir, 'e')
      const fns = ['env_get', 'env_set', ...(file === 'configure.sh' ? ['env_has', 'env_touch'] : [])]
        .map((n) => (n === 'env_has' || n === 'env_touch' ? new RegExp(`^${n}\\(\\) .*\\n`, 'm').exec(source(file))?.[0] ?? '' : fnIn(source(file), file)(n)))
        .join('')
      const set = (value: string) =>
        spawnSync('bash', ['-c', `set -euo pipefail\n${fns}env_set "$1" CADDY_TLS "$2"; env_get "$1" CADDY_TLS`, 'x', env, value], { encoding: 'utf8' })
      writeFileSync(env, 'A=1\nCADDY_TLS=one # first\nB=2\nCADDY_TLS=two\r\nC=3\n')
      let r = set('internal')
      expect(r.stderr, file).toBe('')
      expect(r.stdout).toBe('internal\n')
      expect(readFileSync(env, 'utf8'), file).toBe('A=1\nCADDY_TLS=one # first\nB=2\nCADDY_TLS=internal\nC=3\n')
      set('internal')
      expect(readFileSync(env, 'utf8'), file).toBe('A=1\nCADDY_TLS=one # first\nB=2\nCADDY_TLS=internal\nC=3\n')
      writeFileSync(env, 'CADDY_TLS=internal\nCADDY_TLS=two # appended\n')
      expect(set('internal').stdout).toBe('internal\n')
      expect(readFileSync(env, 'utf8'), file).toBe('CADDY_TLS=internal\nCADDY_TLS=internal\n')
      writeFileSync(env, 'A=1')
      set('internal')
      expect(readFileSync(env, 'utf8'), file).toBe('A=1\nCADDY_TLS=internal\n')
      rmSync(dir, { recursive: true, force: true })
    }
    const program = (file: string) => /awk '\n\t+BEGIN \{ k = ENVIRON[\s\S]*?' "\$file" "\$file"/.exec(fnIn(source(file), file)('env_set'))?.[0]
    expect(program('lib.sh')).toBeTruthy()
    expect(program('configure.sh')).toBe(program('lib.sh'))
  })

  it('is one program in lib.sh, configure.sh and bootstrap.sh', () => {
    const program = (file: string, name: string) => /awk -v k="\$2" '[\s\S]*?' "\$1"/.exec(fnIn(source(file), file)(name))?.[0]
    expect(program('lib.sh', 'env_get')).toBeTruthy()
    expect(program('configure.sh', 'env_get')).toBe(program('lib.sh', 'env_get'))
    expect(program('bootstrap.sh', 'val')).toBe(program('lib.sh', 'env_get'))
    for (const [line, value] of shapes.slice(0, 4)) expect(read('bootstrap.sh', line), JSON.stringify(line)).toBe(value)
  })
})

describe('lib.sh setup kind', () => {
  const kind = (s: Stage, call: string) => {
    const r = run(s, call)
    expect(r.stderr).toBe('')
    return r.stdout.trim()
  }

  it('reads a menu number or a kind\'s name', () => {
    expect(kind({}, 'for a in 1 2 3 public " Tunnel " LAN 4 "" vps; do printf "%s," "$(setup_kind "$a")"; done')).toBe('public,tunnel,lan,public,tunnel,lan,,,,')
  })

  it('infers a tunnel from a tunnel record, or a connector on this host, a LAN from private addresses only', () => {
    const infer = (s: Stage) => kind(s, 'setup_infer chat.example.com doh')
    expect(infer({ tunnelDnsOnly: ['chat.example.com'], dns6: { 'chat.example.com': 'fd10:aec2:5dae::' } })).toBe('tunnel')
    expect(infer({ dns4: { 'chat.example.com': CLOUDFLARE }, cloudflared: 'bridge' })).toBe('tunnel')
    expect(infer({ dns6: { 'chat.example.com': '2606:4700::6810:1' }, cloudflaredProcess: true })).toBe('tunnel')
    expect(infer({ cloudflared: 'host' })).toBe('tunnel')
    expect(infer({ dns4: { 'chat.example.com': '192.168.1.5' } })).toBe('lan')
    expect(infer({ dns4: { 'chat.example.com': '192.168.1.5' }, cloudflaredProcess: true })).toBe('lan')
    expect(infer({ dns4: { 'chat.example.com': '100.101.102.103' } })).toBe('lan')
    expect(infer({ dns4: { 'chat.example.com': PUBLIC4 } })).toBe('public')
    expect(infer({ dns4: { 'chat.example.com': PUBLIC4 }, cloudflaredProcess: true })).toBe('public')
    expect(infer({})).toBe('public')
  })

  it('reads Cloudflare\'s addresses without a connector here as a proxied record, not a tunnel', () => {
    const infer = (s: Stage) => kind(s, 'setup_infer chat.example.com doh')
    expect(infer({ dns4: { 'chat.example.com': CLOUDFLARE } })).toBe('public')
    expect(infer({ dns6: { 'chat.example.com': '2606:4700::6810:1' } })).toBe('public')
  })

  it('reads an install configured before SETUP existed from CADDY_TLS, an internal CA from DNS and this host', () => {
    const installed = (env: string, s: Stage = {}) => kind({ ...s, env }, 'setup_installed chat.example.com doh')
    expect(installed('SETUP=lan\nCADDY_TLS=internal\n', { dns4: { 'chat.example.com': CLOUDFLARE } })).toBe('lan')
    expect(installed('CADDY_TLS=admin@example.com\n', { dns4: { 'chat.example.com': CLOUDFLARE } })).toBe('public')
    expect(installed('CADDY_TLS=internal\n', { dns4: { 'chat.example.com': CLOUDFLARE }, cloudflared: 'bridge' })).toBe('tunnel')
    expect(installed('CADDY_TLS=internal\n', { dns4: { 'chat.example.com': CLOUDFLARE } })).toBe('lan')
    expect(installed('CADDY_TLS=internal\n', { dns4: { 'chat.example.com': PUBLIC4 } })).toBe('lan')
    expect(installed('CADDY_TLS=internal\n')).toBe('lan')
    expect(installed('SETUP=vps\n')).toBe('')
    expect(installed('')).toBe('')
  })

  it('reads SETUP=public beside a CADDY_TLS=internal edited by hand as that internal CA', () => {
    const installed = (env: string, s: Stage = {}) => kind({ ...s, env }, 'setup_installed chat.example.com doh')
    expect(installed('SETUP=public\nCADDY_TLS=internal\n')).toBe('lan')
    expect(installed('SETUP=public\nCADDY_TLS=internal\n', { dns4: { 'chat.example.com': CLOUDFLARE }, cloudflaredProcess: true })).toBe('tunnel')
    expect(installed('SETUP=public\nCADDY_TLS=admin@example.com\n')).toBe('public')
  })

  it('reads CADDY_TLS as Docker Compose does: a comment, a trailing blank or CR keeps internal', () => {
    const installed = (env: string, s: Stage = {}) => kind({ ...s, env }, 'setup_installed chat.example.com doh')
    for (const tls of ['internal # behind the tunnel', 'internal ', 'internal\r', '"internal" # quoted']) {
      expect(installed(`DOMAIN=chat.example.com\nSETUP=tunnel\nCADDY_TLS=${tls}\n`), tls).toBe('tunnel')
      expect(installed(`DOMAIN=chat.example.com\nSETUP=public\nCADDY_TLS=${tls}\n`), tls).toBe('lan')
    }
  })

  it('reads an absent CADDY_TLS as internal, Compose\'s default, and a certificate and key pair as no contradiction', () => {
    const installed = (env: string, s: Stage = {}) => kind({ ...s, env }, 'setup_installed chat.example.com doh')
    expect(installed('DOMAIN=chat.example.com\n')).toBe('lan')
    expect(installed('DOMAIN=chat.example.com\nCADDY_TLS=\n', { dns4: { 'chat.example.com': CLOUDFLARE }, cloudflared: 'bridge' })).toBe('tunnel')
    expect(installed('DOMAIN=chat.example.com\nSETUP=public\n')).toBe('lan')
    expect(installed('DOMAIN=chat.example.com\nSETUP=tunnel\n')).toBe('tunnel')
    const pair = 'CADDY_TLS=/certs/fullchain.pem /certs/privkey.pem\n'
    expect(installed(`DOMAIN=chat.example.com\n${pair}`)).toBe('public')
    expect(installed(`DOMAIN=chat.example.com\nSETUP=lan\n${pair}`)).toBe('lan')
    expect(installed(`DOMAIN=chat.example.com\nSETUP=tunnel\n${pair}`)).toBe('tunnel')
  })

  it('reads SETUP=tunnel or lan beside Let\'s Encrypt edited by hand as public', () => {
    const installed = (env: string, s: Stage = {}) => kind({ ...s, env }, 'setup_installed chat.example.com doh')
    expect(installed('SETUP=tunnel\nCADDY_TLS=admin@example.com\n', { cloudflared: 'bridge' })).toBe('public')
    expect(installed('SETUP=lan\nCADDY_TLS="admin@example.com"\n')).toBe('public')
    expect(installed('SETUP=tunnel\nCADDY_TLS=internal\n')).toBe('tunnel')
    expect(installed('SETUP=lan\n')).toBe('lan')
  })

  describe('setup_offer', () => {
    const offer = (s: Stage) => kind(s, 'setup_offer chat.example.com doh; printf %s "$SETUP_OFFER"')
    const cf = { 'chat.example.com': CLOUDFLARE }

    it('takes HARMONY_SETUP over everything', () => {
      expect(offer({ dns4: cf, env: 'SETUP=public\n', vars: { HARMONY_SETUP: 'lan', HARMONY_TLS: 'acme' } })).toBe('lan')
    })

    it('reads HARMONY_TLS: acme as public, internal as the stored tunnel or LAN, else as DNS and this host show', () => {
      expect(offer({ dns4: cf, env: 'SETUP=tunnel\n', vars: { HARMONY_TLS: 'acme' } })).toBe('public')
      expect(offer({ env: 'SETUP=tunnel\n', vars: { HARMONY_TLS: 'internal' } })).toBe('tunnel')
      expect(offer({ dns4: cf, env: 'SETUP=lan\n', vars: { HARMONY_TLS: 'internal' } })).toBe('lan')
      expect(offer({ dns4: cf, cloudflared: 'bridge', env: 'SETUP=public\n', vars: { HARMONY_TLS: 'internal' } })).toBe('tunnel')
      expect(offer({ dns4: cf, env: 'SETUP=public\n', vars: { HARMONY_TLS: 'internal' } })).toBe('lan')
      expect(offer({ dns4: { 'chat.example.com': PUBLIC4 }, vars: { HARMONY_TLS: 'internal' } })).toBe('lan')
    })

    it('offers the stored answer on a re-run, else what DNS and this host suggest', () => {
      expect(offer({ dns4: cf, env: 'SETUP=public\nCADDY_TLS=admin@example.com\n' })).toBe('public')
      expect(offer({ dns4: cf, env: 'CADDY_TLS=admin@example.com\n' })).toBe('public')
      expect(offer({ dns4: cf, cloudflared: 'bridge' })).toBe('tunnel')
      expect(offer({ dns4: { 'chat.example.com': '10.0.0.4' } })).toBe('lan')
      expect(offer({})).toBe('public')
    })

    it('offers public for a Cloudflare-proxied A record without a connector here', () => {
      expect(offer({ dns4: cf })).toBe('public')
    })

    it('keeps a CADDY_TLS=internal edited by hand beside SETUP=public', () => {
      expect(offer({ dns4: { 'chat.example.com': PUBLIC4 }, env: 'SETUP=public\nCADDY_TLS=internal\n' })).toBe('lan')
      expect(offer({ dns4: cf, cloudflared: 'bridge', env: 'SETUP=public\nCADDY_TLS=internal\n' })).toBe('tunnel')
    })

    it('keeps Let\'s Encrypt edited by hand beside SETUP=tunnel', () => {
      expect(offer({ dns4: cf, cloudflared: 'bridge', env: 'SETUP=tunnel\nCADDY_TLS=admin@example.com\n' })).toBe('public')
      expect(offer({ env: 'SETUP=tunnel\nCADDY_TLS=admin@example.com\n', vars: { HARMONY_TLS: 'internal' } })).toBe('tunnel')
    })

    it('refuses an unknown answer', () => {
      let r = run({ vars: { HARMONY_SETUP: 'vps' } }, 'setup_offer chat.example.com doh')
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('HARMONY_SETUP is public, tunnel or lan')
      r = run({ vars: { HARMONY_TLS: 'letsencrypt' } }, 'setup_offer chat.example.com doh')
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('HARMONY_TLS is acme or internal')
    })
  })

  it('names the host cloudflared reaches Caddy by', () => {
    expect(kind({}, 'cloudflared_host')).toBe('localhost')
    expect(kind({ cloudflared: 'host' }, 'cloudflared_host')).toBe('localhost')
    expect(kind({ cloudflared: 'bridge' }, 'cloudflared_host')).toBe('host.docker.internal')
    expect(kind({ cloudflared: 'bridge host.docker.internal:host-gateway' }, 'cloudflared_host')).toBe('host.docker.internal')
  })

  it('names a cloudflared container on its own network without a host.docker.internal extra host', () => {
    const unresolved = (s: Stage) => kind(s, 'cloudflared_unresolved || printf "status %s" "$?"')
    expect(unresolved({ cloudflared: 'bridge' })).toBe('tunnel')
    expect(unresolved({ cloudflared: 'harmony_default example.org:10.0.0.1' })).toBe('tunnel')
    expect(unresolved({ cloudflared: 'bridge host.docker.internal:host-gateway' })).toBe('status 1')
    expect(unresolved({ cloudflared: 'bridge example.org:10.0.0.1 host.docker.internal:172.17.0.1' })).toBe('status 1')
    expect(unresolved({ cloudflared: 'host' })).toBe('status 1')
    expect(unresolved({})).toBe('status 1')
  })

  describe('a tunnel connector', () => {
    const cf = { 'chat.example.com': CLOUDFLARE }
    const infer = (s: Stage) => kind(s, 'setup_infer chat.example.com doh')
    const unresolved = (s: Stage) => kind(s, 'cloudflared_unresolved || printf "status %s" "$?"')

    it('is cloudflared run with its tunnel command, a token or a credentials file', () => {
      for (const c of [
        '/cf bridge|cloudflare/cloudflared:2026.11.1 cloudflared --no-autoupdate tunnel --config /etc/cloudflared/config.yml run',
        '/harmony-cloudflared-1 harmony_default|cloudflare/cloudflared:latest cloudflared --no-autoupdate tunnel run',
        '/argo bridge|registry.example.org/argo:1 /usr/local/bin/cloudflared tunnel run home',
        '/cfsh bridge|alpine:3.20 sh -c cloudflared tunnel run',
      ]) {
        expect(infer({ dns4: cf, containers: [c] }), c).toBe('tunnel')
        expect(unresolved({ containers: [c] }), c).toBe(c.slice(1, c.indexOf(' ')))
      }
    })

    it('is not a DNS-over-HTTPS proxy, cloudflared access, or another tunnel', () => {
      const others = [
        DOH,
        '/acc bridge|cloudflare/cloudflared:2026.11.1 cloudflared --no-autoupdate access tcp --hostname tunnel.example.com --url localhost:2222',
        '/ssh bridge|example.org/ssh-tunnel:1 ssh -N -R 443:localhost:443 tunnel@example.net',
      ]
      expect(infer({ dns4: cf, containers: others })).toBe('public')
      expect(infer({ containers: others })).toBe('public')
      expect(kind({ containers: others }, 'cloudflared_host')).toBe('localhost')
      expect(unresolved({ containers: others })).toBe('status 1')
    })

    it('is found among other cloudflared containers', () => {
      expect(unresolved({ containers: [DOH], cloudflared: 'bridge' })).toBe('tunnel')
      expect(unresolved({ containers: [DOH], cloudflared: 'bridge host.docker.internal:host-gateway' })).toBe('status 1')
      expect(kind({ containers: [DOH], cloudflared: 'host' }, 'cloudflared_host')).toBe('localhost')
    })

    it('runs as a process with the tunnel command (/proc/PID/comm and cmdline)', () => {
      const root = mkdtempSync(join(tmpdir(), 'harmony-proc-'))
      const proc = (pid: number, comm: string, argv: string[]) => {
        mkdirSync(join(root, String(pid)))
        writeFileSync(join(root, String(pid), 'comm'), `${comm}\n`)
        writeFileSync(join(root, String(pid), 'cmdline'), argv.map((a) => `${a}\0`).join(''))
      }
      const runs = () =>
        spawnSync('bash', ['-c', `set -euo pipefail; source "${LIB}"; if cloudflared_process "$1"; then echo yes; else echo no; fi`, 'x', root], { encoding: 'utf8' })
      try {
        proc(1, 'systemd', ['/sbin/init', 'splash'])
        proc(812, 'cloudflared', ['/usr/local/bin/cloudflared', 'proxy-dns', '--port', '5053', '--upstream', 'https://1.1.1.1/dns-query'])
        proc(900, 'bash', ['bash', '-c', 'cloudflared tunnel run'])
        let r = runs()
        expect(r.stderr).toBe('')
        expect(r.stdout).toBe('no\n')
        proc(1204, 'cloudflared', ['/usr/bin/cloudflared', '--no-autoupdate', '--config', '/etc/cloudflared/config.yml', 'tunnel', 'run'])
        r = runs()
        expect(r.stdout).toBe('yes\n')
        rmSync(join(root, '1204'), { recursive: true })
        proc(1300, 'cloudflared', ['/usr/bin/cloudflared', '--no-autoupdate', 'tunnel', 'run', '--token', 'eyJhIjoiMSJ9'])
        expect(runs().stdout).toBe('yes\n')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('alone makes a scripted install before DNS exists a tunnel install', () => {
      const ask = (s: Stage) => run(s, `${names}\nask_setup\nprintf '%s %s\\n' "$SETUP" "$TLS"`).stdout.trim()
      expect(ask({ containers: [DOH], vars: vars() })).toBe('public acme')
      expect(ask({ dns4: cf, containers: [DOH], vars: vars() })).toBe('public acme')
      expect(ask({ containers: [DOH], cloudflared: 'bridge', vars: vars() })).toBe('tunnel internal')
    })
  })
})

const vars = (domain = 'chat.example.com', extra: Record<string, string> = {}) => ({
  T_DOMAIN: domain,
  ...extra,
})
const names = `DOMAIN="$T_DOMAIN"; DB_DOMAIN="\${T_DB:-db.$T_DOMAIN}"; LIVEKIT_DOMAIN="\${T_LK:-live.$T_DOMAIN}"
VOICE="\${T_VOICE:-n}"; HTTPS_PORT="\${T_HTTPS_PORT:-443}"; SETUP="\${T_SETUP:-}"; TLS=""`

describe('install.sh setup question', () => {
  const ask = (s: Stage) => run(s, `${names}
ask_setup
printf '%s %s\\n' "$SETUP" "$TLS"`)

  it('comes right after the domain', () => {
    const install = source('install.sh')
    const domain = install.indexOf('ask DOMAIN "Domain for your instance')
    expect(install.indexOf('\task_setup\n')).toBeGreaterThan(domain)
    expect(install.indexOf('\task_setup\n')).toBeLessThan(install.indexOf('DB_DOMAIN="${HARMONY_DB_DOMAIN:-}"'))
  })

  it('offers what DNS and this host suggest and sets the TLS mode from the answer', () => {
    const r = ask({ dns4: { 'chat.example.com': CLOUDFLARE }, cloudflared: 'bridge', answers: [''], vars: vars() })
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain(
      'How will people reach this server?\n' +
        "   1) Its own public IP: a VPS, or ports 80/443 forwarded at home (Let's Encrypt)\n" +
        "   2) A Cloudflare Tunnel, no open ports (Caddy's own certificates)\n" +
        "   3) This network only (LAN; devices trust Caddy's certificate)\n",
    )
    expect(r.stdout.trim().split('\n').pop()).toBe('tunnel internal')
  })

  it('offers 1 for a Cloudflare-proxied A record without a connector here, as the scripted default', () => {
    const r = ask({ dns4: { 'chat.example.com': CLOUDFLARE }, answers: [''], vars: vars() })
    expect(r.stdout).toContain('How will people reach this server?')
    expect(r.stdout.trim().split('\n').pop()).toBe('public acme')
    expect(ask({ dns4: { 'chat.example.com': CLOUDFLARE }, vars: vars() }).stdout.trim()).toBe('public acme')
  })

  it('takes a typed answer, asking again after a wrong one', () => {
    const r = ask({ dns4: { 'chat.example.com': CLOUDFLARE }, answers: ['5', '1'], vars: vars() })
    expect(r.stderr).toContain('1, 2 or 3')
    expect(r.stdout.trim().split('\n').pop()).toBe('public acme')
  })

  it('answers from the environment without a terminal', () => {
    expect(ask({ vars: vars('chat.example.com', { HARMONY_SETUP: 'lan' }) }).stdout.trim()).toBe('lan internal')
    expect(ask({ dns4: { 'chat.example.com': CLOUDFLARE }, cloudflaredProcess: true, vars: vars('chat.example.com', { HARMONY_TLS: 'internal' }) }).stdout.trim()).toBe('tunnel internal')
    expect(ask({ dns4: { 'chat.example.com': CLOUDFLARE }, vars: vars('chat.example.com', { HARMONY_TLS: 'internal' }) }).stdout.trim()).toBe('lan internal')
    expect(ask({ dns4: { 'chat.example.com': PUBLIC4 }, vars: vars('chat.example.com', { HARMONY_TLS: 'internal' }) }).stdout.trim()).toBe('lan internal')
    expect(ask({ env: 'SETUP=tunnel\nCADDY_TLS=internal\n', vars: vars() }).stdout.trim()).toBe('tunnel internal')
    expect(ask({ vars: vars() }).stdout.trim()).toBe('public acme')
  })
})

describe('install.sh flat names behind a tunnel', () => {
  const propose = (s: Stage) => run(s, `${names}
propose_flat_names
printf '%s %s\\n' "$DB_DOMAIN" "$LIVEKIT_DOMAIN"`)
  const last = (out: string) => out.trim().split('\n').pop()

  it('proposes names one level below the zone before any record exists', () => {
    const r = propose({ zone: 'example.com', vars: vars('har.example.com') })
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain("Cloudflare's free certificate covers example.com and *.example.com, one level deep")
    expect(r.stdout).toContain('   API      db-har.example.com, not db.har.example.com\n')
    expect(r.stdout).toContain('   Voice    live-har.example.com, not live.har.example.com\n')
    expect(last(r.stdout)).toBe('db-har.example.com live-har.example.com')
  })

  it('keeps the names when the answer is no', () => {
    expect(last(propose({ zone: 'example.com', answers: ['n'], vars: vars('har.example.com') }).stdout)).toBe('db.har.example.com live.har.example.com')
  })

  it('keeps a name given by HARMONY_DB_DOMAIN', () => {
    const r = propose({ zone: 'example.com', vars: vars('har.example.com', { HARMONY_DB_DOMAIN: 'db.har.example.com', T_DB: 'db.har.example.com' }) })
    expect(last(r.stdout)).toBe('db.har.example.com live-har.example.com')
    expect(r.stdout).not.toContain('API ')
  })

  it('keeps a deeper name that has a certificate, and renames one Cloudflare serves without', () => {
    const dns4 = { 'db.har.example.com': CLOUDFLARE, 'live.har.example.com': CLOUDFLARE }
    expect(last(propose({ zone: 'example.com', dns4, vars: vars('har.example.com') }).stdout)).toBe('db.har.example.com live.har.example.com')
    expect(last(propose({ zone: 'example.com', dns4, edgeMissing: ['db.har.example.com'], vars: vars('har.example.com') }).stdout)).toBe('db-har.example.com live.har.example.com')
  })

  it('renames a tunnel record set to DNS only', () => {
    const r = propose({ zone: 'example.com', tunnelDnsOnly: ['db.har.example.com'], dns6: { 'db.har.example.com': 'fd10:aec2:5dae::' }, vars: vars('har.example.com') })
    expect(last(r.stdout)).toBe('db-har.example.com live-har.example.com')
  })

  it('proposes nothing for an app on the zone itself, or outside Cloudflare', () => {
    expect(propose({ zone: 'example.com', vars: vars('example.com') }).stdout.trim()).toBe('db.example.com live.example.com')
    expect(propose({ vars: vars('har.example.com') }).stdout.trim()).toBe('db.har.example.com live.har.example.com')
  })
})

describe('install.sh DNS step', () => {
  const check = (s: Stage) => run(s, `${names}
check_dns
printf '=> %s %s %s %s\\n' "$SETUP" "$TLS" "$DB_DOMAIN" "$LIVEKIT_DOMAIN"`)
  const route = (name: string, host = 'localhost', port = '443') => `      ${name.padEnd(32)} https://${host}:${port}, Origin Server Name ${name}, No TLS Verify on\n`
  const app = 'har.example.com'

  describe('tunnel', () => {
    const tunnel = (s: Stage) => check({ zone: 'example.com', ...s, vars: vars(app, { T_SETUP: 'tunnel', T_DB: 'db-har.example.com', T_LK: 'live-har.example.com', ...s.vars }) })

    it('prints each name\'s public hostname and compares nothing with the public IP', () => {
      const r = tunnel({ dns4: { [app]: CLOUDFLARE, 'db-har.example.com': CLOUDFLARE } })
      expect(r.stdout).toContain(`   ${app.padEnd(32)} -> Cloudflare (Proxied) ✓\n`)
      expect(r.stdout).toContain(
        'Give the Cloudflare Tunnel these public hostnames (Cloudflare Zero Trust, Networks, Tunnels):\n' + route(app) + route('db-har.example.com'),
      )
      expect(r.stdout).toContain('Their records stay Proxied (orange cloud).')
      expect(r.stdout).toContain('cloudflared in a container reaches this server as host.docker.internal')
      expect(r.stdout).not.toContain('Create these records')
      expect(r.stdout).not.toContain('1) I\'ve created the records')
      expect(r.stderr).toBe('')
      expect(r.stdout.trim().split('\n').pop()).toBe('=> tunnel  db-har.example.com live-har.example.com')
    })

    it('routes to host.docker.internal for a cloudflared container, and to HARMONY_HTTPS_PORT', () => {
      const r = tunnel({ cloudflared: 'bridge host.docker.internal:host-gateway', vars: { T_HTTPS_PORT: '0.0.0.0:8443' } })
      expect(r.stdout).toContain(route(app, 'host.docker.internal', '8443'))
      expect(r.stdout).not.toContain('cloudflared in a container reaches')
      expect(r.stderr).toBe('')
    })

    it('names the --add-host a cloudflared container needs to resolve host.docker.internal', () => {
      const r = tunnel({ cloudflared: 'bridge' })
      expect(r.stdout).toContain(route(app, 'host.docker.internal'))
      expect(r.stdout).toContain(`Routes to host.docker.internal need that name in cloudflared's container tunnel, which lacks it: ${ADD_HOST('tunnel')}\n`)
      expect(r.stderr).toBe('')
      expect(r.stdout).not.toContain('cloudflared in a container reaches')
    })

    it('says names without records get them from the tunnel', () => {
      const r = tunnel({})
      expect(r.stdout).toContain(`   ${app.padEnd(32)} no record yet\n`)
      expect(r.stdout).toContain(route('db-har.example.com'))
    })

    it('reports an A record to this server, or any address not Cloudflare\'s', () => {
      const r = tunnel({ dns4: { [app]: CLOUDFLARE, 'db-har.example.com': PUBLIC4, 'live-har.example.com': '192.168.1.5' }, vars: { T_VOICE: 'y' } })
      expect(r.stdout).toContain(`   ${'db-har.example.com'.padEnd(32)} -> ${PUBLIC4} (this server's address: not through the tunnel)\n`)
      expect(r.stdout).toContain(`   ${'live-har.example.com'.padEnd(32)} -> 192.168.1.5 (not Cloudflare: not through the tunnel)\n`)
      expect(r.stderr).toContain('Not through the tunnel: db-har.example.com live-har.example.com. Delete their A and AAAA records')
    })

    it('says plainly that calls need their ports or TURN', () => {
      const r = tunnel({ vars: { T_VOICE: 'y' } })
      expect(r.stdout).toContain(route('live-har.example.com'))
      expect(r.stderr).toContain('The tunnel carries no call media: calls need 7881/tcp and 7882/udp forwarded to this server, or a TURN relay.')
      expect(tunnel({}).stderr).not.toContain('call media')
    })

    it('still offers flat names for a deeper name Cloudflare serves without a certificate', () => {
      const r = check({
        zone: 'example.com',
        dns4: { [app]: CLOUDFLARE, [`db.${app}`]: CLOUDFLARE },
        edgeMissing: [`db.${app}`],
        answers: ['y'],
        vars: vars(app, { T_SETUP: 'tunnel' }),
      })
      expect(r.stdout).toContain(`   db.${app}`.padEnd(35) + " Cloudflare proxies it but serves no certificate for it\n")
      expect(r.stdout).toContain(route('db-har.example.com'))
      expect(r.stdout.trim().split('\n').pop()).toBe('=> tunnel  db-har.example.com live.har.example.com')
    })
  })

  describe('lan', () => {
    it('lists what this server resolves, without the public IP', () => {
      const r = check({ dns4: { 'chat.example.com': '192.168.1.5' }, vars: vars('chat.example.com', { T_SETUP: 'lan' }) })
      expect(r.stdout).toContain(`   ${'chat.example.com'.padEnd(32)} -> 192.168.1.5\n`)
      expect(r.stdout).toContain(`   ${'db.chat.example.com'.padEnd(32)} not resolved here\n`)
      expect(r.stdout).toContain('Each device resolves these names to this server: a local DNS server, the router\'s DNS, or /etc/hosts entries.')
      expect(r.calls).toBe('')
      expect(r.stderr).toBe('')
    })
  })

  describe('public', () => {
    it('asks for A records to this server, and marks Cloudflare\'s proxy', () => {
      const r = check({ dns4: { 'chat.example.com': CLOUDFLARE }, vars: vars('chat.example.com', { T_SETUP: 'public' }) })
      expect(r.stdout).toContain(`   ${'chat.example.com'.padEnd(32)} -> ${CLOUDFLARE} (Cloudflare's proxy; this server is ${PUBLIC4})\n`)
      expect(r.stdout).toContain(`      A    ${'db.chat.example.com'.padEnd(32)} ${PUBLIC4}\n`)
      expect(r.stderr).toContain('Continuing: Caddy obtains the certificates once DNS points here')
      expect(r.calls).toBe('public_ip4\n')
    })

    it('passes records pointing here', () => {
      const r = check({ dns4: { 'chat.example.com': PUBLIC4, 'db.chat.example.com': PUBLIC4 }, vars: vars('chat.example.com', { T_SETUP: 'public' }) })
      expect(r.stdout).toContain('DNS points at this server')
    })

    it('changes the setup kind from the menu, then checks again as that kind', () => {
      const r = check({
        zone: 'example.com',
        dns4: { [app]: CLOUDFLARE },
        answers: ['2', '', '', ''],
        vars: vars(app, { T_SETUP: 'public' }),
      })
      expect(r.stdout).toContain('   2) Change how people reach this server: a Cloudflare Tunnel, or this network only\n')
      expect(r.stdout).toContain(route(app) + route('db-har.example.com'))
      expect(r.stdout.trim().split('\n').pop()).toBe('=> tunnel internal db-har.example.com live-har.example.com')
    })
  })
})

describe('install.sh summary', () => {
  const summary = (setup: string, extra: Record<string, string> = {}) =>
    run({ vars: vars('chat.example.com', { T_SETUP: setup, ...extra }) }, `${names}
SELF_HOST_DIR=/opt/harmony/self-host; CLI=harmony; REGISTRATION=open; ADMIN_RESULT_USER=""; HARMONY_SKIP_DOCTOR=1
ADMIN_PASSWORD_SHOWN=""
final_summary`)

  it('gives a tunnel install its public hostnames and no ports to open', () => {
    const r = summary('tunnel', { T_VOICE: 'y' })
    expect(r.stdout).toContain('   Firewall         nothing to open for the tunnel; calls: 7881/tcp, 7882/udp forwarded here, or TURN\n')
    expect(r.stdout).toContain('Origin Server Name live.chat.example.com, No TLS Verify on')
    expect(r.stdout).not.toContain('install-on-a-lan')
  })

  it('repeats the --add-host a cloudflared container needs', () => {
    const r = run({ cloudflared: 'bridge', vars: vars('chat.example.com', { T_SETUP: 'tunnel' }) }, `${names}
SELF_HOST_DIR=/opt/harmony/self-host; CLI=harmony; REGISTRATION=open; ADMIN_RESULT_USER=""; HARMONY_SKIP_DOCTOR=1
ADMIN_PASSWORD_SHOWN=""
final_summary`)
    expect(r.stdout).toContain('https://host.docker.internal:443, Origin Server Name chat.example.com, No TLS Verify on')
    expect(r.stdout).toContain("Routes to host.docker.internal need that name in cloudflared's container tunnel, which lacks it: ")
  })

  it('tells a LAN install where Caddy\'s root certificate is', () => {
    const r = summary('lan')
    expect(r.stdout).toContain("   Certificates     Caddy's own CA: install its root on each device as trusted\n")
    expect(r.stdout).toContain('docker compose -f /opt/harmony/self-host/docker-compose.yml cp caddy:/data/caddy/pki/authorities/local/root.crt .')
    expect(r.stdout).toContain('https://docs.mony.lol/self-host/install#install-on-a-lan')
  })

  it('names the certificates each kind uses, and a certificate and key pair that stays', () => {
    const shown = (setup: string, env?: string) => run({ env, vars: vars('chat.example.com', { T_SETUP: setup }) }, `${names}\nsetup_shown`).stdout.trim()
    expect(shown('public')).toBe("its public IP; Let's Encrypt certificates")
    expect(shown('public', 'CADDY_TLS=admin@example.com\n')).toBe("its public IP; Let's Encrypt certificates")
    expect(shown('tunnel')).toBe("a Cloudflare Tunnel; Caddy's own certificates")
    expect(shown('lan', 'CADDY_TLS=internal\n')).toBe("this network only; Caddy's own certificates")
    const pair = 'CADDY_TLS=/certs/fullchain.pem /certs/privkey.pem  # own\n'
    expect(shown('public', pair)).toBe('its public IP; the certificate and key CADDY_TLS names')
    expect(shown('tunnel', pair)).toBe('a Cloudflare Tunnel; the certificate and key CADDY_TLS names')
    expect(shown('lan', pair)).toBe('this network only; the certificate and key CADDY_TLS names')
  })

  it('keeps the public firewall line', () => {
    const r = summary('public', { T_VOICE: 'y' })
    expect(r.stdout).toContain('   Firewall         allow 80/tcp, 443/tcp, 443/udp, 7881/tcp, 7882/udp\n')
    expect(r.stdout).not.toContain('Certificates')
  })
})

describe('configure.sh setup kind', () => {
  const ref = /^SUPABASE_REF_DEFAULT=(.+)$/m.exec(source('configure.sh'))?.[1] ?? ''
  let root: string
  let envFile: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'harmony-setup-configure-'))
    const sb = join(root, 'self-host', 'supabase')
    mkdirSync(sb, { recursive: true })
    mkdirSync(join(root, 'bin'))
    for (const f of ['configure.sh', 'linking.sh', 'modes.sh']) copyFileSync(join(SELF_HOST, f), join(root, 'self-host', f))
    mkdirSync(join(root, 'webrtc'))
    copyFileSync(join(SELF_HOST, '..', 'webrtc', 'livekit.yaml.example'), join(root, 'webrtc', 'livekit.yaml.example'))
    writeFileSync(join(root, 'bin', 'docker'), '#!/usr/bin/env bash\n[ "$*" != "compose version --short" ] || echo 2.30.0\n')
    chmodSync(join(root, 'bin', 'docker'), 0o755)
    writeFileSync(join(sb, 'docker-compose.yml'), 'services:\n  auth:\n    image: supabase/gotrue:v2.196.0\n')
    writeFileSync(join(sb, '.env.example'), 'ENABLE_EMAIL_AUTOCONFIRM=false\n')
    writeFileSync(join(sb, '.harmony-supabase-ref'), `${ref}\n`)
    envFile = join(root, 'self-host', '.env')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const configure = (answers: Record<string, string>, env?: string) => {
    if (env !== undefined) writeFileSync(envFile, `DOMAIN=chat.example.org\nADMIN_EMAIL=admin@chat.example.org\nENABLE_ANALYTICS=false\nENABLE_STUDIO=false\n${env}`)
    return spawnSync('bash', [join(root, 'self-host', 'configure.sh'), '--non-interactive'], {
      cwd: root,
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        HARMONY_DOMAIN: 'chat.example.org',
        HARMONY_ADMIN_EMAIL: 'admin@chat.example.org',
        HARMONY_SETUP: '',
        HARMONY_TLS: '',
        HARMONY_VOICE: 'n',
        HARMONY_BOTS: 'n',
        HARMONY_REGISTRATION: 'open',
        HARMONY_INSTANCE_NAME: '',
        ...answers,
      },
    })
  }
  const value = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(readFileSync(envFile, 'utf8'))?.[1]
  const state = () => `${value('SETUP')} ${value('CADDY_TLS')}`

  it('writes the answer and the TLS mode it takes', () => {
    let r = configure({ HARMONY_SETUP: 'tunnel' })
    expect(r.status, r.stderr).toBe(0)
    expect(state()).toBe('tunnel internal')
    r = configure({ HARMONY_SETUP: 'public' })
    expect(r.status, r.stderr).toBe(0)
    expect(state()).toBe('public admin@chat.example.org')
    r = configure({ HARMONY_SETUP: 'lan', HARMONY_TLS: 'acme' })
    expect(state()).toBe('lan internal')
  })

  it('reads HARMONY_TLS: acme as public, internal as the configured tunnel or LAN', () => {
    expect(configure({ HARMONY_TLS: 'acme' }).status).toBe(0)
    expect(state()).toBe('public admin@chat.example.org')
    expect(configure({ HARMONY_TLS: 'internal' }, 'SETUP=tunnel\nCADDY_TLS=internal\n').status).toBe(0)
    expect(state()).toBe('tunnel internal')
  })

  it('leaves the kind of an internal CA unwritten without an answer: lib.sh reads it from DNS', () => {
    expect(configure({ HARMONY_TLS: 'internal' }).status).toBe(0)
    expect(state()).toBe('undefined internal')
    expect(configure({ HARMONY_TLS: 'internal' }, 'SETUP=public\nCADDY_TLS=admin@chat.example.org\n').status).toBe(0)
    expect(state()).toBe('undefined internal')
  })

  it('needs nothing on an update: Let\'s Encrypt reads as public, a stored kind stays', () => {
    expect(configure({}, 'CADDY_TLS=admin@chat.example.org\n').status).toBe(0)
    expect(state()).toBe('public admin@chat.example.org')
    expect(configure({}, 'CADDY_TLS=internal\n').status).toBe(0)
    expect(state()).toBe('undefined internal')
    expect(configure({}, 'SETUP=lan\nCADDY_TLS=internal\n').status).toBe(0)
    expect(state()).toBe('lan internal')
  })

  it('keeps a CADDY_TLS=internal edited by hand beside SETUP=public, and drops SETUP', () => {
    expect(configure({}, 'SETUP=public\nCADDY_TLS=internal\n').status).toBe(0)
    expect(state()).toBe('undefined internal')
    expect(configure({}).status).toBe(0)
    expect(state()).toBe('undefined internal')
    expect(configure({ HARMONY_SETUP: 'public' }, 'SETUP=public\nCADDY_TLS=internal\n').status).toBe(0)
    expect(state()).toBe('public admin@chat.example.org')
    expect(configure({ HARMONY_TLS: 'acme' }, 'SETUP=public\nCADDY_TLS=internal\n').status).toBe(0)
    expect(state()).toBe('public admin@chat.example.org')
  })

  it('keeps Let\'s Encrypt edited by hand beside SETUP=tunnel or lan, and writes SETUP=public', () => {
    for (const kind of ['tunnel', 'lan']) {
      expect(configure({}, `SETUP=${kind}\nCADDY_TLS=admin@chat.example.org\n`).status).toBe(0)
      expect(state()).toBe('public admin@chat.example.org')
      expect(configure({}).status).toBe(0)
      expect(state()).toBe('public admin@chat.example.org')
    }
    expect(configure({ HARMONY_TLS: 'internal' }, 'SETUP=tunnel\nCADDY_TLS=admin@chat.example.org\n').status).toBe(0)
    expect(state()).toBe('tunnel internal')
    expect(configure({ HARMONY_SETUP: 'lan' }, 'SETUP=tunnel\nCADDY_TLS=admin@chat.example.org\n').status).toBe(0)
    expect(state()).toBe('lan internal')
    expect(configure({}, 'SETUP=tunnel\n').status).toBe(0)
    expect(state()).toBe('tunnel undefined')
  })

  describe('CADDY_TLS on an update', () => {
    const raw = () => readFileSync(envFile, 'utf8')
    const ok = (r: ReturnType<typeof configure>) => expect(r.status, r.stderr).toBe(0)

    it('reads it as Docker Compose does: a comment, a trailing blank or CR keeps internal and the line', () => {
      for (const [setup, line] of [
        ['SETUP=tunnel\n', 'CADDY_TLS=internal # behind the tunnel'],
        ['SETUP=lan\n', 'CADDY_TLS=internal '],
        ['', 'CADDY_TLS=internal\r'],
        ['SETUP=tunnel\n', 'CADDY_TLS="internal"  # quoted'],
      ]) {
        ok(configure({}, `${setup}${line}\n`))
        expect(value('SETUP'), `${setup}${line}`).toBe(setup ? setup.slice(6, -1) : undefined)
        expect(raw()).toContain(`\n${line}\n`)
      }
    })

    const pair = '/certs/fullchain.pem /certs/privkey.pem'
    const keeps = (cases: string[][]) => {
      for (const [setup, kind] of cases) {
        ok(configure({}, `${setup}CADDY_TLS=${pair}\n`))
        expect(state(), setup).toBe(`${kind} ${pair}`)
        expect(raw()).toContain(`\nCADDY_TLS=${pair}\n`)
      }
    }

    it('keeps a certificate and key pair without a setup kind, or beside public', () => {
      keeps([['', 'public'], ['SETUP=public\n', 'public']])
      ok(configure({}))
      expect(state()).toBe(`public ${pair}`)
    })

    it('keeps a certificate and key pair beside tunnel or lan', () => {
      keeps([['SETUP=tunnel\n', 'tunnel'], ['SETUP=lan\n', 'lan']])
    })

    it('keeps a certificate and key pair under a setup answer; HARMONY_TLS alone replaces it', () => {
      ok(configure({ HARMONY_SETUP: 'public', HARMONY_TLS: 'acme' }, `SETUP=public\nCADDY_TLS=${pair}\n`))
      expect(state()).toBe(`public ${pair}`)
      ok(configure({ HARMONY_SETUP: 'lan' }))
      expect(state()).toBe(`lan ${pair}`)
      ok(configure({ HARMONY_TLS: 'acme' }))
      expect(state()).toBe('public admin@chat.example.org')
      ok(configure({ HARMONY_TLS: 'internal' }, `CADDY_TLS=${pair}\n`))
      expect(state()).toBe('undefined internal')
    })

    it('keeps an email other than ADMIN_EMAIL', () => {
      ok(configure({}, 'CADDY_TLS=certs@example.net\n'))
      expect(state()).toBe('public certs@example.net')
      ok(configure({}, 'SETUP=tunnel\nCADDY_TLS=certs@example.net\n'))
      expect(state()).toBe('public certs@example.net')
    })

    describe('a new ADMIN_EMAIL', () => {
      const OLD = 'admin@chat.example.org'
      const NEW = 'new@chat.example.org'
      const fedEnv = () => join(root, 'self-host', 'federation.env')
      const subject = () => /^VAPID_SUBJECT=(.*)$/m.exec(readFileSync(fedEnv(), 'utf8'))?.[1]

      it('reaches a CADDY_TLS that holds the old one, given as HARMONY_ADMIN_EMAIL', () => {
        writeFileSync(fedEnv(), `VAPID_SUBJECT=${OLD}\n`)
        ok(configure({ HARMONY_ADMIN_EMAIL: NEW }, `SETUP=public\nCADDY_TLS=${OLD}\n`))
        expect(`${state()} ${value('ADMIN_EMAIL')} ${subject()}`).toBe(`public ${NEW} ${NEW} ${NEW}`)
      })

      it('reaches it after an edit of .env, the old one read from VAPID_SUBJECT', () => {
        for (const old of [OLD, `mailto:${OLD}`]) {
          writeFileSync(fedEnv(), `VAPID_SUBJECT=${old}\n`)
          writeFileSync(envFile, `DOMAIN=chat.example.org\nADMIN_EMAIL=${NEW}\nSETUP=public\nCADDY_TLS=${OLD}\n`)
          ok(configure({ HARMONY_ADMIN_EMAIL: '' }))
          expect(`${state()} ${value('ADMIN_EMAIL')} ${subject()}`, old).toBe(`public ${NEW} ${NEW} ${NEW}`)
        }
      })

      it('leaves every other CADDY_TLS as written', () => {
        for (const [setup, tls] of [['public', 'certs@example.net'], ['public', pair], ['tunnel', 'internal']]) {
          writeFileSync(fedEnv(), `VAPID_SUBJECT=${OLD}\n`)
          ok(configure({ HARMONY_ADMIN_EMAIL: NEW }, `SETUP=${setup}\nCADDY_TLS=${tls}\n`))
          expect(`${value('SETUP')} ${subject()}`, tls).toBe(`${setup} ${NEW}`)
          expect(raw()).toContain(`\nCADDY_TLS=${tls}\n`)
        }
        ok(configure({}, `SETUP=public\nCADDY_TLS=${OLD} # contact\n`))
        expect(raw()).toContain(`\nCADDY_TLS=${OLD} # contact\n`)
      })
    })

    const absent = (cases: string[][]) => {
      for (const [setup, kind] of cases) {
        ok(configure({}, setup))
        expect(state(), setup).toBe(`${kind} undefined`)
        expect(raw()).not.toContain('CADDY_TLS')
      }
    }

    it('leaves an absent one absent, Caddy running internal; SETUP=public beside it goes', () => {
      absent([['', 'undefined'], ['SETUP=public\n', 'undefined']])
    })

    it('leaves an absent one absent beside tunnel or lan', () => {
      absent([['SETUP=tunnel\n', 'tunnel'], ['SETUP=lan\n', 'lan']])
    })

    it('writes ADMIN_EMAIL to a blank one beside SETUP=public', () => {
      ok(configure({}, 'SETUP=public\nCADDY_TLS=\n'))
      expect(state()).toBe('public admin@chat.example.org')
      ok(configure({}, 'CADDY_TLS=\n'))
      expect(state()).toBe('undefined ')
    })

    it('leaves a blank one blank beside tunnel or lan', () => {
      for (const [setup, kind] of [['SETUP=tunnel\n', 'tunnel'], ['SETUP=lan\n', 'lan']]) {
        ok(configure({}, `${setup}CADDY_TLS=\n`))
        expect(state(), setup).toBe(`${kind} `)
      }
    })

    it('keeps Let\'s Encrypt the default of a new install', () => {
      ok(configure({}))
      expect(state()).toBe('public admin@chat.example.org')
    })
  })

  it('refuses an unknown kind', () => {
    const r = configure({ HARMONY_SETUP: 'vps' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('HARMONY_SETUP must be public, tunnel or lan')
  })

  it('asks the installer\'s question', () => {
    const fn = fnIn(source('configure.sh'), 'configure.sh')
    expect(fn('setup_menu')).toBe(fnIn(source('lib.sh'), 'lib.sh')('setup_menu'))
  })
})
