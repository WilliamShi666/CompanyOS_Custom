/**
 * A machine's own credential: `Authorization: Bearer kortix_tnl_…` plus its
 * tunnel id. Verified exactly as the agent's WebSocket handshake does
 * (`tunnel/index.ts`): the tunnel row is looked up by id FIRST, so a random
 * id never reaches the costly scrypt verifier, then the token is checked
 * against the row's hash. An unpaired machine has no row; a rotated token no
 * longer matches. Both are refused.
 */
import { tunnelConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { isTunnelToken, verifySecretKey } from '../shared/crypto';
import { db } from '../shared/db';
import { isUuid } from '../shared/validate';

export type MachineRow = typeof tunnelConnections.$inferSelect;

/** The machine the credential proves, or null. Never throws; never logs the token. */
export async function verifyMachineCredential(tunnelId: string | null | undefined, token: string | null | undefined): Promise<MachineRow | null> {
  if (!tunnelId || !token || !isUuid(tunnelId) || !isTunnelToken(token)) return null;
  try {
    const [machine] = await db.select().from(tunnelConnections).where(eq(tunnelConnections.tunnelId, tunnelId)).limit(1);
    if (!machine?.setupTokenHash || !verifySecretKey(token, machine.setupTokenHash)) return null;
    return machine;
  } catch {
    return null;
  }
}
