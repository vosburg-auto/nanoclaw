/**
 * Fork (vosburg-auto): the fixed proxy token mode of the OneCLI provider, driven
 * through the registered provider so a revert of the hook in onecli.ts is caught.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ built: vi.fn() }));
const cfg = vi.hoisted(() => ({ url: undefined as string | undefined, dataDir: '' }));
const log = vi.hoisted(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@onecli-sh/sdk', () => ({
  OneCLI: class {
    constructor(options: unknown) {
      sdk.built(options);
    }
    ensureAgent = async () => ({});
    getContainerConfig = async () => ({
      env: { FROM: 'sdk' },
      caCertificate: 'CA\n',
      caCertificateContainerPath: '/ca',
    });
  },
}));
vi.mock('../log.js', () => ({ log }));
vi.mock('../config.js', () => ({
  get ONECLI_URL() {
    return cfg.url;
  },
  ONECLI_API_KEY: undefined,
  get DATA_DIR() {
    return cfg.dataDir;
  },
}));

import { getGatewayProviderFactory, type GatewayProviderInput } from './gateway-provider-registry.js';
import './onecli.js';

const BODY = 'Ab3_-'.repeat(11) + 'x';
const V3 = `oc_agent_${BODY}`;
const input = {
  key: { installSlug: 'test', agentGroupId: 'group-1', sessionId: 'session-1' },
  groupName: 'Test group',
  containerName: 'c',
} as GatewayProviderInput;
const provider = () => getGatewayProviderFactory('onecli')!();

let certs: string;
let dir: string;
const cert = (name: string) => path.join(certs, name);

beforeAll(() => {
  certs = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-onecli-certs-'));
  const make = (name: string, ca: string) =>
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2'].concat(
        ['-subj', `/CN=${name}`, '-addext', `basicConstraints=critical,CA:${ca}`],
        ['-keyout', cert(`${name}.key`), '-out', cert(`${name}.pem`)],
      ),
      { stdio: 'ignore' },
    );
  make('ca', 'TRUE');
  make('leaf', 'FALSE');
  fs.writeFileSync(cert('both.pem'), fs.readFileSync(cert('ca.pem'), 'utf8') + fs.readFileSync(cert('ca.key'), 'utf8'));
  fs.writeFileSync(cert('junk.pem'), 'not a certificate');
});
afterAll(() => fs.rmSync(certs, { recursive: true, force: true }));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-onecli-session-'));
  cfg.dataDir = path.join(dir, 'data');
  cfg.url = undefined;
  // envValue reads .env from the working directory; an empty one keeps the host's out.
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  for (const key of ['ADDRESS', 'TOKEN', 'TOKEN_GROUP', 'CA_FILE']) vi.stubEnv(`ONECLI_PROXY_${key}`, '');
  vi.stubEnv('ONECLI_NO_PROXY', '');
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function dotenv(overrides: Record<string, string> = {}): void {
  const values = {
    ONECLI_PROXY_TOKEN: V3,
    ONECLI_PROXY_TOKEN_GROUP: 'group-1',
    ONECLI_PROXY_CA_FILE: cert('ca.pem'),
    ...overrides,
  };
  fs.writeFileSync(
    path.join(dir, '.env'),
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
  );
}

/** Replace the host's trust stores, so the result does not depend on the machine. */
function systemTrust(content: string | undefined): void {
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (typeof file === 'string' && /^\/etc\/(ssl|pki)\//.test(file)) {
      if (content === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return content;
    }
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof fs.readFileSync);
}

