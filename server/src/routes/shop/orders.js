// Заказы покупателя и оплата Т-Банк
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
const { cartInfo, parseLines } = require('./catalog');
const { checkPromo, bonusLimit, spendBonus, releaseOrder, reservedMap } = require('../../shop/loyalty');
// ---------- заказы ----------
const orderInclude = { items: { include: { product: { select: { id: true, parentId: true, images: { where: { kind: 'image' }, take: 1, orderBy: { sort: 'asc' }, select: { path: true } }, parent: { select: { images: { where: { kind: 'image' }, take: 1, orderBy: { sort: 'asc' }, select: { path: true } } } } } } } } };
const publicOrder = (o) => ({ ...o, adminNote: undefined, paymentId: undefined,
  items: o.items?.map((i) => ({ ...i, product: i.product && { id: i.product.parentId || i.product.id, images: i.product.images.length ? i.product.images : i.product.parent?.images || [] } })) });

async function startPayment(s, order) {
  const sbp = order.paymentMethod === 'sbp';
  if (tbankReady(s)) {
    // повторная попытка оплаты — новый OrderId для банка (Z-000001-12345), номер заказа тот же
    const p = await tbank.initPayment(s, order, order.paymentId ? Date.now() % 100000 : 0);
    if (sbp) {
      // СБП: ссылка-QR из банка; покупатель сканирует QR или на телефоне сразу открывает приложение банка
      let qr = null;
      try { qr = await tbank.getQr(s, p.PaymentId); } catch (e) { if (!e.sbpUnavailable) throw e; console.warn(e.message); }
      if (qr) {
        await prisma.order.update({ where: { id: order.id }, data: { paymentId: String(p.PaymentId), paymentUrl: qr, paymentStatus: 'pending' } });
        return `/order/${order.id}?sbp=1`;
      }
      // СБП-QR у терминала не включён — отправляем на платёжную страницу банка, чтобы покупатель всё равно мог оплатить
    }
    await prisma.order.update({ where: { id: order.id }, data: { paymentId: String(p.PaymentId), paymentUrl: p.PaymentURL, paymentStatus: 'pending' } });
    return p.PaymentURL;
  }
  if (sbp && s.tbankEnabled === '1' && !tbankReady(s)) {
    const url = `/order/${order.id}?sbp=1`;
    await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'pending', paymentUrl: 'https://qr.nspk.ru/TEST' + order.number } });
    return url;
  }
  if (s.tbankEnabled === '1' && !tbankReady(s)) {
    // тестовая оплата без банка — только в тестовом режиме магазина
    const url = `/order/${order.id}?testpay=1`;
    await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'pending', paymentUrl: url } });
    return url;
  }
  throw new HttpError(503, 'Онлайн-оплата временно недоступна. Выберите оплату при получении.');
}

