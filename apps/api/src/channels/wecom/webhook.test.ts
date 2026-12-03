import { describe, expect, test } from 'bun:test';
import { channelAuth, channelCatalog } from '../../connectors/channels';
import { connectorConfig } from '../../connectors/materialize';
import type { PendingApprovalRow } from '../../projects/lib/connector-approval-decision';
import { type WeComApprovalActionDeps, handleWeComApprovalAction } from './approval';
import { computeWeComSignature, encryptWeComMessage } from './crypto';
import { wecomRequester } from './installs';
import { wecomEnvelope } from './session';
import type { WeComCallbackConfig, WeComInboundXmlEvent } from './types';
import { createWeComWebhookApp } from './webhook';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const ACCOUNT_ID = 'acct-wecom-001';
const ACTOR_ID = 'user-automation-001';
const SESSION_ID = 'sess-wecom-001';
const EXEC_ID = 'exec-wc-call-001';
const CORP_ID = 'wwSyntheticCorp001';
const AGENT_ID = 1000002;
const TOKEN = 'synthetic_callback_token_2026';
// Valid 43-char Base64 EncodingAESKey (decodes to 32 bytes when padded with '=').
const ENCODING_AES_KEY = Buffer.alloc(32, 0x42).toString('base64').slice(0, 43);
const ALLOWED_USER = 'ZhangSan';
const STRANGER_USER = 'StrangerUser';
const TASK_ID = `ka_${EXEC_ID}`;
const RESPONSE_CODE = 'resp_code_synthetic_001';

const CB_CONFIG: WeComCallbackConfig = {
  corpId: CORP_ID,
  agentId: AGENT_ID,
  token: TOKEN,
  encodingAesKey: ENCODING_AES_KEY,
};

function makeEncryptedXmlPost(plaintextXml: string, opts: { corpId?: string; token?: string; aesKey?: string } = {}) {
  const timestamp = '1733270400';
  const nonce = 'nonce98765';
  const encrypt = encryptWeComMessage(
    opts.aesKey ?? ENCODING_AES_KEY,
    opts.corpId ?? CORP_ID,
    plaintextXml,
  );
  const sig = computeWeComSignature(opts.token ?? TOKEN, timestamp, nonce, encrypt);
  const body = `<xml><ToUserName><![CDATA[${opts.corpId ?? CORP_ID}]]></ToUserName><AgentID><![CDATA[${AGENT_ID}]]></AgentID><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`;
  return { timestamp, nonce, encrypt, sig, body };
}

