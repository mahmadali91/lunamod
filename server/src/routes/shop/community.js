// Отзывы, чат с магазином, push, учёт посещений
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const prisma = require('../../db');
const captcha = require('../../captcha');
const { ah, HttpError, nextNumber, num, str, like, articleOf, idOfArticle, fillImages, clientIp, limiter } = require('../../util');
const { getShopSettings, tbankReady } = require('../../shop/settings');
const tbank = require('../../shop/tbank');
const delivery = require('../../shop/delivery');
const legal = require('../../shop/legal');
const { notifyAdmins, getVapid, pushEndpointOk } = require('../../notify');
const chat = require('../../chat');
const { SECRET, round, normPhone, hashCode, ipOf, customerAuth, customerToken, avatarUpload, mail, hashEmail, normEmail, emailReady, emailCodeLimits, emailFailsLimit, sendEmailCode } = require('./common');

const r = express.Router();
// ---------- отзывы ----------
const reviewUpload = (() => {
  const multer = require('multer');
  const dir = require('path').join(require('../../paths').UPLOAD_DIR, 'reviews');
  require('fs').mkdirSync(dir, { recursive: true });
  const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic' };
  return multer({
    storage: multer.diskStorage({ destination: dir, filename: (q, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + EXT[f.mimetype]) }),
    limits: { fileSize: 10 * 1024 * 1024, files: 5 },
    fileFilter: (q, f, cb) => cb(null, Boolean(EXT[f.mimetype])),
  }).array('photos', 5);
})();
const shortName = (n) => { const [a, b] = String(n || 'Покупатель').trim().split(/\s+/); return b ? `${a} ${b[0]}.` : a; };

async function reviewSummary(productId) {
  const list = await prisma.review.findMany({ where: { productId, status: 'published' }, include: { customer: { select: { name: true } } }, orderBy: { id: 'desc' } });
  const fit = { small: 0, ok: 0, large: 0 };
  list.forEach((x) => { if (fit[x.fit] !== undefined) fit[x.fit] += 1; });
  return {
    count: list.length, avg: list.length ? Math.round((list.reduce((a, x) => a + x.rating, 0) / list.length) * 10) / 10 : null, fit,
    items: list.slice(0, 30).map((x) => ({ id: x.id, name: shortName(x.customer.name), rating: x.rating, fit: x.fit, size: x.size, text: x.text, photos: JSON.parse(x.photos || '[]'), purchased: x.purchased, reply: x.reply, createdAt: x.createdAt })),
  };
}

r.post('/products/:id/reviews', customerAuth(), reviewUpload, ah(async (req, res) => {
  const s = await getShopSettings();
  const photos = (req.files || []).map((f) => '/uploads/reviews/' + f.filename);
  try {
    if (s.reviewsEnabled !== '1') throw new HttpError(403, 'Отзывы отключены');
    const p = await prisma.product.findFirst({ where: { id: Number(req.params.id), parentId: null, active: true }, include: { variants: { select: { id: true } } } });
    if (!p) throw new HttpError(404, 'Товар не найден');
    const rating = Math.round(num(req.body.rating));
    if (rating < 1 || rating > 5) throw new HttpError(400, 'Поставьте оценку от 1 до 5');
    const text = str(req.body.text)?.slice(0, 3000) || null;
    if (await prisma.review.count({ where: { productId: p.id, customerId: req.customer.cid } })) throw new HttpError(400, 'Вы уже оставили отзыв на этот товар');
    const purchased = (await prisma.orderItem.count({ where: { productId: { in: [p.id, ...p.variants.map((v) => v.id)] }, order: { customerId: req.customer.cid, status: 'completed' } } })) > 0;
    const review = await prisma.review.create({ data: { productId: p.id, customerId: req.customer.cid, rating, text, purchased,
      fit: ['small', 'ok', 'large'].includes(req.body.fit) ? req.body.fit : null, size: str(req.body.size)?.slice(0, 20) || null, photos: JSON.stringify(photos) } });
    notifyAdmins({ title: `Новый отзыв: ${'★'.repeat(rating)}`, body: `${p.name}${text ? ' — ' + text.slice(0, 120) : ''}`, url: '/admin/reviews', tag: 'review' });
    res.status(201).json({ id: review.id, status: review.status });
  } catch (e) {
    photos.forEach((f) => require('fs').unlink(require('path').join(require('../../paths').UPLOAD_DIR, f.replace('/uploads/', '')), () => {}));
    throw e;
  }
}));

