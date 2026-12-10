import { classifySnapshotError } from '../snapshots/error-classify';
import {
  formatAppRuntimeArtifactMissingMessage,
  inspectAppRuntimePreflight,
  type AppRuntimePreflightOptions,
} from './runtime-artifacts';

type AppDeploymentFailureDisposition = {
  permanent: boolean;
  code: string;
};

const APP_RUNTIME_ARTIFACT_PATTERN =
  /required artifact missing \(app runtime\)|invalid app runtime artifact|kortix_appd_bin_path|kortix_app_caddy_bin_path|kortix-appd-linux-amd64|caddy-linux-amd64|apps\/kortix-app-runtime/i;

/** Separate deterministic user/runtime build errors from transient provider failures. */
export function appDeploymentFailureDisposition(message: string): AppDeploymentFailureDisposition {
  if (APP_RUNTIME_ARTIFACT_PATTERN.test(message)) {
    return { permanent: true, code: 'runtime_artifact_missing' };
  }
  const category = classifySnapshotError(message);
  switch (category) {
    case 'dockerfile':
      return { permanent: true, code: 'dockerfile_build_failed' };
    case 'runtime':
      return { permanent: true, code: 'runtime_artifact_missing' };
    case 'provider':
      return { permanent: false, code: 'provider_error' };
    case 'quota':
      return { permanent: false, code: 'quota' };
    case 'timeout':
      return { permanent: false, code: 'timeout' };
    case 'tunnel':
      return { permanent: false, code: 'tunnel_unreachable' };
    case 'layer':
      return { permanent: false, code: 'runtime_layer_failed' };
    case 'git':
      return { permanent: true, code: 'source_access_failed' };
    case 'unknown':
      return { permanent: false, code: 'deployment_failed' };
  }
}

export function formatAppDeploymentFailureMessage(
  code: string,
  reason: string,
  options: AppRuntimePreflightOptions = {},
): string {
  if (code !== 'runtime_artifact_missing') return reason;
  if (
    reason.includes('apps/kortix-app-runtime/build.sh')
    && !reason.includes('apps/kortix-sandbox-agent-server')
    && !reason.includes('bun run build')
  ) {
    return reason;
  }
  const preflight = inspectAppRuntimePreflight(options);
  if (preflight.message) return preflight.message;
  return formatAppRuntimeArtifactMissingMessage(
    { missingArtifacts: [], invalidArtifacts: [], envHints: preflight.envHints },
    options,
  );
}