function makeApprovalRow(overrides: Partial<PendingApprovalRow> = {}): PendingApprovalRow {
  return {
    executionId: EXEC_ID,
    sessionId: SESSION_ID,
    actingUserId: ACTOR_ID,
    connectorId: 'conn-001',
    actionPath: 'github.create_issue',
    status: 'pending_approval',
    approvedBy: null,
    resolvedAt: null,
    resultSummary: {
      args_preview: { title: 'Test issue' },
      chat_card: {
        platform: 'wecom',
        to_user: ALLOWED_USER,
        task_id: TASK_ID,
        response_code: RESPONSE_CODE,
      },
    },
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

describe('WeCom public callback webhook (GET echostr + POST encrypted XML)', () => {
  test('GET /{projectId} verifies SHA1 signature and returns decrypted echostr as 200 text/plain', async () => {
    const boundPrincipals: string[] = [];
    const app = createWeComWebhookApp({
      loadCallbackConfig: async (id) => (id === PROJECT_ID ? CB_CONFIG : null),
      bindPrincipal: (id) => boundPrincipals.push(id),
    });

    const plainEcho = 'echo_verification_token_987654321';
    const timestamp = '1733270400';
    const nonce = 'nonce12345';
    const encEcho = encryptWeComMessage(ENCODING_AES_KEY, CORP_ID, plainEcho);
    const sig = computeWeComSignature(TOKEN, timestamp, nonce, encEcho);

    const url = `http://localhost/${PROJECT_ID}?msg_signature=${encodeURIComponent(sig)}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(encEcho)}`;
    const res = await app.request(url, { method: 'GET' });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toBe(plainEcho);
    expect(boundPrincipals).toEqual([PROJECT_ID]);
  });

  test('GET /{projectId} fails closed on invalid signature, wrong corpId, or unconfigured project', async () => {
    const app = createWeComWebhookApp({
      loadCallbackConfig: async (id) => (id === PROJECT_ID ? CB_CONFIG : null),
      bindPrincipal: () => {},
    });

    const timestamp = '1733270400';
    const nonce = 'nonce12345';
    const encEcho = encryptWeComMessage(ENCODING_AES_KEY, CORP_ID, 'hello');
    const validSig = computeWeComSignature(TOKEN, timestamp, nonce, encEcho);

    // Invalid signature → 403
    const badSigRes = await app.request(
      `http://localhost/${PROJECT_ID}?msg_signature=${'0'.repeat(40)}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(encEcho)}`,
    );
    expect(badSigRes.status).toBe(403);

    // Wrong corpId inside encrypted echostr → 403
    const wrongCorpEcho = encryptWeComMessage(ENCODING_AES_KEY, 'wwOtherCorp999', 'hello');
    const wrongCorpSig = computeWeComSignature(TOKEN, timestamp, nonce, wrongCorpEcho);
    const wrongCorpRes = await app.request(
      `http://localhost/${PROJECT_ID}?msg_signature=${wrongCorpSig}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(wrongCorpEcho)}`,
    );
    expect(wrongCorpRes.status).toBe(403);

    // Unconfigured project → 404
    const unconfiguredRes = await app.request(
      `http://localhost/00000000-0000-4000-8000-000000000000?msg_signature=${validSig}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(encEcho)}`,
    );
    expect(unconfiguredRes.status).toBe(404);

    // Missing query params → 400
    const missingParamsRes = await app.request(`http://localhost/${PROJECT_ID}?timestamp=${timestamp}`);
    expect(missingParamsRes.status).toBe(400);
  });

  test('POST /{projectId} decrypts XML text message, dispatches onMessage, and returns 200 "success"', async () => {
    const received: WeComInboundXmlEvent[] = [];
    const app = createWeComWebhookApp({
      loadCallbackConfig: async (id) => (id === PROJECT_ID ? CB_CONFIG : null),
      bindPrincipal: () => {},
      onMessage: async (_projectId, event) => {
        received.push(event);
      },
      onCardEvent: async () => {},
    });

    const plainXml = [
      '<xml>',
      `<ToUserName><![CDATA[${CORP_ID}]]></ToUserName>`,
      `<FromUserName><![CDATA[${ALLOWED_USER}]]></FromUserName>`,
      '<CreateTime>1733270400</CreateTime>',
      '<MsgType><![CDATA[text]]></MsgType>',
      '<Content><![CDATA[Summarize Q4 metrics]]></Content>',
      '<MsgId>7778889990001</MsgId>',
      `<AgentID>${AGENT_ID}</AgentID>`,
      '</xml>',
    ].join('');

    const { timestamp, nonce, sig, body } = makeEncryptedXmlPost(plainXml);
    const res = await app.request(
      `http://localhost/${PROJECT_ID}?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`,
      { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toBe('success');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      toUserName: CORP_ID,
      fromUserName: ALLOWED_USER,
      msgType: 'text',
      content: 'Summarize Q4 metrics',
      msgId: '7778889990001',
      agentId: String(AGENT_ID),
    });
  });

  test('POST /{projectId} dispatches template_card_event approval allow and deny through handleWeComApprovalAction', async () => {
    const decideCalls: Array<Record<string, unknown>> = [];
    const cardUpdates: Array<{ responseCode: string; userIds?: readonly string[]; button?: { replace_name: string } }> = [];

    const makeApprovalDeps = (): Partial<WeComApprovalActionDeps> => ({
      loadApprovalRow: async () => makeApprovalRow(),
      isApprovalExpired: () => false,
      isPendingApproval: () => true,
      sessionBelongsToUser: async () => true,
      accountKeyOfWorkspace: async () => ACCOUNT_ID,
      resolveProjectAutomationActor: async () => ACTOR_ID,
      decideConnectorApproval: async (input) => {
        decideCalls.push(input as unknown as Record<string, unknown>);
        return 'resolved';
      },
      loadCredentials: async () => ({ corpId: CORP_ID, corpSecret: 'sec_synthetic', agentId: AGENT_ID }),
      updateTemplateCard: async (_creds, params) => {
        cardUpdates.push(params);
      },
    });

    const install = { corpId: CORP_ID, agentId: AGENT_ID, allowedUserIds: [ALLOWED_USER] };
    const app = createWeComWebhookApp({
      loadCallbackConfig: async (id) => (id === PROJECT_ID ? CB_CONFIG : null),
      bindPrincipal: () => {},
      onMessage: async () => {},
      onCardEvent: async (projectId, event) =>
        handleWeComApprovalAction(projectId, install, event, makeApprovalDeps()),
    });

    for (const action of ['allow', 'deny'] as const) {
      const cardXml = [
        '<xml>',
        `<ToUserName><![CDATA[${CORP_ID}]]></ToUserName>`,
        `<FromUserName><![CDATA[${ALLOWED_USER}]]></FromUserName>`,
        '<CreateTime>1733270410</CreateTime>',
        '<MsgType><![CDATA[event]]></MsgType>',
        '<Event><![CDATA[template_card_event]]></Event>',
        `<EventKey><![CDATA[ka:${action}:${EXEC_ID}]]></EventKey>`,
        `<TaskId><![CDATA[${TASK_ID}]]></TaskId>`,
        '<CardType><![CDATA[button_interaction]]></CardType>',
        `<ResponseCode><![CDATA[${RESPONSE_CODE}]]></ResponseCode>`,
        `<AgentID>${AGENT_ID}</AgentID>`,
        '</xml>',
      ].join('');

      const { timestamp, nonce, sig, body } = makeEncryptedXmlPost(cardXml);
      const res = await app.request(
        `http://localhost/${PROJECT_ID}?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`,
        { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body },
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('success');
    }

    await Promise.resolve();
    await Promise.resolve();

    expect(decideCalls).toHaveLength(2);
    expect(decideCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      decision: 'approve',
      auditSource: 'wecom',
      resume: 'queue',
    });
    expect(decideCalls[1]).toMatchObject({
      projectId: PROJECT_ID,
      decision: 'deny',
      auditSource: 'wecom',
      resume: 'queue',
    });
    expect(cardUpdates).toHaveLength(2);
    expect(cardUpdates[0]?.responseCode).toBe(RESPONSE_CODE);
    expect(cardUpdates[0]?.button?.replace_name).toContain('Approved');
    expect(cardUpdates[1]?.button?.replace_name).toContain('Denied');
  });

  test('POST /{projectId} fails closed on invalid signature, wrong corpId, or XXE DOCTYPE', async () => {
    let dispatched = false;
    const app = createWeComWebhookApp({
      loadCallbackConfig: async (id) => (id === PROJECT_ID ? CB_CONFIG : null),
      bindPrincipal: () => {},
      onMessage: async () => {
        dispatched = true;
      },
      onCardEvent: async () => {
        dispatched = true;
      },
    });

    const plainXml = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><FromUserName><![CDATA[${ALLOWED_USER}]]></FromUserName><CreateTime>1733270400</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hi]]></Content></xml>`;
    const valid = makeEncryptedXmlPost(plainXml);

    // Bad signature → 403
    const badSigRes = await app.request(
      `http://localhost/${PROJECT_ID}?msg_signature=${'a'.repeat(40)}&timestamp=${valid.timestamp}&nonce=${valid.nonce}`,
      { method: 'POST', body: valid.body },
    );
    expect(badSigRes.status).toBe(403);

    // Wrong corpId inside ciphertext → 403
    const wrongCorp = makeEncryptedXmlPost(plainXml, { corpId: 'wwEvilCorp999' });
    const wrongCorpRes = await app.request(
      `http://localhost/${PROJECT_ID}?msg_signature=${wrongCorp.sig}&timestamp=${wrongCorp.timestamp}&nonce=${wrongCorp.nonce}`,
      { method: 'POST', body: wrongCorp.body },
    );
    expect(wrongCorpRes.status).toBe(403);

    // XXE DOCTYPE → 400
    const xxeBody = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><xml><Encrypt><![CDATA[${valid.encrypt}]]></Encrypt></xml>`;
    const xxeRes = await app.request(
      `http://localhost/${PROJECT_ID}?msg_signature=${valid.sig}&timestamp=${valid.timestamp}&nonce=${valid.nonce}`,
      { method: 'POST', body: xxeBody },
    );
    expect(xxeRes.status).toBe(400);

    expect(dispatched).toBe(false);
  });

  test('handleWeComApprovalAction fails closed for unauthorized user, mismatched taskId, or mismatched corpId', async () => {
    let decided = false;
    let updated = false;
    const deps: Partial<WeComApprovalActionDeps> = {
      loadApprovalRow: async () => makeApprovalRow(),
      sessionBelongsToUser: async () => true,
      decideConnectorApproval: async () => {
        decided = true;
        return 'resolved';
      },
      updateTemplateCard: async () => {
        updated = true;
      },
    };
    const install = { corpId: CORP_ID, agentId: AGENT_ID, allowedUserIds: [ALLOWED_USER] };

    const strangerRes = await handleWeComApprovalAction(
      PROJECT_ID,
      install,
      {
        toUserName: CORP_ID,
        fromUserName: STRANGER_USER,
        createTime: 1733270410,
        msgType: 'event',
        event: 'template_card_event',
        eventKey: `ka:allow:${EXEC_ID}`,
        taskId: TASK_ID,
        responseCode: RESPONSE_CODE,
      },
      deps,
    );
    expect(strangerRes.ok).toBe(false);
    expect(strangerRes.reason).toBe('unauthorized');

    const wrongTaskRes = await handleWeComApprovalAction(
      PROJECT_ID,
      install,
      {
        toUserName: CORP_ID,
        fromUserName: ALLOWED_USER,
        createTime: 1733270410,
        msgType: 'event',
        event: 'template_card_event',
        eventKey: `ka:allow:${EXEC_ID}`,
        taskId: 'ka_other_task',
        responseCode: RESPONSE_CODE,
      },
      deps,
    );
    expect(wrongTaskRes.ok).toBe(false);
    expect(wrongTaskRes.reason).toBe('card_mismatch');

    const wrongCorpRes = await handleWeComApprovalAction(
      PROJECT_ID,
      install,
      {
        toUserName: 'wwOtherCorp',
        fromUserName: ALLOWED_USER,
        createTime: 1733270410,
        msgType: 'event',
        event: 'template_card_event',
        eventKey: `ka:allow:${EXEC_ID}`,
        taskId: TASK_ID,
        responseCode: RESPONSE_CODE,
      },
      deps,
    );
    expect(wrongCorpRes.ok).toBe(false);
    expect(wrongCorpRes.reason).toBe('corp_mismatch');

    expect(decided).toBe(false);
    expect(updated).toBe(false);
  });

  test('wecomRequester, wecomEnvelope, and kortix_wecom catalog/auth wiring', () => {
    expect(wecomRequester('ZhangSan', 'Zhang San')).toEqual({
      id: 'ZhangSan',
      username: null,
      first_name: 'Zhang San',
      last_name: null,
    });
    expect(wecomRequester('bad user id')).toBeNull();

    const env = wecomEnvelope({ userId: ALLOWED_USER, agentId: AGENT_ID, text: 'Hello WeCom' });
    expect(env.platform).toBe('WeCom');
    expect(env.reply).toContain('kortix_wecom.send_message');
    expect(env.reply).toContain(ALLOWED_USER);

    expect(channelCatalog('wecom').map((a) => a.path)).toEqual([
      'send_message',
      'update_template_card',
      'get_user',
    ]);
    expect(channelAuth('wecom')).toEqual({
      type: 'custom',
      in: 'query',
      name: 'access_token',
      prefix: null,
    });
    const cfg = connectorConfig({
      slug: 'kortix_wecom',
      path: 'kortix.yaml#connectors.kortix_wecom',
      name: 'WeCom',
      enabled: true,
      provider: 'channel',
      credentialMode: 'shared',
      authorizationStrategy: 'project',
      sensitive: false,
      app: null,
      account: null,
      url: null,
      transport: null,
      endpoint: null,
      baseUrl: null,
      platform: 'wecom',
      spec: null,
      auth: { type: 'none', in: 'header', name: null, prefix: null, secret: null },
      headers: {},
      policies: [],
    });
    expect(cfg.baseUrl).toBe('https://qyapi.weixin.qq.com');
  });
});
