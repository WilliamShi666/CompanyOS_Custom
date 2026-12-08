/**
 * The project folder decides its write level before the session sends its
 * change request (iam/agent-rules-ahead.ts). It reads each request's
 * operation from a descriptor, not from the route registry: the drive worker
 * mounts no routes, so it builds no registry. Each descriptor must equal the
 * operation its route declares, or the folder decides on rules the route no
 * longer has.
 */
import { describe, expect, test } from 'bun:test';

// Mounting the routes builds the registry (app.ts `installOperationRegistry`).
await import('../app');
const { operationById } = await import('../shared/operation-registry');
const { CHANGE_REQUEST_MERGE, CHANGE_REQUEST_OPEN } = await import('../iam/agent-rules-ahead');

describe("the operations the project folder decides ahead are their routes' own", () => {
  test.each([CHANGE_REQUEST_OPEN, CHANGE_REQUEST_MERGE])('$id', (descriptor) => {
    const route = operationById(descriptor.id);
    expect(route).not.toBeNull();
    // The fields the rules read (iam/kortix-rules.ts).
    const { id, action, exposure, method } = route!.operation;
    expect({ id, action, exposure, method }).toEqual({ id: descriptor.id, action: descriptor.action, exposure: descriptor.exposure, method: descriptor.method });
  });
});
