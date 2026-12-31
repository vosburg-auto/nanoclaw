/**
 * Fork (vosburg-auto): reach the OneCLI proxy with a fixed token from .env, with
 * no call to OneCLI's management API.
 *
 * The SDK path in `onecli.ts` registers the agent and fetches its proxy settings
 * from the management API at every spawn. OneCLI v3 has neither call: an operator
 * starts an "agent session" once and gets one token for it. The way a client signs in
 * to the proxy did not change, so with the token in hand the rest is static. A 1.36
 * agent token works the same way, so this can be switched on before the gateway is
 * upgraded and it survives a rollback.
 *
 * Set in .env (or the host environment); restart the host to switch modes:
 *   ONECLI_PROXY_TOKEN        turns this on. `oc_agent_...` (v3) or `aoc_...` (1.36)
 *   ONECLI_PROXY_TOKEN_GROUP  the one agent group id that may use the token
 *   ONECLI_PROXY_CA_FILE      the gateway's CA certificate, a file on this host
 *   ONECLI_PROXY_ADDRESS      host:port as a container sees it
 *                             (default host.docker.internal:10255)
 *   ONECLI_NO_PROXY           NO_PROXY list. Needed on v3 when an agent calls LAN
 *                             hosts, because its gateway refuses private addresses
 *
 * The token is one identity with one set of services, so it is bound to one agent
 * group: a second group fails to spawn rather than quietly getting the first one's
 * access. Not available in this mode: held-request approvals, and the credential stub
 * files the management API can return for connected apps.
 */
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';

import { envValue } from '../env.js';
import type { MountSpec } from '../drivers/types.js';

import type { GatewayContribution } from './gateway-provider-registry.js';
import { combinedCaBundle, stageOnecliFile } from './onecli-files.js';

const TOKEN = /^(?:aoc|oc_agent)_[A-Za-z0-9_-]{16,256}$/;
const ADDRESS = /^[A-Za-z0-9.-]+:\d{1,5}$/;
const CA_PATH = '/tmp/onecli-gateway-ca.pem';
const COMBINED_CA_PATH = '/tmp/onecli-combined-ca.pem';

const setting = (key: string): string => (process.env[key] || envValue(key) || '').trim();

/** True when this install uses a fixed proxy token instead of the SDK. */
export function sessionTokenConfigured(): boolean {
  return setting('ONECLI_PROXY_TOKEN') !== '';
}

/**
 * The SDK's default URL is OneCLI's public cloud. Without this, an install whose
 * token line was removed after ONECLI_URL was would send it the agent's name and id.
 */
export function requireSdkUrl(url: string | undefined): void {
  if (!url) throw new Error('OneCLI is not configured: set ONECLI_PROXY_TOKEN or ONECLI_URL in .env');
}

function readCa(file: string): string {
  if (!file) throw new Error('ONECLI_PROXY_CA_FILE is not set');
  const pem = fs.readFileSync(file, 'utf8');
  // Refuse anything that is not a CA certificate, so a wrong path fails here and not
  // as a TLS error in every call the agent makes. The file may also hold a
  // private key by mistake, and what it holds is mounted into the container.
  let ca: X509Certificate;
  try {
    ca = new X509Certificate(pem);
  } catch (cause) {
    throw new Error('ONECLI_PROXY_CA_FILE is not a certificate', { cause });
  }
  if (!ca.ca || /PRIVATE KEY/.test(pem)) throw new Error('ONECLI_PROXY_CA_FILE must hold a CA certificate only');
  return pem;
}

interface Settings {
  token: string;
  group: string;
  address: string;
  ca: string;
}

/** Read and check every setting. Throws on the first bad one, never quoting the token. */
function readSettings(): Settings {
  const token = setting('ONECLI_PROXY_TOKEN');
  if (!TOKEN.test(token)) throw new Error('ONECLI_PROXY_TOKEN is missing or is not a OneCLI proxy token');
  const group = setting('ONECLI_PROXY_TOKEN_GROUP');
  if (!group) throw new Error('ONECLI_PROXY_TOKEN_GROUP is not set');
  const address = setting('ONECLI_PROXY_ADDRESS') || 'host.docker.internal:10255';
  if (!ADDRESS.test(address)) throw new Error('ONECLI_PROXY_ADDRESS must be host:port');
  return { token, group, address, ca: readCa(setting('ONECLI_PROXY_CA_FILE')) };
}

/**
 * A missing or malformed setting, or undefined. A wrong but well-formed group id is not
 * caught here: this runs before any group is known. A refused spawn is only a retry line
 * in the log and the user gets no reply, so the provider reports this once at startup.
 */
export function configurationProblem(sdkUrl: string | undefined): string | undefined {
  try {
    if (sessionTokenConfigured()) readSettings();
    else requireSdkUrl(sdkUrl);
    return undefined;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}

/** The proxy environment and CA mounts for one session. Never logs or throws the token. */
export function sessionTokenContribution(dataDir: string, agentGroupId: string): GatewayContribution {
  const { token, group, address, ca } = readSettings();
  if (group !== agentGroupId) {
    throw new Error(`ONECLI_PROXY_TOKEN is not for agent group ${agentGroupId} (see ONECLI_PROXY_TOKEN_GROUP)`);
  }

  const proxy = `http://x:${token}@${address}`;
  const env: Record<string, string> = {
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NODE_EXTRA_CA_CERTS: CA_PATH,
    NODE_USE_ENV_PROXY: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_HTTP_PROXY_AUTHMETHOD: 'basic',
    // Claude Code wants a credential to start; the gateway replaces it on the wire.
    CLAUDE_CODE_OAUTH_TOKEN: 'placeholder',
  };
  const noProxy = setting('ONECLI_NO_PROXY');
  if (noProxy) {
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
  }

  const mounts: MountSpec[] = [];
  const mount = (kind: 'ca' | 'combined', content: string, containerPath: string) => {
    mounts.push({
      class: 'allowlisted-extra',
      hostPath: stageOnecliFile(dataDir, kind, content),
      containerPath,
      mode: 'ro',
      groupScope: agentGroupId,
    });
  };
  mount('ca', ca, CA_PATH);
  const combined = combinedCaBundle(ca);
  if (combined !== undefined) {
    mount('combined', combined, COMBINED_CA_PATH);
    env.SSL_CERT_FILE = COMBINED_CA_PATH;
    env.DENO_CERT = COMBINED_CA_PATH;
  }
  return { env, mounts };
}
