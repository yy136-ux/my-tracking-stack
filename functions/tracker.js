// functions/tracker.js
// Cloudflare Pages Functions —— POST /tracker
// 多像素 Meta CAPI 转发（最多 4 个像素）+ 可选 GA4
//
// 变量清单：
//   META_PIXEL_ID      / META_ACCESS_TOKEN        → 槽位 P1
//   META_PIXEL_ID_2    / META_ACCESS_TOKEN_2      → 槽位 P2
//   META_PIXEL_ID_3    / META_ACCESS_TOKEN_3      → 槽位 P3
//   META_PIXEL_ID_4    / META_ACCESS_TOKEN_4      → 槽位 P4（本次新增）
//   GA4_MEASUREMENT_ID / GA4_API_SECRET           → 可选，不填就跳过
//   META_TEST_EVENT_CODE                          → 生产环境不要填

const DEFAULT_GRAPH_VERSION = 'v23.0';
const FORCED_SOURCE_URL = 'https://conxinch.com';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function reply(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim().toLowerCase();
  if (!s) return undefined;
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

function normPhone(value) {
  if (!value) return undefined;
  let s = String(value).replace(/[^\d]/g, '');
  if (!s) return undefined;
  if (s.startsWith('00')) s = s.slice(2);
  return s;
}

function pick(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return undefined;
}

// 收集当前实际生效的像素（只有 ID 和 Token 都填了才算）
function collectTargets(env) {
  const slots = [
    ['P1', env.META_PIXEL_ID, env.META_ACCESS_TOKEN],
    ['P2', env.META_PIXEL_ID_2, env.META_ACCESS_TOKEN_2],
    ['P3', env.META_PIXEL_ID_3, env.META_ACCESS_TOKEN_3],
    ['P4', env.META_PIXEL_ID_4, env.META_ACCESS_TOKEN_4],
  ];
  return slots
    .filter(([, id, token]) => id && token)
    .map(([slot, id, token]) => ({
      slot,
      id: String(id).trim(),
      token: String(token).trim(),
    }));
}

// GET /tracker —— 查看当前配置了哪几个像素
export async function onRequestGet(context) {
  const targets = collectTargets(context.env);
  return reply({
    ok: true,
    count: targets.length,
    pixels: targets.map((t) => ({ slot: t.slot, pixel_id: t.id })),
    note: 'slot 对应变量名：P1=META_PIXEL_ID，P2=_2，P3=_3，P4=_4。只列出 ID 和 Token 都填了的槽位。',
  });
}

// CORS 预检
export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return reply({ ok: false, error: 'invalid_json' }, 400);
  }

  const eventName = pick(body.event_name, body.event);
  if (!eventName) return reply({ ok: false, error: 'missing_event_name' }, 400);

  // ---- user_data ----
  const ud = body.user_data || {};
  const userData = {};

  const em = await sha256(pick(ud.email, ud.em));
  if (em) userData.em = em;

  const ph = normPhone(pick(ud.phone, ud.ph));
  if (ph) userData.ph = await sha256(ph);

  const fn = await sha256(pick(ud.first_name, ud.fn));
  if (fn) userData.fn = fn;

  const ln = await sha256(pick(ud.last_name, ud.ln));
  if (ln) userData.ln = ln;

  const ct = await sha256(pick(ud.city, ud.ct));
  if (ct) userData.ct = ct;

  const st = await sha256(pick(ud.state, ud.st));
  if (st) userData.st = st;

  let zp = pick(ud.zip, ud.zp, ud.postal_code);
  if (zp) {
    zp = String(zp).trim();
    if (/^\d{5,}/.test(zp)) zp = zp.slice(0, 5); // 美国邮编取前 5 位
    userData.zp = await sha256(zp);
  }

  const country = await sha256(pick(ud.country, ud.country_code));
  if (country) userData.country = country;

  const externalId = await sha256(pick(ud.external_id, ud.externalId, body.external_id));
  if (externalId) userData.external_id = externalId;

  const fbp = pick(ud.fbp, body.fbp);
  if (fbp) userData.fbp = fbp;

  const fbc = pick(ud.fbc, body.fbc);
  if (fbc) userData.fbc = fbc;

  userData.client_ip_address = request.headers.get('CF-Connecting-IP') || undefined;
  userData.client_user_agent = request.headers.get('User-Agent') || undefined;

  // ---- 事件主体 ----
  const eventPayload = {
    event_name: String(eventName),
    event_time: Math.floor(Date.now() / 1000),
    event_id:
      pick(body.event_id) ||
      `${eventName}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    event_source_url: FORCED_SOURCE_URL,
    action_source: body.action_source || 'website',
    user_data: userData,
    custom_data: body.custom_data || {},
  };

  // ---- 多像素分发 ----
  const targets = collectTargets(env);
  if (targets.length === 0) {
    return reply({ ok: false, error: 'no_pixel_configured' }, 200);
  }

  const graphVersion = pick(env.GRAPH_VERSION) || DEFAULT_GRAPH_VERSION;

  const results = await Promise.all(
    targets.map(async (t) => {
      const payload = { data: [eventPayload], access_token: t.token };
      if (env.META_TEST_EVENT_CODE) payload.test_event_code = env.META_TEST_EVENT_CODE;

      try {
        const res = await fetch(
          `https://graph.facebook.com/${graphVersion}/${t.id}/events`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }
        );
        const text = await res.text();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (e) {
          parsed = { raw: text.slice(0, 200) };
        }
        return { slot: t.slot, pixel_id: t.id, status: res.status, ok: res.ok, meta: parsed };
      } catch (err) {
        return { slot: t.slot, pixel_id: t.id, status: 0, ok: false, error: String(err) };
      }
    })
  );

  // ---- GA4（可选）----
  let ga4 = null;
  if (env.GA4_MEASUREMENT_ID && env.GA4_API_SECRET) {
    const GA4_MAP = {
      PageView: 'page_view',
      ViewContent: 'view_item',
      AddToCart: 'add_to_cart',
      InitiateCheckout: 'begin_checkout',
      Purchase: 'purchase',
    };
    const gaClientId =
      pick(body.client_id, ud.external_id, userData.fbp) ||
      `${Date.now()}.${Math.floor(Math.random() * 1e9)}`;
    try {
      const res = await fetch(
        `https://www.google-analytics.com/mp/collect?measurement_id=${env.GA4_MEASUREMENT_ID}&api_secret=${env.GA4_API_SECRET}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_id: gaClientId,
            events: [
              {
                name: GA4_MAP[eventName] || String(eventName).toLowerCase(),
                params: eventPayload.custom_data,
              },
            ],
          }),
        }
      );
      ga4 = { status: res.status, ok: res.ok };
    } catch (err) {
      ga4 = { status: 0, ok: false, error: String(err) };
    }
  }

  const okCount = results.filter((r) => r.ok).length;

  return reply({
    ok: okCount > 0,
    received: okCount,
    total: results.length,
    event_name: eventPayload.event_name,
    event_id: eventPayload.event_id,
    pixels: results,
    ga4,
  });
}
