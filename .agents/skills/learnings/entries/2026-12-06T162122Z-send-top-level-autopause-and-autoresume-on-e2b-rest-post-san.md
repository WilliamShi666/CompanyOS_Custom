---
recorded: 2026-12-06T16:21:22Z
incident_date: 2026-12-07
---
# Send top-level autoPause and autoResume on E2B REST POST /sandboxes, never nested lifecycle

**Rule:** Send top-level `autoPause: true` and `autoResume: { enabled: true | false }` in the JSON body of E2B-compatible REST `POST /sandboxes` requests. Never send nested `lifecycle: { onTimeout, autoResume }`, which is JS SDK constructor input only.

**Trigger surface:** Editing `CnE2bProvider.create()` in `apps/api/src/platform/providers/cn-e2b.ts` or any direct E2B REST sandbox-creation client targeting Alibaba Cloud ACS Agent Sandbox or compatible providers.

**Incident:** 2026-12-07, live `cn-hangzhou` verification on branch `cn-sandbox`: `CnE2bProvider.create()` originally sent nested `lifecycle: { onTimeout: 'pause', autoResume: true }`. The REST gateway accepted the request with `201` and silently dropped the nested object, so every HTTP request to a paused `<sandbox_id>` failed with `500` and left `state: paused` instead of auto-resuming. Switching to top-level `autoPause` and `autoResume` restored `200` HTTP auto-resume (~399 ms).

**Enforcement:** `apps/api/src/platform/providers/cn-e2b.test.ts` asserts that `POST /sandboxes` sends `body.autoPause === true`, `body.autoResume` as `{ enabled: boolean }`, and `body.lifecycle === undefined`.
