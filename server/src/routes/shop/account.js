// Аккаунт покупателя: вход и регистрация, профиль, избранное, корзина, «сообщить о поступлении»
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
const { parseLines } = require('./catalog');

const r = express.Router();
r.get('/me', customerAuth(), ah(async (req, res) => {
  const c = await prisma.customer.findUnique({ where: { id: req.customer.cid }, omit: { passwordHash: false } });
  if (!c) throw new HttpError(401, 'Войдите заново');
  const { passwordHash, ...rest } = c;
  res.json({ ...rest, hasPassword: Boolean(passwordHash) });
}));

// история бонусных баллов
r.get('/me/bonus', customerAuth(), ah(async (req, res) => {
  const [c, tx] = await Promise.all([
    prisma.customer.findUnique({ where: { id: req.customer.cid }, select: { bonusBalance: true } }),
    prisma.bonusTx.findMany({ where: { customerId: req.customer.cid }, orderBy: { id: 'desc' }, take: 50, select: { id: true, amount: true, kind: true, note: true, createdAt: true } }),
  ]);
  res.json({ balance: c?.bonusBalance || 0, history: tx });
}));

// ---------- избранное ----------
// избранное: только товары, которые сейчас есть на сайте; скрытые, архивные и удалённые убираем
async function liveFavorites(cid) {
  const fav = await prisma.favorite.findMany({ where: { customerId: cid }, orderBy: { id: 'desc' }, select: { productId: true, product: { select: { active: true, showInShop: true, parentId: true } } } });
  const dead = fav.filter((f) => !f.product || !f.product.active || !f.product.showInShop || f.product.parentId).map((f) => f.productId);
  if (dead.length) await prisma.favorite.deleteMany({ where: { customerId: cid, productId: { in: dead } } });
  return fav.filter((f) => !dead.includes(f.productId)).map((f) => f.productId);
}
r.get('/favorites', customerAuth(), ah(async (req, res) => res.json({ ids: await liveFavorites(req.customer.cid) })));
r.post('/favorites/sync', customerAuth(), ah(async (req, res) => {
  const ids = [...new Set((req.body.ids || []).map(Number).filter(Number.isInteger))].slice(0, 300);
  const ok = await prisma.product.findMany({ where: { id: { in: ids }, parentId: null, active: true, showInShop: true }, select: { id: true } });
  for (const { id } of ok) await prisma.favorite.upsert({ where: { customerId_productId: { customerId: req.customer.cid, productId: id } }, update: {}, create: { customerId: req.customer.cid, productId: id } });
  res.json({ ids: await liveFavorites(req.customer.cid) });
}));
r.post('/favorites/:id', customerAuth(), ah(async (req, res) => {
  const p = await prisma.product.findFirst({ where: { id: Number(req.params.id), parentId: null } });
  if (!p) throw new HttpError(404, 'Товар не найден');
  await prisma.favorite.upsert({ where: { customerId_productId: { customerId: req.customer.cid, productId: p.id } }, update: {}, create: { customerId: req.customer.cid, productId: p.id } });
  res.json({ ok: true });
}));
r.delete('/favorites/:id', customerAuth(), ah(async (req, res) => {
  await prisma.favorite.deleteMany({ where: { customerId: req.customer.cid, productId: Number(req.params.id) } });
  res.json({ ok: true });
}));

// ---------- корзина вошедшего покупателя (для напоминания о брошенной корзине) ----------
r.post('/cart', customerAuth(), ah(async (req, res) => {
  const items = parseLines(req.body.items).slice(0, 100);
  await prisma.customer.update({ where: { id: req.customer.cid }, data: items.length ? { cart: JSON.stringify(items), cartUpdatedAt: new Date(), cartReminded: 0 } : { cart: null, cartReminded: 0 } });
  res.json({ ok: true });
}));

// ---------- «Сообщить о поступлении» ----------
r.get('/waitlist', customerAuth(), ah(async (req, res) => {
  const list = await prisma.stockSubscription.findMany({ where: { customerId: req.customer.cid, notifiedAt: null }, select: { productId: true } });
  res.json(list.map((x) => x.productId));
}));
r.post('/waitlist/:id', customerAuth(), ah(async (req, res) => {
  const p = await prisma.product.findFirst({ where: { id: Number(req.params.id), active: true, hasVariants: false } });
  if (!p) throw new HttpError(404, 'Товар не найден');
  await prisma.stockSubscription.upsert({ where: { customerId_productId: { customerId: req.customer.cid, productId: p.id } }, update: { notifiedAt: null, createdAt: new Date() }, create: { customerId: req.customer.cid, productId: p.id } });
  res.json({ ok: true });
}));
r.delete('/waitlist/:id', customerAuth(), ah(async (req, res) => {
  await prisma.stockSubscription.deleteMany({ where: { customerId: req.customer.cid, productId: Number(req.params.id) } });
  res.json({ ok: true });
}));

