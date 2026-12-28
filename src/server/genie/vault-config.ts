import type { Database } from '../db/client.js';
import type { Logger } from '../logger.js';
import { VaultConfigError, VaultKeyRing } from './vault-crypto.js';
import type { ConfirmationVault } from './vault.js';
import { DurableVault, MemoryVault } from './vault.js';

export interface VaultEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  GENIE_VAULT?: 'durable' | 'memory' | undefined;
  GENIE_VAULT_KEYS?: string | undefined;
  GENIE_VAULT_ACTIVE_KEY_ID?: string | undefined;
}

export type VaultChoice =
  | { kind: 'durable'; ring: VaultKeyRing }
  | { kind: 'memory'; reason: 'explicit' | 'not_configured' };

/**
 * V2.2: which confirmation vault to run. Fails closed: production needs keys unless the memory
 * vault is chosen explicitly (a rollback that only loses pending approvals on restart, K-05; the
 * order-outcome check that prevents K-01 runs either way). Malformed keys always stop startup.
 */
export function chooseVault(env: VaultEnv): VaultChoice {
  const keys = env.GENIE_VAULT_KEYS?.trim() ?? '';
  const active = env.GENIE_VAULT_ACTIVE_KEY_ID?.trim() ?? '';
  const configured = keys !== '' || active !== '';
  // Present keys are always validated, even when the memory vault is chosen.
  const ring = configured ? VaultKeyRing.parse(keys, active) : null;
  if (env.GENIE_VAULT === 'memory') return { kind: 'memory', reason: 'explicit' };
  if (ring) return { kind: 'durable', ring };
  if (env.GENIE_VAULT === 'durable' || env.NODE_ENV === 'production') {
    throw new VaultConfigError(
      'GENIE_VAULT_KEYS and GENIE_VAULT_ACTIVE_KEY_ID are required for durable Genie confirmations (set GENIE_VAULT=memory to run without them)',
    );
  }
  return { kind: 'memory', reason: 'not_configured' };
}

export function createVault(
  choice: VaultChoice,
  db: Database,
  now: () => Date,
  logger: Logger,
): ConfirmationVault {
  if (choice.kind === 'durable') {
    logger.info('genie confirmation vault', {
      kind: 'durable',
      active_key_id: choice.ring.activeKeyId,
      key_ids: choice.ring.keyIds,
    });
    return new DurableVault(db, choice.ring, now, logger);
  }
  logger.warn('genie confirmation vault', {
    kind: 'memory',
    reason: choice.reason,
    effect: 'pending approvals are lost on restart; order outcomes are still checked',
  });
  return new MemoryVault(() => now().getTime());
}