// ---------- чат с магазином ----------
// Только для вошедших покупателей: переписка привязана к аккаунту и видна на любом устройстве
async function myConversation(req, create) {
  const cid = req.customer.cid;
  let c = await prisma.conversation.findFirst({ where: { customerId: cid }, orderBy: { id: 'asc' } });
  if (!c && create) {
    const cust = await prisma.customer.findUnique({ where: { id: cid } });
    c = await prisma.conversation.create({ data: { visitorKey: 'cust-' + cid, customerId: cid, phone: cust.phone, name: cust.name } });
  }
  return c;
}

r.get('/chat', customerAuth(), ah(async (req, res) => {
  const c = await myConversation(req, false);
  if (!c) return res.json({ conversation: null, messages: [], cooldown: 0 });
  const after = Number(req.query.after) || 0;
  const messages = await prisma.chatMessage.findMany({ where: { conversationId: c.id, id: { gt: after } }, orderBy: { id: 'asc' }, take: 300, select: { id: true, sender: true, text: true, image: true, audio: true, duration: true, createdAt: true } });
  res.json({ conversation: { id: c.id, unread: c.unreadCustomer }, messages, cooldown: await chat.cooldownLeft(c.id) });
}));

r.post('/chat', customerAuth(), chat.upload, ah(async (req, res) => {
  const s = await getShopSettings();
  const files = chat.attachments(req);
  const cleanup = () => [files.image, files.audio].filter(Boolean).forEach((f) => require('fs').unlink(require('path').join(require('../../paths').UPLOAD_DIR, f.replace('/uploads/', '')), () => {}));
  if (s.chatEnabled !== '1') { cleanup(); throw new HttpError(403, 'Чат отключён'); }
  const c = await myConversation(req, true);
  const wait = await chat.cooldownLeft(c.id);
  if (wait > 0) { cleanup(); return res.status(429).json({ error: `Подождите ${wait} с перед следующим сообщением`, retryAfter: wait }); }
  const msg = await chat.addMessage(c.id, { sender: 'customer', text: req.body.text, ...files });
  notifyAdmins({ title: `Сообщение в чате: ${c.name || (c.phone ? '+' + c.phone : 'клиент без телефона')}`, body: msg.text || (msg.audio ? `🎤 Голосовое сообщение, ${msg.duration} с` : '📷 Фото'), url: `/admin/chats?c=${c.id}`, tag: 'chat-' + c.id });
  res.status(201).json({ ...msg, cooldown: await chat.nextCooldown(c.id) });
}));

r.post('/chat/read', customerAuth(), ah(async (req, res) => {
  await prisma.conversation.updateMany({ where: { customerId: req.customer.cid }, data: { unreadCustomer: 0 } });
  res.json({ ok: true });
}));

// Пуш-уведомления покупателю об ответах в чате
r.post('/push/subscribe', customerAuth(), ah(async (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !pushEndpointOk(sub.endpoint)) throw new HttpError(400, 'Неверная подписка');
  await prisma.pushSubscription.deleteMany({ where: { endpoint: sub.endpoint } });
  await prisma.pushSubscription.create({ data: { endpoint: sub.endpoint, keys: JSON.stringify(sub.keys), visitorKey: 'cust-' + req.customer.cid, userAgent: String(req.headers['user-agent'] || '').slice(0, 300) } });
  // подписка на push — для заказов и чата; согласием на рекламу она НЕ считается (38-ФЗ: нужно отдельное согласие — галочка в профиле)
  res.json({ ok: true });
}));