r.post('/orders', customerAuth(), ah(async (req, res) => {
  const s = await getShopSettings();
  const b = req.body;
  const lines = parseLines(b.items);
  if (!lines.length) throw new HttpError(400, 'Корзина пуста');
  if (lines.length > 100) throw new HttpError(400, 'Слишком много позиций');
  if (await prisma.order.count({ where: { customerId: req.customer.cid, createdAt: { gte: new Date(Date.now() - 3600e3) } } }) >= 5) throw new HttpError(429, 'Слишком много заказов за час. Если нужно больше — напишите нам в чат.');
  if (!b.agree) throw new HttpError(400, 'Подтвердите согласие с условиями продажи и возврата');
  const method = ['tbank', 'sbp'].includes(b.paymentMethod) ? b.paymentMethod : 'cash';
  if (method === 'cash' && s.cashEnabled !== '1') throw new HttpError(400, 'Оплата при получении недоступна');
  if (method === 'sbp' && s.sbpEnabled !== '1') throw new HttpError(400, 'Оплата через СБП недоступна');
  const customer = await prisma.customer.findUnique({ where: { id: req.customer.cid } });
  // телефон обязателен для доставки; у аккаунта, созданного по email, его может не быть
  const orderPhone = normPhone(b.phone || customer.phone);
  if (!customer.phone) {
    const busy = await prisma.customer.findUnique({ where: { phone: orderPhone } });
    if (!busy) await prisma.customer.update({ where: { id: customer.id }, data: { phone: orderPhone } }).catch(() => {});
  }

  // цены — по базе; доставка — пересчёт на сервере
  const c = await cartInfo(prisma, s, lines);
  const q = await delivery.quote(s, String(b.delivery || ''), b.deliveryTo || {}, { subtotal: c.subtotal, weight: c.weight });
  // остатки: склад, с которого спишем (выбранный магазин или склад магазина), минус отложенное под открытые заказы
  const storeId = q.info?.storeId || null;
  const whId = storeId || (s.warehouseId ? Number(s.warehouseId) : null);
  const reserved = await reservedMap(prisma, c.items.map((i) => i.p.id), { warehouseId: whId, defaultWarehouseId: s.warehouseId ? Number(s.warehouseId) : null });
  for (const { p, quantity } of c.items) {
    const stock = p.stocks.filter((x) => !whId || x.warehouseId === whId).reduce((a, x) => a + x.quantity, 0) - (reserved.get(p.id) || 0);
    if (s.allowBackorder !== '1' && quantity > stock) throw new HttpError(400, stock > 0 ? `«${p.name}»: ${storeId ? 'в этом магазине ' : ''}в наличии только ${stock} шт.` : `«${p.name}» ${storeId ? 'нет в этом магазине' : 'закончился'}`);
  }
  // промокод и баллы — тоже только на сервере
  const promo = b.promoCode ? await checkPromo(prisma, b.promoCode, { customerId: customer.id, subtotal: c.subtotal, deliveryPrice: q.price }) : null;
  const discount = promo?.discount || 0;
  const goodsAfter = c.subtotal - (promo?.kind === 'delivery' ? 0 : discount);
  const bonusUsed = Math.min(Math.max(0, Math.floor(Number(b.bonus) || 0)), bonusLimit(s, customer.bonusBalance, goodsAfter));

  const order = await prisma.$transaction(async (tx) => {
    const number = await nextNumber(tx, 'order_seq', 'Z-');
    if (promo) {
      const pc = await tx.promoCode.findUnique({ where: { code: promo.code } });
      const upd = await tx.promoCode.updateMany({ where: { id: pc.id, ...(pc.maxUses ? { uses: { lt: pc.maxUses } } : {}) }, data: { uses: { increment: 1 } } });
      if (!upd.count) throw new HttpError(400, 'Промокод больше не действует');
    }
    const o = await tx.order.create({ data: {
      number, customerId: customer.id, paymentMethod: method,
      delivery: q.methodId, deliveryName: q.name, deliveryInfo: JSON.stringify(q.info), address: q.address, storeId,
      name: str(b.name) || customer.name, phone: orderPhone, comment: str(b.comment), agreedAt: new Date(),
      subtotal: c.subtotal, deliveryPrice: q.price, promoCode: promo?.code || null, promoKind: promo?.kind || null, discount, bonusUsed,
      total: round(c.subtotal + q.price - discount - bonusUsed),
      items: { create: c.items.map(({ p, quantity }) => ({ productId: p.id, name: p.name, price: p.price, quantity })) },
    }, include: orderInclude });
    await spendBonus(tx, customer.id, o.id, bonusUsed, number);
    return o;
  });
  if (str(b.name) && !customer.name) await prisma.customer.update({ where: { id: customer.id }, data: { name: str(b.name) } });
  if (q.address && !customer.address && !['pickup'].includes(q.methodId)) await prisma.customer.update({ where: { id: customer.id }, data: { address: q.address } }).catch(() => {});
  notifyAdmins({ title: `Новый заказ ${order.number}`, body: `${order.name || '+' + order.phone} — ${order.total.toLocaleString('ru-RU')} ₽, ${order.items.length} поз., ${q.name}`, url: '/admin/orders', tag: 'order' });

  // корзина оформлена — напоминать не нужно
  await prisma.customer.update({ where: { id: customer.id }, data: { cart: null, cartReminded: 0 } }).catch(() => {});
  let paymentUrl = null;
  if (method !== 'cash') {
    try { paymentUrl = await startPayment(s, order); } catch (e) { return res.status(201).json({ order: publicOrder(order), paymentError: e.message }); }
  }
  res.status(201).json({ order: publicOrder(order), paymentUrl });
}));

// проверка промокода и баллов до оформления (итог всё равно пересчитывается при создании заказа)
r.post('/promo/check', customerAuth(), ah(async (req, res) => {
  const s = await getShopSettings();
  const lines = parseLines(req.body.items).slice(0, 100);
  if (!lines.length) throw new HttpError(400, 'Корзина пуста');
  const c = await cartInfo(prisma, s, lines);
  const promo = await checkPromo(prisma, req.body.code, { customerId: req.customer.cid, subtotal: c.subtotal, deliveryPrice: Number(req.body.deliveryPrice) || 0 });
  if (!promo) throw new HttpError(400, 'Введите промокод');
  res.json(promo);
}));