r.post('/auth/email/request-code', ah(async (req, res) => {
  if (!captcha.check(req)) return res.status(428).json({ error: 'Подтвердите, что вы не робот', captcha: true });
  const s = await getShopSettings();
  if (!emailReady(s)) throw new HttpError(503, 'Вход по email недоступен: настройте почту в разделе «Почта и рассылки»');
  const email = normEmail(req.body.email);
  const ip = ipOf(req);
  await emailCodeLimits(email, ip);
  let sentCode = '';
  try { sentCode = await sendEmailCode(s, null, email, ip); }
  catch (e) { throw new HttpError(503, 'Не удалось отправить письмо. Проверьте настройки почты в разделе «Почта и рассылки».'); }
  // тестовый стенд может получить код ответом (только при SHOP_TEST_EMAIL_CODE=1)
  res.json({ ok: true, email, ...(process.env.SHOP_TEST_EMAIL_CODE === '1' ? { testCode: sentCode } : {}) });
}));

r.post('/auth/email/verify', ah(async (req, res) => {
  const email = normEmail(req.body.email);
  const code = String(req.body.code || '').replace(/\D/g, '');
  // только коды для входа (коды подтверждения email из профиля сюда не подходят)
  const rec = await prisma.emailCode.findFirst({ where: { email, used: false, customerId: null }, orderBy: { id: 'desc' } });
  if (!rec || rec.expiresAt < new Date()) throw new HttpError(400, 'Код устарел. Запросите новый.');
  if (rec.attempts >= 5) throw new HttpError(429, 'Слишком много неверных попыток. Запросите новый код.');
  await emailFailsLimit(email);
  if (rec.codeHash !== hashEmail(email, code)) {
    await prisma.emailCode.update({ where: { id: rec.id }, data: { attempts: { increment: 1 } } });
    throw new HttpError(400, 'Неверный код');
  }
  // входим ТОЛЬКО в аккаунт, где этот email подтверждён. Неподтверждённый адрес мог вписать в профиль кто угодно:
  // если пускать в такой аккаунт, владелец почты попадёт в чужой аккаунт, а его заказы увидит тот, кто адрес вписал.
  let customer = await prisma.customer.findFirst({ where: { email, emailVerifiedAt: { not: null } }, orderBy: { id: 'asc' } });
  // аккаунт зарегистрирован с паролем, но почта не подтверждена: код пришёл владельцу почты — аккаунт его.
  // Пароль сбрасываем (его мог задать кто угодно), прежние входы перестают действовать.
  const reg = customer ? null : await prisma.customer.findFirst({ where: { email, emailVerifiedAt: null, passwordHash: { not: null } }, orderBy: { id: 'asc' } });
  // согласие проверяем ДО «сжигания» кода, иначе он сгорит и человек не сможет повторить (при регистрации согласие уже дано)
  if (!customer && !reg && !req.body.consent) throw new HttpError(400, 'Подтвердите согласие на обработку персональных данных');
  await prisma.emailCode.update({ where: { id: rec.id }, data: { used: true } });
  let passwordReset = false;
  if (!customer) {
    if (reg) {
      await prisma.customer.updateMany({ where: { email, emailVerifiedAt: null, id: { not: reg.id } }, data: { email: null } });
      customer = await prisma.customer.update({ where: { id: reg.id }, data: { emailVerifiedAt: new Date(), passwordHash: null, passwordChangedAt: new Date(), lastLogin: new Date() } });
      passwordReset = true;
    }
  }
  if (customer && !passwordReset) {
    customer = await prisma.customer.update({ where: { id: customer.id }, data: { lastLogin: new Date() } });
  } else if (!customer) {
    // адрес подтвердил его владелец — снимаем его с аккаунтов, где он был вписан без подтверждения
    await prisma.customer.updateMany({ where: { email, emailVerifiedAt: null }, data: { email: null } });
    // регистрация по email: телефон не нужен до оформления заказа
    customer = await prisma.customer.create({ data: { email, emailVerifiedAt: new Date(), name: str(req.body.name), consentAt: new Date(), lastLogin: new Date() } });
  }
  const hasPassword = Boolean(await prisma.customer.count({ where: { id: customer.id, passwordHash: { not: null } } }));
  res.json({ token: customerToken(customer), customer: { ...customer, hasPassword }, passwordReset });
}));

// ---------- регистрация и вход по паролю (почту можно подтвердить потом) ----------
const loginFails = limiter(15 * 60e3);
const checkPassword = (p) => {
  const v = String(p || '');
  if (v.length < 8) throw new HttpError(400, 'Пароль — не короче 8 символов');
  if (v.length > 100) throw new HttpError(400, 'Слишком длинный пароль');
  return v;
};