// Устройства, на которых включены пуш-уведомления
r.get('/push/devices', customerAuth(), ah(async (req, res) => {
  const rows = await prisma.pushSubscription.findMany({ where: { visitorKey: 'cust-' + req.customer.cid }, select: { id: true, userAgent: true, createdAt: true } });
  const label = (ua) => {
    const u = String(ua || '');
    const device = /iphone|ipad|ipod/i.test(u) ? 'iPhone/iPad' : /android/i.test(u) ? 'Android' : /macintosh|mac os/i.test(u) ? 'Mac' : /windows/i.test(u) ? 'Windows' : /linux/i.test(u) ? 'Linux' : 'Устройство';
    const browser = /edg\//i.test(u) ? 'Edge' : /yandex/i.test(u) ? 'Яндекс' : /firefox/i.test(u) ? 'Firefox' : /chrome/i.test(u) ? 'Chrome' : /safari/i.test(u) ? 'Safari' : 'браузер';
    return device + ' · ' + browser;
  };
  res.json({ total: rows.length, devices: rows.map((x) => ({ id: x.id, label: label(x.userAgent), createdAt: x.createdAt })) });
}));

// Отписка браузера от пуш-уведомлений
r.delete('/push/subscribe', customerAuth(), ah(async (req, res) => {
  const endpoint = String(req.body?.endpoint || '').trim();
  if (endpoint) await prisma.pushSubscription.deleteMany({ where: { endpoint, visitorKey: 'cust-' + req.customer.cid } });
  else await prisma.pushSubscription.deleteMany({ where: { visitorKey: 'cust-' + req.customer.cid } });
  res.json({ ok: true });
}));

r.get('/chat/history', customerAuth(), ah(async (req, res) => {
  const before = Number(req.query.before) || 0;
  const conv = await prisma.conversation.findFirst({ where: { customerId: req.customer.cid } });
  if (!conv) return res.json({ messages: [], hasMore: false });
  const where = { conversationId: conv.id, ...(before ? { id: { lt: before } } : {}) };
  const rows = await prisma.chatMessage.findMany({ where, orderBy: { id: 'desc' }, take: 50, select: { id: true, sender: true, text: true, image: true, audio: true, duration: true, createdAt: true } });
  res.json({ messages: rows.reverse(), hasMore: rows.length === 50 });
}));

// ---------- посещения сайта ----------
const trackHits = new Map(); // ip -> { count, reset }
function trackLimit(ip) {
  const now = Date.now();
  const rec = trackHits.get(ip);
  if (!rec || now > rec.reset) { trackHits.set(ip, { count: 1, reset: now + 60e3 }); return; }
  rec.count++;
  if (rec.count > 60) throw new HttpError(429, 'Слишком много событий');
  if (trackHits.size > 5000) trackHits.clear();
}
const visitKey = (v) => { const k = String(v || '').trim(); return /^[A-Za-z0-9_-]{8,64}$/.test(k) ? k : null; };

