import { classifyProviderProxyResponse } from '../platform/providers';

/** Provider-edge refusals are distinct from the sandbox's signed-context gate. */
export async function isProviderIngressAuthFailure(provider: string, response: Response): Promise<boolean> {
  const classification = await classifyProviderProxyResponse(provider, response, {
    externalId: '',
    port: 0,
  });
  return classification?.kind === 'auth-failed';
}