r.post('/auth/register', ah(async (req, res) => {
  if (!captcha.check(req)) return res.status(428).json({ error: 'Подтвердите, что вы не робот', captcha: true });
  const email = normEmail(req.body.email);
  const password = checkPassword(req.body.password);
  if (!req.body.consent) throw new HttpError(400, 'Подтвердите согласие на обработку персональных данных');
  const taken = await prisma.customer.findFirst({ where: { email, OR: [{ emailVerifiedAt: { not: null } }, { passwordHash: { not: null } }] } });
  if (taken) throw new HttpError(400, 'Этот email уже зарегистрирован — войдите по паролю или по коду из письма');
  // адрес, вписанный в чужой профиль без подтверждения, — не довод: снимаем его
  await prisma.customer.updateMany({ where: { email, emailVerifiedAt: null }, data: { email: null } });
  const customer = await prisma.customer.create({ data: { email, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date(), name: str(req.body.name), consentAt: new Date(), lastLogin: new Date() } });
  // письмо с кодом подтверждения — по возможности; если почта не дошла, кабинет всё равно работает
  let verifySent = false;
  try {
    const s = await getShopSettings();
    if (emailReady(s)) { await emailCodeLimits(email, ipOf(req), false); await sendEmailCode(s, { id: customer.id }, email, ipOf(req)); verifySent = true; }
  } catch (e) { console.warn('регистрация: письмо подтверждения не отправлено:', e.message); }
  res.status(201).json({ token: customerToken(customer), customer: { ...customer, hasPassword: true }, verifySent });
}));

r.post('/auth/login', ah(async (req, res) => {
  const email = normEmail(req.body.email);
  const ip = ipOf(req); const kE = 'e:' + email; const kI = 'i:' + ip;
  if (loginFails.count(kE) >= 10 || loginFails.count(kI) >= 30) throw new HttpError(429, 'Слишком много неудачных попыток. Попробуйте через 15 минут или войдите по коду из письма.');
  if (Math.max(loginFails.count(kE), loginFails.count(kI)) >= 3 && !captcha.check(req)) return res.status(428).json({ error: 'Подтвердите, что вы не робот', captcha: true });
  const c = await prisma.customer.findFirst({ where: { email, passwordHash: { not: null } }, omit: { passwordHash: false }, orderBy: { id: 'asc' } });
  if (!c || !(await bcrypt.compare(String(req.body.password || ''), c.passwordHash))) {
    loginFails.hit(kE); loginFails.hit(kI);
    throw new HttpError(400, c || !(await prisma.customer.count({ where: { email } })) ? 'Неверный email или пароль' : 'У этого аккаунта нет пароля — войдите по коду из письма');
  }
  loginFails.reset(kE);
  const { passwordHash, ...customer } = await prisma.customer.update({ where: { id: c.id }, data: { lastLogin: new Date() }, omit: { passwordHash: false } });
  res.json({ token: customerToken(customer), customer: { ...customer, hasPassword: true } });
}));

// задать или сменить пароль в профиле; выдаёт новый вход (прежние на других устройствах перестают действовать)
r.put('/me/password', customerAuth(), ah(async (req, res) => {
  const c = await prisma.customer.findUnique({ where: { id: req.customer.cid }, omit: { passwordHash: false } });
  if (!c) throw new HttpError(401, 'Войдите заново');
  const password = checkPassword(req.body.password);
  if (c.passwordHash && !(await bcrypt.compare(String(req.body.current || ''), c.passwordHash))) throw new HttpError(400, 'Текущий пароль указан неверно');
  const changedAt = new Date();
  const { passwordHash, ...customer } = await prisma.customer.update({ where: { id: c.id }, data: { passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: changedAt }, omit: { passwordHash: false } });
  res.json({ token: customerToken(customer), customer: { ...customer, hasPassword: true } });
}));

// Профиль: расширенные поля
r.put('/me', customerAuth(), ah(async (req, res) => {
  const id = req.customer.cid;
  const cur = await prisma.customer.findUnique({ where: { id } });
  if (!cur) throw new HttpError(401, 'Войдите заново');
  const data = { name: str(req.body.name), address: str(req.body.address) };
  if (req.body.marketingPush !== undefined) {
    // галочка «Согласен получать рекламу»: включение = согласие (с датой), выключение = отзыв согласия
    data.marketingPush = Boolean(req.body.marketingPush);
    data.marketingConsentAt = data.marketingPush ? (cur.marketingConsentAt || new Date()) : null;
  }
  // телефон — контакт для доставки; вход по нему больше не идёт
  if (req.body.phone !== undefined) {
    const raw = String(req.body.phone || '').trim();
    if (raw === '') data.phone = null;
    else {
      const phone = normPhone(raw);
      const busy = await prisma.customer.findUnique({ where: { phone } });
      if (busy && busy.id !== id) throw new HttpError(400, 'Этот номер уже используется другим аккаунтом');
      data.phone = phone;
    }
  }
  if (req.body.email !== undefined) {
    const raw = String(req.body.email || '').trim();
    if (raw === '') { data.email = null; data.emailVerifiedAt = null; }
    else {
      const email = normEmail(raw);
      if (email !== cur.email) {
        const busy = await prisma.customer.findFirst({ where: { email, id: { not: id }, emailVerifiedAt: { not: null } } });
        if (busy) throw new HttpError(400, 'Этот email уже привязан к другому аккаунту');
        data.email = email; data.emailVerifiedAt = null;
      }
    }
  }
  const updated = await prisma.customer.update({ where: { id }, data });
  // держим телефон в открытой переписке в актуальном виде
  if (data.phone !== undefined) await prisma.conversation.updateMany({ where: { customerId: id, status: 'open' }, data: { phone: data.phone } }).catch(() => {});
  res.json(updated);
}));