r.post('/track', customerAuth(false), ah(async (req, res) => {
  const s = await getShopSettings();
  if (s.trackVisits === '0') return res.json({ ok: true, off: true });
  trackLimit(ipOf(req));
  const visitorKey = visitKey(req.body.visitorKey);
  if (!visitorKey) throw new HttpError(400, 'Неверный идентификатор посетителя');
  const cid = req.customer?.cid || null;
  // та же сессия, если активна последние 30 минут
  let sess = null;
  const sid = Number(req.body.sessionId) || 0;
  if (sid) {
    sess = await prisma.visitSession.findFirst({ where: { id: sid, visitorKey, lastSeenAt: { gte: new Date(Date.now() - 30 * 60e3) } } });
  }
  if (!sess) {
    sess = await prisma.visitSession.create({ data: { customerId: cid, visitorKey, referrer: str(req.body.referrer)?.slice(0, 500) || null, ua: String(req.headers['user-agent'] || '').slice(0, 300) } });
    // при входе подтягиваем прошлые анонимные сессии этого браузера (30 дней)
    if (cid) await prisma.visitSession.updateMany({ where: { visitorKey, customerId: null, startedAt: { gte: new Date(Date.now() - 30 * 864e5) } }, data: { customerId: cid } });
  } else {
    await prisma.visitSession.update({ where: { id: sess.id }, data: { lastSeenAt: new Date(), ...(cid && sess.customerId !== cid ? { customerId: cid } : {}) } });
  }
  const events = Array.isArray(req.body.events) ? req.body.events.slice(0, 20) : [];
  const rows = [];
  for (const e of events) {
    const type = ['page', 'product', 'search'].includes(e?.type) ? e.type : null;
    if (!type) continue;
    const productId = Number(e.productId) || null;
    rows.push({ sessionId: sess.id, customerId: cid, type, path: str(e.path)?.slice(0, 500) || null, productId: type === 'product' ? productId : null, query: str(e.query)?.slice(0, 300) || null });
  }
  if (rows.length) await prisma.visitEvent.createMany({ data: rows });
  res.json({ ok: true, sessionId: sess.id });
}));

r.post('/track/beat', customerAuth(false), ah(async (req, res) => {
  const sid = Number(req.body.sessionId) || 0;
  const secs = Math.max(0, Math.min(60, Number(req.body.seconds) || 0));
  if (!sid) return res.json({ ok: true });
  trackLimit(ipOf(req));
  const sess = await prisma.visitSession.findUnique({ where: { id: sid } });
  // время засчитываем только своей сессии (ключ браузера) и не больше, чем прошло с прошлого сигнала
  if (!sess || sess.visitorKey !== visitKey(req.body.visitorKey)) return res.json({ ok: true });
  const elapsed = Math.ceil((Date.now() - sess.lastSeenAt.getTime()) / 1000) + 5;
  await prisma.visitSession.update({ where: { id: sid }, data: { durationSec: sess.durationSec + Math.min(secs, elapsed), lastSeenAt: new Date() } });
  res.json({ ok: true });
}));

// Сводка посещений для профиля клиента
r.get('/me/visits', customerAuth(), ah(async (req, res) => {
  const since = new Date(Date.now() - 30 * 864e5);
  const sessions = await prisma.visitSession.findMany({ where: { customerId: req.customer.cid, startedAt: { gte: since } }, orderBy: { startedAt: 'desc' }, take: 50 });
  const totalSec = sessions.reduce((a, x) => a + x.durationSec, 0);
  const events = await prisma.visitEvent.findMany({ where: { customerId: req.customer.cid, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 500 });
  const searches = [...new Set(events.filter((e) => e.type === 'search' && e.query).map((e) => e.query))].slice(0, 10);
  res.json({ sessions: sessions.length, totalSec, recent: sessions.slice(0, 10).map((x) => ({ startedAt: x.startedAt, durationSec: x.durationSec })), searches });
}));

// Отписка от рекламных push-сообщений
r.get('/unsubscribe', ah(async (req, res) => {
  let p;
  try { p = jwt.verify(String(req.query.token || ''), SECRET); } catch { p = null; }
  if (!p || p.purpose !== 'unsub') return res.status(400).send('Ссылка устарела — отключите рассылку в личном кабинете.');
  if (p.ch !== 'push') return res.status(400).send('Эта ссылка больше не действует.');
  await prisma.customer.update({ where: { id: p.cid }, data: { marketingPush: false, marketingConsentAt: null } }).catch(() => {});
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send('<!doctype html><meta charset="utf-8"><title>Отписка</title><body style="font-family:system-ui;padding:40px;text-align:center"><h2>Вы отписались от рассылки</h2><p>Больше не будем присылать рекламные сообщения. Вернуть можно в личном кабинете.</p><a href="/account">В личный кабинет</a></body>');
}));



module.exports = { router: r, reviewSummary };