describe('OneCLI session token mode', () => {
  // ONECLI_URL stays set through the cutover; the token must win over it.
  it.each([
    ['with a system trust store', 'SYSTEM CA\n', undefined],
    ['without one', undefined, undefined],
    ['with ONECLI_URL also set', 'SYSTEM CA\n', 'http://localhost:1'],
  ])('contributes the proxy environment and CA mounts without the SDK, %s', async (_name, system, url) => {
    dotenv();
    cfg.url = url;
    systemTrust(system);
    const { env, mounts } = await provider().contribute(input);
    const proxy = `http://x:${V3}@host.docker.internal:10255`;
    const trust = '/tmp/onecli-combined-ca.pem';
    expect(env).toEqual({
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      NODE_EXTRA_CA_CERTS: '/tmp/onecli-gateway-ca.pem',
      NODE_USE_ENV_PROXY: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_HTTP_PROXY_AUTHMETHOD: 'basic',
      CLAUDE_CODE_OAUTH_TOKEN: 'placeholder',
      ...(system ? { SSL_CERT_FILE: trust, DENO_CERT: trust } : {}),
    });
    const ca = fs.readFileSync(cert('ca.pem'), 'utf8');
    const want = [['/tmp/onecli-gateway-ca.pem', ca], ...(system ? [[trust, `SYSTEM CA\n${ca.trimEnd()}\n`]] : [])];
    expect(mounts!.map((m) => [m.containerPath, fs.readFileSync(m.hostPath, 'utf8')])).toEqual(want);
    for (const m of mounts!) expect(m).toMatchObject({ class: 'allowlisted-extra', mode: 'ro', groupScope: 'group-1' });
    expect(sdk.built).not.toHaveBeenCalled();
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(BODY);
  });

  it('exposes no approvals, so the host starts no long-poll', () => {
    dotenv();
    cfg.url = 'http://localhost:1';
    expect(provider().approvals).toBeUndefined();
  });

  it('takes a 1.36 token, another address and a NO_PROXY list', async () => {
    dotenv({
      ONECLI_PROXY_TOKEN: `aoc_${BODY}`,
      ONECLI_PROXY_ADDRESS: '192.0.2.7:11255',
      ONECLI_NO_PROXY: '192.0.2.7,localhost',
    });
    const { env } = await provider().contribute(input);
    expect(env!.HTTPS_PROXY).toBe(`http://x:aoc_${BODY}@192.0.2.7:11255`);
    expect([env!.NO_PROXY, env!.no_proxy]).toEqual(['192.0.2.7,localhost', '192.0.2.7,localhost']);
  });

  it.each([
    [{ ONECLI_PROXY_TOKEN: `oc_key_${BODY}` }, 'is not a OneCLI proxy token'],
    [{ ONECLI_PROXY_TOKEN_GROUP: '' }, 'ONECLI_PROXY_TOKEN_GROUP is not set'],
    [{ ONECLI_PROXY_CA_FILE: '/nonexistent/ca.pem' }, 'ENOENT'],
  ])('reports a setting that blocks every spawn at startup, and still starts', (bad, problem) => {
    dotenv(bad as Record<string, string>);
    expect(provider().kind).toBe('onecli');
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][1].problem).toContain(problem);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(BODY);
  });

  it('reports nothing at startup when the settings are good', () => {
    dotenv();
    provider();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('refuses every agent group but the one the token is for', async () => {
    dotenv();
    const other = { ...input, key: { ...input.key, agentGroupId: 'group-2' } };
    await expect(provider().contribute(other)).rejects.toThrow('not for agent group group-2');
    dotenv({ ONECLI_PROXY_TOKEN_GROUP: '' });
    await expect(provider().contribute(input)).rejects.toThrow('ONECLI_PROXY_TOKEN_GROUP');
  });

  it.each(['oc_key_', 'oc_auth_', 'oc_', 'Bearer oc_agent_'])(
    'refuses a %s credential without quoting it',
    async (p) => {
      dotenv({ ONECLI_PROXY_TOKEN: p + BODY });
      const error = await provider()
        .contribute(input)
        .then(
          () => undefined,
          (e: Error) => e,
        );
      expect(error?.message).toContain('is not a OneCLI proxy token');
      expect(error?.message).not.toContain(BODY);
    },
  );

  it.each([
    ['', 'is not set'],
    ['/nonexistent/ca.pem', 'ENOENT'],
    ['junk.pem', 'is not a certificate'],
    ['leaf.pem', 'CA certificate only'],
    ['both.pem', 'CA certificate only'],
  ])('refuses the CA file %j and stages nothing', async (file, message) => {
    dotenv({ ONECLI_PROXY_CA_FILE: file && !file.startsWith('/') ? cert(file) : file });
    await expect(provider().contribute(input)).rejects.toThrow(message);
    expect(fs.existsSync(cfg.dataDir)).toBe(false);
  });

  it.each(['host', 'host:port', 'http://host:1', 'a@host:1'])('refuses the address %s', async (address) => {
    dotenv({ ONECLI_PROXY_ADDRESS: address });
    await expect(provider().contribute(input)).rejects.toThrow('host:port');
  });
});

describe('OneCLI without a session token', () => {
  it('still uses the SDK, with approvals', async () => {
    cfg.url = 'http://localhost:1';
    expect(provider().approvals).toBeTypeOf('function');
    expect(log.error).not.toHaveBeenCalled();
    expect((await provider().contribute(input)).env).toMatchObject({ FROM: 'sdk' });
    expect(sdk.built).toHaveBeenCalledWith({ url: 'http://localhost:1', apiKey: undefined });
  });

  it('never falls back to the public cloud when no URL is set either', async () => {
    expect(provider().approvals).toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    await expect(provider().contribute(input)).rejects.toThrow('OneCLI is not configured');
    expect(sdk.built).not.toHaveBeenCalled();
  });
});
