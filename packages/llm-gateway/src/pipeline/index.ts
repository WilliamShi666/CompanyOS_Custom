export { handleChatCompletions } from './simple-handler';
export type { ChatCompletionRequest, GatewayDeps, HandlerRuntime } from './simple-handler';

export { handleImageRequest } from './images';
export type { ImageOperation, ImageRequest } from './images';

export { handleAudioRequest, handleVoicesRequest } from './audio';
export type { AudioOperation, AudioRequest, VoicesRequest } from './audio';

export {
  DEFAULT_STREAM_INACTIVITY_MS,
  REASONING_STREAM_INACTIVITY_MS,
  relayStream,
} from './streaming';
export type { StreamObservation, StreamRelayOptions } from './streaming';

export {
  DirectSseScanner,
  buildDirectPayload,
  buildDirectUpstreamHeaders,
  directEndpointUrl,
  executeDirectDispatch,
  extractDirectUsageFromJson,
  protocolErrorResponse,
  publicDirectPayload,
  publicDirectSseLines,
  relayDirectStream,
  shouldDirectDispatch,
} from './direct-dispatch';
export type {
  DirectDispatchInput,
  DirectDispatchMeta,
  DirectFallbackHandoff,
  DirectProtocol,
} from './direct-dispatch';

export {
  UpstreamConcurrencyGate,
  concurrencyKey,
  concurrencyKeyForDescriptor,
  isThrottleStatus,
  upstreamConcurrencyGate,
} from './upstream-concurrency';
export type {
  RequestPriority,
  UpstreamConcurrencyAcquireResult,
  UpstreamConcurrencyKeyInput,
  UpstreamConcurrencyMetricsEntry,
  UpstreamConcurrencyMetricsSummary,
  UpstreamConcurrencyOptions,
  UpstreamConcurrencySnapshotEntry,
  UpstreamShedReason,
} from './upstream-concurrency';