r.get('/orders', customerAuth(), ah(async (req, res) => {
  res.json((await prisma.order.findMany({ where: { customerId: req.customer.cid }, include: orderInclude, orderBy: { id: 'desc' } })).map(publicOrder));
}));

async function myOrder(req) {
  const o = await prisma.order.findFirst({ where: { id: Number(req.params.id), customerId: req.customer.cid }, include: orderInclude });
  if (!o) throw new HttpError(404, 'Заказ не найден');
  return o;
}

r.get('/orders/:id', customerAuth(), ah(async (req, res) => {
  let o = await myOrder(req);
  // вернулись со страницы банка — уточняем статус, не дожидаясь уведомления
  if (['tbank', 'sbp'].includes(o.paymentMethod) && o.paymentStatus === 'pending' && o.paymentId) {
    const s = await getShopSettings();
    if (tbankReady(s)) {
      try { const st = await tbank.getState(s, o.paymentId); await applyPaymentStatus(o.id, st.Status); o = await myOrder(req); } catch (e) { console.error(e.message); }
    }
  }
  res.json(publicOrder(o));
}));

r.post('/orders/:id/pay', customerAuth(), ah(async (req, res) => {
  const o = await myOrder(req);
  if (!['tbank', 'sbp'].includes(o.paymentMethod) || o.paymentStatus === 'paid' || o.status === 'cancelled') throw new HttpError(400, 'Оплата для этого заказа недоступна');
  res.json({ paymentUrl: await startPayment(await getShopSettings(), o) });
}));

// тестовая оплата (только тестовый режим, без настроенного банка)
r.post('/orders/:id/test-pay', customerAuth(), ah(async (req, res) => {
  const s = await getShopSettings();
  if (tbankReady(s) || s.tbankEnabled !== '1') throw new HttpError(403, 'Недоступно');
  const o = await myOrder(req);
  await applyPaymentStatus(o.id, 'CONFIRMED');
  res.json(publicOrder(await myOrder(req)));
}));

r.post('/orders/:id/cancel', customerAuth(), ah(async (req, res) => {
  const o = await myOrder(req);
  if (!['new'].includes(o.status) || o.paymentStatus === 'paid') throw new HttpError(400, 'Этот заказ уже нельзя отменить — свяжитесь с магазином');
  await prisma.$transaction(async (tx) => {
    const upd = await tx.order.updateMany({ where: { id: o.id, status: 'new' }, data: { status: 'cancelled' } });
    if (upd.count) await releaseOrder(tx, o);
  });
  res.json(publicOrder(await myOrder(req)));
}));

async function applyPaymentStatus(orderId, status) {
  const map = { CONFIRMED: 'paid', AUTHORIZED: 'paid', REJECTED: 'failed', CANCELED: 'failed', DEADLINE_EXPIRED: 'failed', AUTH_FAIL: 'failed', REFUNDED: 'refunded', PARTIAL_REFUNDED: 'refunded', REVERSED: 'failed' };
  const ps = map[status];
  if (!ps) return;
  const o = await prisma.order.findUnique({ where: { id: orderId } });
  if (!o || o.paymentStatus === ps || (o.paymentStatus === 'paid' && ps === 'failed')) return;
  await prisma.order.update({ where: { id: orderId }, data: { paymentStatus: ps, ...(ps === 'paid' ? { paidAt: new Date(), status: o.status === 'new' ? 'confirmed' : o.status } : {}) } });
}

// Уведомление от Т-Банка (NotificationURL). Ответ должен быть ровно «OK».
r.post('/tbank/notify', ah(async (req, res) => {
  const s = await getShopSettings();
  // без настроенного терминала уведомления не принимаем: иначе подпись можно подделать пустым паролем
  if (!tbankReady(s) || !tbank.verifyNotification(s, req.body)) { console.warn('Т-Банк: неверная подпись уведомления'); return res.status(400).send('BAD TOKEN'); }
  const number = String(req.body.OrderId || '').replace(/-\d+$/, '');
  const o = await prisma.order.findFirst({ where: { paymentMethod: { in: ['tbank', 'sbp'] }, OR: [{ paymentId: String(req.body.PaymentId) }, { number }] } });
  // оплата засчитывается, только если сумма совпадает с заказом
  const paidOk = !['CONFIRMED', 'AUTHORIZED'].includes(req.body.Status) || Number(req.body.Amount) === Math.round(Number(o?.total || 0) * 100);
  if (o && !paidOk) console.warn(`Т-Банк: сумма ${req.body.Amount} не совпадает с заказом ${o.number}`);
  if (o && paidOk) await applyPaymentStatus(o.id, req.body.Status);
  res.send('OK');
}));


module.exports = { router: r, applyPaymentStatus };
