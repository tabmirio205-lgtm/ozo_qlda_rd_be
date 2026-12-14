// Watcher: quét các BASE "Cập nhật thông tin sản phẩm" trong 1 folder Lark Drive.
// Dòng nào TÍCH "Gửi thông báo" mà CHƯA gửi -> gửi tin vào nhóm Lark, rồi tick cột
// "Đã gửi" để chống trùng. Tự nhận mọi Base trong folder (kể cả Base thêm sau),
// nhận diện CỘT THEO KIỂU nên tên cột khác nhau giữa các Base vẫn chạy.
//
// Kiểu field Bitable: 1=text, 2=number, 3=single-select, 4=multi-select,
// 5=datetime, 7=checkbox, 17=attachment, 11/23=user, ...
const crypto = require('node:crypto');
const { getTenantAccessToken, sendText, isLarkConfigured } = require('./lark/larkClient');
const {
  larkDomain,
  productNotifyEnabled,
  productNotifyFolderToken,
  productNotifyChatId,
  productNotifyWebhook,
  productNotifyWebhookSecret,
} = require('../config/env');

// Chữ ký cho Custom Bot webhook (nếu bật "ký / signature"): HMAC-SHA256 với key =
// `${timestamp}\n${secret}`, dữ liệu rỗng, rồi base64.
function webhookSign(secret, timestamp) {
  const key = `${timestamp}\n${secret}`;
  return crypto.createHmac('sha256', key).update(Buffer.alloc(0)).digest('base64');
}

async function sendViaWebhook(text) {
  const body = { msg_type: 'text', content: { text } };
  if (productNotifyWebhookSecret) {
    const ts = Math.floor(Date.now() / 1000).toString();
    body.timestamp = ts;
    body.sign = webhookSign(productNotifyWebhookSecret, ts);
  }
  const res = await fetch(productNotifyWebhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
  const d = await res.json().catch(() => ({}));
  const ok = d.code === 0 || d.StatusCode === 0;
  if (!ok) console.error('[product-notify] webhook lỗi:', JSON.stringify(d).slice(0, 200));
  return { code: ok ? 0 : (d.code ?? d.StatusCode ?? -1), msg: d.msg || d.StatusMessage || '' };
}

// Gửi tin: ưu tiên Custom Bot webhook (vượt hạn chế nhóm), nếu không có thì gửi
// bằng bot app theo chat_id.
async function sendToTarget(chatId, text) {
  if (productNotifyWebhook) return sendViaWebhook(text);
  return sendText(chatId, text);
}

const DOMAIN = (larkDomain || 'https://open.larksuite.com').replace(/\/+$/, '');
const norm = (s) => String(s || '').toLowerCase().trim();

async function api(path, token, opts = {}) {
  const res = await fetch(DOMAIN + path, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
      ...(opts.headers || {}),
    },
  });
  return res.json();
}

// Liệt kê các Bitable trong folder (phân trang).
async function listBases(token, folder) {
  const out = [];
  let pageToken = '';
  for (;;) {
    const d = await api(
      `/open-apis/drive/v1/files?folder_token=${folder}&page_size=200${pageToken ? `&page_token=${pageToken}` : ''}`,
      token,
    );
    if (d.code !== 0) throw new Error(`list folder lỗi: ${d.code} ${d.msg}`);
    for (const f of d.data?.files || []) {
      if (f.type === 'bitable') out.push({ token: f.token, name: f.name });
    }
    if (d.data?.has_more && d.data?.next_page_token) pageToken = d.data.next_page_token;
    else break;
  }
  return out;
}

async function listTables(token, appToken) {
  const d = await api(`/open-apis/bitable/v1/apps/${appToken}/tables?page_size=100`, token);
  return d.code === 0 ? d.data?.items || [] : [];
}

async function listFields(token, appToken, tableId) {
  const d = await api(
    `/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields?page_size=200`,
    token,
  );
  return d.code === 0 ? d.data?.items || [] : [];
}

async function listRecords(token, appToken, tableId) {
  const out = [];
  let pt = '';
  for (;;) {
    const d = await api(
      `/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records?page_size=200${pt ? `&page_token=${pt}` : ''}`,
      token,
    );
    if (d.code !== 0) break;
    out.push(...(d.data?.items || []));
    if (d.data?.has_more && d.data?.page_token) pt = d.data.page_token;
    else break;
  }
  return out;
}

async function createCheckboxField(token, appToken, tableId, name) {
  return api(`/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields`, token, {
    method: 'POST',
    body: JSON.stringify({ field_name: name, type: 7 }),
  });
}

async function updateRecord(token, appToken, tableId, recordId, fields) {
  return api(
    `/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`,
    token,
    { method: 'PUT', body: JSON.stringify({ fields }) },
  );
}