// Фото профиля
r.post('/me/avatar', customerAuth(), avatarUpload.upload, ah(async (req, res) => {
  const file = avatarUpload.uploaded(req);
  if (!file) throw new HttpError(400, 'Выберите фото (JPG, PNG или WEBP до 3 МБ)');
  const cur = await prisma.customer.findUnique({ where: { id: req.customer.cid } });
  if (!cur) throw new HttpError(401, 'Войдите заново');
  avatarUpload.removeOld(cur.avatar);
  res.json(await prisma.customer.update({ where: { id: cur.id }, data: { avatar: file } }));
}));
r.delete('/me/avatar', customerAuth(), ah(async (req, res) => {
  const cur = await prisma.customer.findUnique({ where: { id: req.customer.cid } });
  if (!cur) throw new HttpError(401, 'Войдите заново');
  avatarUpload.removeOld(cur.avatar);
  res.json(await prisma.customer.update({ where: { id: cur.id }, data: { avatar: null } }));
}));

// Подтверждение email (код на новый адрес)
r.post('/me/email/request-code', customerAuth(), ah(async (req, res) => {
  const s = await getShopSettings();
  if (!emailReady(s)) throw new HttpError(503, 'Почта не настроена — напишите нам');
  const email = normEmail(req.body.email);
  const busy = await prisma.customer.findFirst({ where: { email, id: { not: req.customer.cid }, emailVerifiedAt: { not: null } } });
  if (busy) throw new HttpError(400, 'Этот email уже привязан к другому аккаунту');
  await prisma.customer.update({ where: { id: req.customer.cid }, data: { email } });
  const ip = ipOf(req);
  await emailCodeLimits(email, ip);
  let testCode = '';
  try { testCode = await sendEmailCode(s, { id: req.customer.cid }, email, ip); }
  catch (e) { throw new HttpError(503, 'Не удалось отправить письмо. Проверьте настройки почты в разделе «Почта и рассылки».'); }
  res.json({ ok: true, email, channel: 'email', ...(process.env.SHOP_TEST_EMAIL_CODE === '1' ? { testCode } : {}) });
}));
r.post('/me/email/verify', customerAuth(), ah(async (req, res) => {
  const s = await getShopSettings();
  if (!emailReady(s)) throw new HttpError(503, 'Почта не настроена — напишите нам');
  const email = normEmail(req.body.email);
  const code = String(req.body.code || '').replace(/\D/g, '');
  // только код, выписанный этому клиенту в профиле (не код для входа и не чужой)
  const rec = await prisma.emailCode.findFirst({ where: { email, used: false, customerId: req.customer.cid }, orderBy: { id: 'desc' } });
  if (!rec || rec.expiresAt < new Date()) throw new HttpError(400, 'Код устарел. Запросите новый.');
  if (rec.attempts >= 5) throw new HttpError(429, 'Слишком много неверных попыток');
  await emailFailsLimit(email);
  if (rec.codeHash !== hashEmail(email, code)) {
    await prisma.emailCode.update({ where: { id: rec.id }, data: { attempts: { increment: 1 } } });
    throw new HttpError(400, 'Неверный код');
  }
  // пока шёл код, адрес мог подтвердить другой аккаунт
  const busy = await prisma.customer.findFirst({ where: { email, id: { not: req.customer.cid }, emailVerifiedAt: { not: null } } });
  if (busy) throw new HttpError(400, 'Этот email уже привязан к другому аккаунту');
  await prisma.emailCode.update({ where: { id: rec.id }, data: { used: true } });
  await prisma.customer.updateMany({ where: { email, id: { not: req.customer.cid }, emailVerifiedAt: null }, data: { email: null } });
  res.json(await prisma.customer.update({ where: { id: req.customer.cid }, data: { email, emailVerifiedAt: new Date() } }));
}));

// История переписки (для профиля): листание назад

module.exports = { router: r };
