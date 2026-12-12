#!/usr/bin/env node
/**
 * Operator CLI for things that have no public route: creating the first
 * tenant and key, adding static proxies, inspecting accounts and jobs.
 *
 *   xeno tenant create --name "Acme" [--plan internal|starter|pro]
 *   xeno key create --tenant <id> [--label ci] [--scopes dm,inbox]
 *   xeno key list --tenant <id>
 *   xeno account list --tenant <id>
 *   xeno proxy add --url http://user:pass@host:port
 *   xeno proxy list
 *   xeno job list --tenant <id> [--status pending]
 */
import 'dotenv/config';
import { loadConfig } from './config.js';
import { hydrateSecrets } from './secrets.js';
import { Cipher } from './crypto.js';
import { createFirestore } from './firestore.js';
import { parseStaticProxyList } from './proxies/webshare.js';
import { createStore, type Store } from './store/index.js';
import type { ApiScope, JobStatus, TenantPlan } from './store/types.js';

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[a.slice(2)] = next;
          i += 1;
        } else {
          flags[a.slice(2)] = 'true';
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function need(flags: Record<string, string>, name: string): string {
  const v = flags[name];
  if (!v) throw new Error(`--${name} is required`);
  return v;
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function run(store: Store, positional: string[], flags: Record<string, string>): Promise<void> {
  const [group, cmd] = positional;
  switch (`${group} ${cmd}`) {
    case 'tenant create': {
      const tenant = await store.tenants.create({
        name: need(flags, 'name'),
        ...(flags.plan ? { plan: flags.plan as TenantPlan } : {}),
      });
      print(tenant);
      return;
    }
    case 'key create': {
      const created = await store.apiKeys.create({
        tenantId: need(flags, 'tenant'),
        ...(flags.label ? { label: flags.label } : {}),
        ...(flags.scopes ? { scopes: flags.scopes.split(',').map((s) => s.trim()) as ApiScope[] } : {}),
      });
      print({ key: created.key, record: created.record });
      console.error('Store the key now; it cannot be shown again.');
      return;
    }
    case 'key list':
      print(await store.apiKeys.list(need(flags, 'tenant')));
      return;
    case 'account list':
      print(await store.accounts.list(need(flags, 'tenant')));
      return;
    case 'proxy add': {
      const [spec] = parseStaticProxyList(need(flags, 'url'));
      if (!spec) throw new Error('no proxy parsed');
      print(Object.fromEntries(await store.proxies.addOne(spec)));
      return;
    }
    case 'proxy list':
      print((await store.proxies.list()).map((p) => ({ ...p, credentialsEnc: p.credentialsEnc ? '<encrypted>' : null })));
      return;
    case 'job list':
      print(
        await store.jobs.list(need(flags, 'tenant'), {
          ...(flags.status ? { status: flags.status as JobStatus } : {}),
          ...(flags.account ? { accountId: flags.account } : {}),
        }),
      );
      return;
    default:
      throw new Error(`unknown command: ${group ?? ''} ${cmd ?? ''}`.trim());
  }
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  await hydrateSecrets();
  const config = loadConfig();
  if (!config.COOKIE_ENCRYPTION_KEY) {
    throw new Error('COOKIE_ENCRYPTION_KEY must be set for the CLI (it must match the server)');
  }
  const store = createStore(createFirestore(config), new Cipher(config.COOKIE_ENCRYPTION_KEY), {
    maxAccountsPerProxy: config.PROXY_MAX_ACCOUNTS,
  });
  await run(store, positional, flags);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
