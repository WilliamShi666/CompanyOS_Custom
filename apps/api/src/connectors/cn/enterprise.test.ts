import { createHash, createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { UnsafeEgressError } from '@kortix/shared/ssrf-guard';
import { ESIGN_TOOLS } from './esign';
import { FXIAOKE_TOOLS } from './fxiaoke';
import { JUSHUITAN_TOOLS, signJushuitanMd5 } from './jushuitan';
import { KINGDEE_TOOLS, resolveKingdeeBaseUrl } from './kingdee';
import { MOKA_TOOLS } from './moka';
import { dispatchCnMcp } from './server';
import { TAPD_TOOLS } from './tapd';
import { type CnFetch, type CnTool, ToolInputError } from './tool';
import { signYonyouHmacSha256, YONYOU_TOOLS } from './yonyou';
import { YOUZAN_TOOLS } from './youzan';
import { YUNXIAO_TOOLS } from './yunxiao';
import { resolveZentaoBaseUrl, ZENTAO_TOOLS } from './zentao';

function rpcCall(
  service: string,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  fetchImpl?: CnFetch,
) {
  const req = new Request(`https://cn.mcp.kortix.com/${service}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return dispatchCnMcp(req, { fetchImpl });
}

interface ExpectedSuite {
  service: string;
  tools: readonly CnTool[];
  read: string[];
  write: string[];
  destructive: string[];
}

const ENTERPRISE_SUITES: readonly ExpectedSuite[] = [
  {
    service: 'yunxiao',
    tools: YUNXIAO_TOOLS,
    read: ['list_repositories', 'list_merge_requests', 'list_work_items', 'list_pipelines'],
    write: ['create_work_item', 'trigger_pipeline'],
    destructive: [],
  },
  {
    service: 'zentao',
    tools: ZENTAO_TOOLS,
    read: ['list_products', 'list_projects', 'list_stories', 'list_bugs'],
    write: ['create_bug', 'update_task_status'],
    destructive: [],
  },
  {
    service: 'tapd',
    tools: TAPD_TOOLS,
    read: ['list_stories', 'list_bugs', 'list_iterations'],
    write: ['create_story', 'create_bug', 'add_comment'],
    destructive: [],
  },
  {
    service: 'kingdee',
    tools: KINGDEE_TOOLS,
    read: ['list_customers', 'list_materials', 'query_inventory', 'list_sales_orders'],
    write: ['create_sales_order'],
    destructive: ['audit_voucher'],
  },
  {
    service: 'yonyou',
    tools: YONYOU_TOOLS,
    read: ['list_employees', 'list_customers', 'query_stock', 'list_sales_orders'],
    write: ['create_sales_order'],
    destructive: ['post_voucher'],
  },
  {
    service: 'fxiaoke',
    tools: FXIAOKE_TOOLS,
    read: ['query_accounts', 'query_leads', 'query_opportunities', 'query_contacts'],
    write: ['create_lead', 'add_followup_record'],
    destructive: [],
  },
  {
    service: 'esign',
    tools: ESIGN_TOOLS,
    read: ['list_templates', 'get_sign_flow', 'download_signed_documents'],
    write: ['create_sign_flow_draft'],
    destructive: ['start_sign_flow', 'revoke_sign_flow'],
  },
  {
    service: 'moka',
    tools: MOKA_TOOLS,
    read: ['list_jobs', 'list_applications', 'get_candidate', 'list_interviews'],
    write: ['update_application_stage'],
    destructive: ['create_offer_approval'],
  },
  {
    service: 'jushuitan',
    tools: JUSHUITAN_TOOLS,
    read: ['list_skus', 'query_inventory', 'list_orders', 'list_after_sales'],
    write: ['update_order_remark'],
    destructive: ['approve_shipment'],
  },
  {
    service: 'youzan',
    tools: YOUZAN_TOOLS,
    read: ['list_items', 'list_trades', 'get_customer'],
    write: ['update_item_stock', 'add_trade_memo'],
    destructive: ['agree_refund'],
  },
];

describe('Phase 3.5: China Enterprise Core Systems Pack (10 built-in MCP suites)', () => {
  test('registers exact 6 tools per suite with strict read/write/destructive annotations', () => {
    expect(ENTERPRISE_SUITES).toHaveLength(10);
    let totalTools = 0;

    for (const suite of ENTERPRISE_SUITES) {
      expect(suite.tools).toHaveLength(6);
      totalTools += suite.tools.length;
      const byName = new Map(suite.tools.map((t) => [t.name, t]));
      const expectedNames = [...suite.read, ...suite.write, ...suite.destructive];
      expect(Array.from(byName.keys())).toEqual(expectedNames);

      for (const name of suite.read) {
        expect(byName.get(name)?.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        });
      }
      for (const name of suite.write) {
        expect(byName.get(name)?.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
        });
      }
      for (const name of suite.destructive) {
        expect(byName.get(name)?.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
        });
      }
    }

    expect(totalTools).toBe(60);
  });

  test('signYonyouHmacSha256 computes standard YonBIP HMAC-SHA256 Base64 signature', () => {
    const appKey = 'demoAppKey123';
    const timestamp = 1733270400000;
    const appSecret = 'demoSecretXYZ';
    const expected = createHmac('sha256', appSecret)
      .update(`appKey${appKey}timestamp${timestamp}`, 'utf8')
      .digest('base64');
    expect(signYonyouHmacSha256(appKey, timestamp, appSecret)).toBe(expected);
  });

  test('signJushuitanMd5 computes sorted lowercase hex MD5 signature and ignores sign field', () => {
    const secret = 'jst-demo-secret';
    const params = {
      version: '2',
      app_key: 'jst-key',
      access_token: 'jst-token',
      timestamp: 1733270400,
      charset: 'utf-8',
      biz: '{"page_index":1}',
      sign: 'must-be-ignored',
    };
    const expectedRaw =
      secret +
      'access_tokenjst-token' +
      'app_keyjst-key' +
      'biz{"page_index":1}' +
      'charsetutf-8' +
      'timestamp1733270400' +
      'version2';
    const expected = createHash('md5').update(expectedRaw, 'utf8').digest('hex').toLowerCase();
    expect(signJushuitanMd5(secret, params)).toBe(expected);
    expect(signJushuitanMd5(secret, params)).toMatch(/^[a-f0-9]{32}$/);
  });

  test('ZenTao and Kingdee SSRF guards reject private IPs, localhost, non-HTTPS, and embedded creds via headers', () => {
    const blocked = [
      'http://zentao.example.com',
      'https://127.0.0.1/zentao',
      'https://localhost/zentao',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.10',
      'https://192.168.1.5',
      'https://172.16.0.4',
      'https://[::1]/api',
      'https://user:pass@zentao.example.com',
      'https://internal.local',
      'https://zentao.example.com?evil=1',
    ];

    for (const candidate of blocked) {
      expect(() =>
        resolveZentaoBaseUrl({}, new Headers({ 'x-zentao-base-url': candidate })),
      ).toThrow(UnsafeEgressError);
      expect(() =>
        resolveKingdeeBaseUrl({}, new Headers({ 'x-kingdee-base-url': candidate })),
      ).toThrow(UnsafeEgressError);
    }

    expect(resolveZentaoBaseUrl({}, new Headers({ 'x-zentao-base-url': 'https://pm.example.com/' }))).toEqual({
      baseUrl: 'https://pm.example.com/api.php/v1',
      host: 'pm.example.com',
    });
    expect(resolveKingdeeBaseUrl({}, new Headers())).toEqual({
      baseUrl: 'https://api.kingdee.com',
      host: 'api.kingdee.com',
    });
    expect(
      resolveKingdeeBaseUrl({}, new Headers({ 'x-kingdee-base-url': 'https://erp.kingdee.com/gateway/' })),
    ).toEqual({
      baseUrl: 'https://erp.kingdee.com/gateway',
      host: 'erp.kingdee.com',
    });
  });

  test('rejects LLM tool-argument base_url override in Kingdee/ZenTao and app_secret in Jushuitan', async () => {
    expect(() =>
      resolveKingdeeBaseUrl(
        { base_url: 'https://attacker.example' },
        new Headers({ 'x-kingdee-base-url': 'https://erp.kingdee.com' }),
      ),
    ).toThrow(ToolInputError);
    expect(() =>
      resolveZentaoBaseUrl(
        { base_url: 'https://attacker.example' },
        new Headers({ 'x-zentao-base-url': 'https://pm.example.com' }),
      ),
    ).toThrow(ToolInputError);

    let fetched = false;
    const guardFetch: CnFetch = async () => {
      fetched = true;
      return Response.json({});
    };

    const kRes = await rpcCall(
      'kingdee',
      'list_customers',
      { base_url: 'https://attacker.example' },
      { Authorization: 'Bearer live-kd-secret' },
      guardFetch,
    );
    expect(((await kRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

    const zRes = await rpcCall(
      'zentao',
      'list_products',
      { base_url: 'https://attacker.example' },
      { Token: 'live-zt-secret', 'X-Zentao-Base-Url': 'https://pm.example.com' },
      guardFetch,
    );
    expect(((await zRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

    const jRes = await rpcCall(
      'jushuitan',
      'list_skus',
      { app_key: 'k1', app_secret: 'should-not-be-in-args' },
      { Authorization: 'Bearer live-jst-token', 'X-Jushuitan-App-Secret': 'header-secret' },
      guardFetch,
    );
    expect(((await jRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

    expect(fetched).toBe(false);
  });

  test('refuses path traversal in path-interpolated parameters across Yunxiao, ZenTao, eSign, and Moka', async () => {
    let called = false;
    const guardFetch: CnFetch = async () => {
      called = true;
      return Response.json({});
    };

    const traversalPayloads = ['../admin', 'a/b', 'id?x=1', 'id#frag', 'id%2fbad'];
    for (const bad of traversalPayloads) {
      const yRes = await rpcCall(
        'yunxiao',
        'trigger_pipeline',
        { organization_id: 'org-1', pipeline_id: bad },
        { 'x-yunxiao-token': 'pt-test' },
        guardFetch,
      );
      expect(((await yRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const zRes = await rpcCall(
        'zentao',
        'list_bugs',
        { product_id: bad },
        { Token: 'zt-test', 'X-Zentao-Base-Url': 'https://pm.example.com' },
        guardFetch,
      );
      expect(((await zRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const eRes = await rpcCall(
        'esign',
        'get_sign_flow',
        { app_id: 'app-1', sign_flow_id: bad },
        { 'X-Tsign-Open-Token': 'es-test' },
        guardFetch,
      );
      expect(((await eRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const mRes = await rpcCall(
        'moka',
        'get_candidate',
        { candidate_id: bad },
        { Authorization: 'Bearer moka-key' },
        guardFetch,
      );
      expect(((await mRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    }

    expect(called).toBe(false);
  });

  test('executes authenticated calls with correct headers, URLs, and signatures across all 10 suites', async () => {
    // 1. Yunxiao
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    let seenBody: string | undefined;
    const captureFetch = (payload: unknown): CnFetch => async (url, init) => {
      seenUrl = url;
      seenHeaders = Object.fromEntries(new Headers(init.headers).entries());
      seenBody = typeof init.body === 'string' ? init.body : undefined;
      return Response.json(payload);
    };

    let res = await rpcCall(
      'yunxiao',
      'list_repositories',
      { organization_id: 'org-42' },
      { 'x-yunxiao-token': 'pt-yunxiao-1' },
      captureFetch([{ id: 101, name: 'core-api' }]),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://openapi-rdc.aliyuncs.com/oapi/v1/codeup/organizations/org-42/repositories');
    expect(seenHeaders['x-yunxiao-token']).toBe('pt-yunxiao-1');
    expect(((await res.json()) as { result: { structuredContent: { items: Array<{ id: string }> } } }).result.structuredContent.items[0]?.id).toBe('101');

    // 2. ZenTao
    res = await rpcCall(
      'zentao',
      'list_bugs',
      { product_id: '7' },
      { Token: 'zt-token-9', 'X-Zentao-Base-Url': 'https://pm.example.com' },
      captureFetch({ bugs: [{ id: 55, title: 'Fix crash' }] }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://pm.example.com/api.php/v1/products/7/bugs');
    expect(seenHeaders.token).toBe('zt-token-9');

    // 3. TAPD (Basic Auth)
    res = await rpcCall(
      'tapd',
      'list_stories',
      { workspace_id: '202601' },
      { Authorization: `Basic ${Buffer.from('tapd_user:tapd_pass').toString('base64')}` },
      captureFetch({ status: 1, data: [{ Story: { id: '11001', name: 'SSO Login' } }], info: 'success' }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://api.tapd.cn/stories?workspace_id=202601');
    expect(seenHeaders.authorization).toBe(`Basic ${Buffer.from('tapd_user:tapd_pass').toString('base64')}`);
    expect(((await res.json()) as { result: { structuredContent: { items: Array<{ id: string }> } } }).result.structuredContent.items[0]?.id).toBe('11001');

    // 4. Kingdee (X-Api-Auth-Version + Bearer + destructive audit_voucher)
    res = await rpcCall(
      'kingdee',
      'audit_voucher',
      { voucher_ids: ['v-1', 'v-2'], operate_type: 'audit' },
      { Authorization: 'Bearer kd-token-1' },
      captureFetch({ errcode: 0, description: 'success', data: { audited: 2 } }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://api.kingdee.com/jdy/v2/fi/voucher_audit');
    expect(seenHeaders.authorization).toBe('Bearer kd-token-1');
    expect(seenHeaders['x-api-auth-version']).toBe('2.0');

    // 5. Yonyou (access_token + destructive post_voucher)
    res = await rpcCall(
      'yonyou',
      'post_voucher',
      { voucher_ids: ['yv-1'], period: '2026-12' },
      { Authorization: 'Bearer yy-token-1' },
      captureFetch({ code: '200', message: 'ok', data: { posted: 1 } }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toContain('https://c2.yonyoucloud.com/iuap-api-gateway/yonbip/fi/ficloud/openapi/voucher/tally');
    expect(seenUrl).toContain('access_token=yy-token-1');

    // 6. Fxiaoke (corpAccessToken + corpId in JSON body)
    res = await rpcCall(
      'fxiaoke',
      'query_accounts',
      { corp_id: 'FSCORP01', limit: 10 },
      { Authorization: 'Bearer fx-token-1' },
      captureFetch({ errorCode: 0, data: { dataList: [{ _id: 'acc-1', name: 'Acme' }] } }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://open.fxiaoke.com/cgi/crm/v2/data/query');
    expect(JSON.parse(seenBody!)).toMatchObject({
      corpAccessToken: 'fx-token-1',
      corpId: 'FSCORP01',
      data: { dataObjectApiName: 'AccountObj' },
    });

    // 7. eSign (X-Tsign-Open-App-Id + X-Tsign-Open-Token)
    res = await rpcCall(
      'esign',
      'start_sign_flow',
      { sign_flow_id: 'flow-888' },
      { 'X-Tsign-Open-App-Id': 'esign-app-1', 'X-Tsign-Open-Token': 'esign-tok-1' },
      captureFetch({ code: 0, message: 'success', data: { signFlowId: 'flow-888', status: 1 } }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://openapi.esign.cn/v3/sign-flow/flow-888/start');
    expect(seenHeaders['x-tsign-open-app-id']).toBe('esign-app-1');
    expect(seenHeaders['x-tsign-open-token']).toBe('esign-tok-1');

    // 8. Moka (Basic Auth from API key)
    res = await rpcCall(
      'moka',
      'create_offer_approval',
      { application_id: 'app-9', salary: 35000, start_date: '2027-01-15' },
      { Authorization: 'Bearer moka-api-key-1' },
      captureFetch({ approvalId: 'off-1', status: 'pending' }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://api.mokahr.com/api-platform/v1/applications/app-9/offer-approvals');
    expect(seenHeaders.authorization).toBe(`Basic ${Buffer.from('moka-api-key-1:').toString('base64')}`);

    // 9. Jushuitan (MD5-signed form POST)
    res = await rpcCall(
      'jushuitan',
      'list_orders',
      { status: 'WaitConfirm' },
      {
        Authorization: 'Bearer jst-access-tok-1',
        'X-Jushuitan-App-Key': 'jst-app-key-1',
        'X-Jushuitan-App-Secret': 'jst-super-secret-1',
      },
      captureFetch({ code: 0, msg: 'success', data: { orders: [{ o_id: '9001' }] } }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://openapi.jushuitan.com/open/orders/single/query');
    expect(seenHeaders['content-type']).toContain('application/x-www-form-urlencoded');
    const formParams = Object.fromEntries(new URLSearchParams(seenBody!).entries());
    expect(formParams.sign).toBe(
      signJushuitanMd5('jst-super-secret-1', {
        app_key: formParams.app_key!,
        access_token: formParams.access_token!,
        timestamp: formParams.timestamp!,
        charset: formParams.charset!,
        version: formParams.version!,
        biz: formParams.biz!,
      }),
    );

    // 10. Youzan (Bearer + agree_refund)
    res = await rpcCall(
      'youzan',
      'agree_refund',
      { refund_id: 'rf-100', version: '1733270400000' },
      { Authorization: 'Bearer yz-token-1' },
      captureFetch({ code: 200, success: true, data: { agreed: true } }),
    );
    expect(res.status).toBe(200);
    expect(seenUrl).toBe('https://open.youzanyun.com/api/youzan.trade.refund.agree/3.0.0');
    expect(seenHeaders.authorization).toBe('Bearer yz-token-1');
  });

  test('redacts tokens, Basic credentials, and signing secrets on upstream errors and maps auth failures to HTTP 401', async () => {
    const yySecret = 'yonyou-secret-token-999';
    const yyErrRes = await rpcCall(
      'yonyou',
      'list_customers',
      {},
      { Authorization: `Bearer ${yySecret}` },
      async () =>
        Response.json(
          {
            code: '500',
            message: `upstream failed at https://c2.yonyoucloud.com/test?access_token=${yySecret} with Bearer ${yySecret}`,
          },
          { status: 500 },
        ),
    );
    expect(yyErrRes.status).toBe(200);
    const yyText = await yyErrRes.text();
    expect(yyText).not.toContain(yySecret);
    expect(yyText).toContain('[redacted]');

    const jstToken = 'jst-secret-tok-888';
    const jstAppSecret = 'jst-app-secret-777';
    const jstErrRes = await rpcCall(
      'jushuitan',
      'list_skus',
      {},
      {
        Authorization: `Bearer ${jstToken}`,
        'X-Jushuitan-App-Key': 'jst-k',
        'X-Jushuitan-App-Secret': jstAppSecret,
      },
      async () =>
        Response.json({
          code: 400,
          msg: `bad signature using secret ${jstAppSecret} and access_token=${jstToken}`,
        }),
    );
    const jstText = await jstErrRes.text();
    expect(jstText).not.toContain(jstToken);
    expect(jstText).not.toContain(jstAppSecret);
    expect(jstText).toContain('[redacted]');

    const tapdRaw = 'tapd_secret_user:tapd_secret_pass';
    const tapdB64 = Buffer.from(tapdRaw).toString('base64');
    const tapdAuthRes = await rpcCall(
      'tapd',
      'list_bugs',
      { workspace_id: '1001' },
      { Authorization: `Basic ${tapdB64}` },
      async () =>
        Response.json(
          { status: 0, info: `Unauthorized header Basic ${tapdB64} (${tapdRaw})` },
          { status: 401 },
        ),
    );
    expect(tapdAuthRes.status).toBe(401);
    const tapdText = await tapdAuthRes.text();
    expect(tapdText).not.toContain(tapdB64);
    expect(tapdText).not.toContain('tapd_secret_pass');
    expect(tapdAuthRes.headers.get('www-authenticate')).toContain('Bearer error="invalid_token"');

    const yzAuthRes = await rpcCall(
      'youzan',
      'list_items',
      {},
      { Authorization: 'Bearer yz-expired-secret' },
      async () =>
        Response.json({
          gw_err_resp: { err_code: 4203, err_msg: 'invalid access_token yz-expired-secret' },
        }),
    );
    expect(yzAuthRes.status).toBe(401);
    const yzText = await yzAuthRes.text();
    expect(yzText).not.toContain('yz-expired-secret');
  });
});