const SENT_FIELD_NAME = 'Đã gửi';

// Nhận diện cột theo TÊN (ưu tiên) rồi KIỂU (fallback).
function detectFields(fields) {
  const byName = (kw) => fields.find((f) => norm(f.field_name).includes(kw));
  const byType = (t) => fields.find((f) => f.type === t);
  const trigger =
    fields.find((f) => f.type === 7 && norm(f.field_name).includes('thông báo')) ||
    fields.find((f) => f.type === 7 && norm(f.field_name).includes('gửi') && norm(f.field_name) !== norm(SENT_FIELD_NAME));
  const sent = fields.find((f) => f.type === 7 && norm(f.field_name) === norm(SENT_FIELD_NAME));
  const date = byName('ngày') || byType(5);
  const dept = byName('bộ phận') || byType(3);
  const content =
    byName('nội dung') ||
    fields.find((f) => f.type === 1 && !norm(f.field_name).includes('version') && !norm(f.field_name).includes('phiên bản'));
  const version = byName('version') || byName('phiên bản');
  const img = byName('ảnh') || byType(17);
  return { trigger, sent, date, dept, content, version, img };
}

// Giá trị field -> text hiển thị.
function fieldText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v))
    return v
      .map((x) => (x == null ? '' : typeof x === 'string' ? x : x.text ?? x.name ?? ''))
      .join('');
  if (typeof v === 'object') return v.text ?? v.name ?? '';
  return String(v);
}

function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

// Gọn + lịch sự: tên sản phẩm, rồi nhãn "Nội dung cập nhật:".
function buildMessage(baseName, det, f) {
  const content = det.content ? fieldText(f[det.content.field_name]).trim() : '';
  const lines = [`📢 Cập nhật sản phẩm: ${baseName}`, ''];
  lines.push(`📝 Nội dung cập nhật: ${content || '(chưa có nội dung)'}`);
  return lines.join('\n');
}

// Xử lý 1 Base: trả { sent, candidates } (candidates = số dòng đủ điều kiện gửi).
async function processBase(token, base, chatId, { dryRun = false } = {}) {
  let sent = 0;
  let candidates = 0;
  const tables = await listTables(token, base.token);
  for (const tb of tables) {
    const fields = await listFields(token, base.token, tb.table_id);
    let det = detectFields(fields);
    if (!det.trigger) continue; // Base không có cột "Gửi thông báo" -> bỏ

    const records = await listRecords(token, base.token, tb.table_id);
    const toSend = records.filter((rec) => {
      const f = rec.fields || {};
      const triggered = f[det.trigger.field_name] === true;
      const already = det.sent && f[det.sent.field_name] === true;
      return triggered && !already;
    });
    candidates += toSend.length;
    if (dryRun || toSend.length === 0) continue;

    // Chưa có cột "Đã gửi" -> tạo (để chống trùng). Tạo lỗi thì bỏ Base để tránh spam.
    if (!det.sent) {
      const r = await createCheckboxField(token, base.token, tb.table_id, SENT_FIELD_NAME);
      if (r.code === 0 && r.data?.field) det.sent = r.data.field;
      else {
        console.error(`[product-notify] ${base.name}: không tạo được cột "Đã gửi":`, r.code, r.msg);
        continue;
      }
    }

    for (const rec of toSend) {
      const text = buildMessage(base.name, det, rec.fields || {});
      const r = await sendToTarget(chatId, text);
      if (r && r.code === 0) {
        await updateRecord(token, base.token, tb.table_id, rec.record_id, {
          [det.sent.field_name]: true,
        });
        sent++;
      } else {
        console.error(`[product-notify] ${base.name}: gửi lỗi`, r?.code, r?.msg);
      }
    }
  }
  return { sent, candidates };
}

// Quét toàn bộ folder. dryRun=true -> chỉ đếm, không gửi/không sửa Base.
async function runProductBaseNotifier({ dryRun = false } = {}) {
  if (
    !productNotifyEnabled ||
    !isLarkConfigured ||
    !productNotifyFolderToken ||
    (!productNotifyChatId && !productNotifyWebhook)
  ) {
    return { ok: false, reason: 'disabled' };
  }
  const token = await getTenantAccessToken();
  const bases = await listBases(token, productNotifyFolderToken);
  let sent = 0;
  let candidates = 0;
  const detail = [];
  for (const b of bases) {
    try {
      const r = await processBase(token, b, productNotifyChatId, { dryRun });
      sent += r.sent;
      candidates += r.candidates;
      if (r.candidates) detail.push({ base: b.name, candidates: r.candidates, sent: r.sent });
    } catch (e) {
      console.error('[product-notify]', b.name, e.message);
    }
  }
  return { ok: true, dryRun, bases: bases.length, candidates, sent, detail };
}

module.exports = { runProductBaseNotifier };
