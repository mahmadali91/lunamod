// Промокоды, бонусные баллы и резерв товара под открытые заказы
const { HttpError } = require('../util');

const round = (n) => Math.round(n * 100) / 100;
const normCode = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 40);
const KINDS = ['percent', 'fixed', 'delivery'];
const OPEN = ['new', 'confirmed', 'ready'];

/**
 * Проверяет промокод для покупателя и считает скидку.
 * Возвращает { code, kind, discount } — discount в рублях (для delivery — равна стоимости доставки).
 */
async function checkPromo(db, raw, { customerId, subtotal, deliveryPrice = 0 }) {
  const code = normCode(raw);
  if (!code) return null;
  const p = await db.promoCode.findUnique({ where: { code } });
  const now = new Date();
  if (!p || !p.active) throw new HttpError(400, 'Промокод не найден');
  if (p.startsAt && p.startsAt > now) throw new HttpError(400, 'Промокод ещё не действует');
  if (p.endsAt && p.endsAt < now) throw new HttpError(400, 'Срок действия промокода закончился');
  if (p.maxUses && p.uses >= p.maxUses) throw new HttpError(400, 'Промокод больше не действует');
  if (subtotal < p.minTotal) throw new HttpError(400, `Промокод действует при заказе от ${p.minTotal.toLocaleString('ru-RU')} ₽`);
  if (customerId && p.perCustomer > 0) {
    const used = await db.order.count({ where: { customerId, promoCode: code, status: { not: 'cancelled' } } });
    if (used >= p.perCustomer) throw new HttpError(400, 'Вы уже использовали этот промокод');
  }
  let discount = 0;
  if (p.kind === 'percent') discount = round(subtotal * Math.min(p.value, 100) / 100);
  else if (p.kind === 'fixed') discount = Math.min(p.value, subtotal);
  else if (p.kind === 'delivery') discount = deliveryPrice;
  return { code, kind: p.kind, value: p.value, discount: round(discount) };
}

/** Сколько баллов можно списать: не больше баланса и доли от суммы товаров после скидки. */
function bonusLimit(s, balance, goodsAfterPromo) {
  if (s.bonusEnabled !== '1') return 0;
  const pct = Math.max(0, Math.min(100, Number(s.bonusMaxPayPercent || 0)));
  return Math.max(0, Math.floor(Math.min(balance, goodsAfterPromo * pct / 100)));
}

/** Списание при заказе — внутри транзакции; баланс проверяется атомарно. */
async function spendBonus(tx, customerId, orderId, amount, number) {
  if (!amount) return;
  const r = await tx.customer.updateMany({ where: { id: customerId, bonusBalance: { gte: amount } }, data: { bonusBalance: { decrement: amount } } });
  if (!r.count) throw new HttpError(400, 'Недостаточно баллов');
  await tx.bonusTx.create({ data: { customerId, orderId, amount: -amount, kind: 'spend', note: `Оплата заказа ${number}` } });
}

/** Заказ выдан: начисляем баллы за товары, оплаченные деньгами. */
async function earnBonus(tx, s, o) {
  if (s.bonusEnabled !== '1' || o.bonusEarned) return 0;
  const pct = Number(s.bonusPercent || 0);
  const goods = o.subtotal - (o.promoKind === 'delivery' ? 0 : o.discount) - o.bonusUsed;
  const amount = Math.floor(Math.max(0, goods) * pct / 100);
  if (amount <= 0) return 0;
  await tx.customer.update({ where: { id: o.customerId }, data: { bonusBalance: { increment: amount } } });
  await tx.bonusTx.create({ data: { customerId: o.customerId, orderId: o.id, amount, kind: 'earn', note: `За заказ ${o.number}` } });
  await tx.order.update({ where: { id: o.id }, data: { bonusEarned: amount } });
  return amount;
}

/** Отмена заказа: возвращаем списанные баллы и применение промокода. */
async function releaseOrder(tx, o) {
  if (o.bonusUsed > 0) {
    await tx.customer.update({ where: { id: o.customerId }, data: { bonusBalance: { increment: o.bonusUsed } } });
    await tx.bonusTx.create({ data: { customerId: o.customerId, orderId: o.id, amount: o.bonusUsed, kind: 'refund', note: `Отмена заказа ${o.number}` } });
  }
  if (o.promoCode) await tx.promoCode.updateMany({ where: { code: o.promoCode, uses: { gt: 0 } }, data: { uses: { decrement: 1 } } });
}

/**
 * Сколько штук уже отложено под открытые заказы (ещё не выданы).
 * warehouseId: склад, с которого будут списывать (магазин самовывоза или склад магазина); null — все.
 */
async function reservedMap(db, productIds, { warehouseId = null, defaultWarehouseId = null, exceptOrderId = null } = {}) {
  if (!productIds.length) return new Map();
  const items = await db.orderItem.findMany({
    where: { productId: { in: productIds }, order: { status: { in: OPEN }, ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}) } },
    select: { productId: true, quantity: true, order: { select: { storeId: true } } },
  });
  const m = new Map();
  for (const i of items) {
    const wh = i.order.storeId || defaultWarehouseId;
    if (warehouseId && wh && wh !== warehouseId) continue;
    m.set(i.productId, (m.get(i.productId) || 0) + i.quantity);
  }
  return m;
}

/**
 * Позиции чека Т-Банка с учётом скидки и баллов: сумма позиций = order.total (в копейках).
 * Скидка на доставку уменьшает строку доставки; остальное распределяется по товарам пропорционально.
 * Если копейки не делятся на количество — позиция разбивается на две строки.
 */
function receiptLines(order) {
  const kop = (v) => Math.round(v * 100);
  const goods = order.items.map((i) => ({ name: i.name, price: kop(i.price), qty: i.quantity }));
  let delivery = kop(order.deliveryPrice || 0);
  const deliveryOff = order.promoKind === 'delivery' ? Math.min(delivery, kop(order.discount || 0)) : 0;
  delivery -= deliveryOff;
  const goodsSum = goods.reduce((a, g) => a + g.price * g.qty, 0);
  const goodsTarget = kop(order.total) - delivery;
  let off = goodsSum - goodsTarget; // сколько копеек снять с товаров
  const out = [];
  if (off <= 0 || !goodsSum) {
    goods.forEach((g) => out.push({ name: g.name, price: g.price, qty: g.qty }));
  } else {
    let left = off;
    goods.forEach((g, idx) => {
      const lineSum = g.price * g.qty;
      const lineOff = idx === goods.length - 1 ? left : Math.min(left, Math.floor(off * lineSum / goodsSum));
      left -= lineOff;
      const amount = lineSum - lineOff;
      const unit = Math.floor(amount / g.qty);
      const rest = amount - unit * g.qty; // 0..qty-1 копеек
      if (!rest) out.push({ name: g.name, price: unit, qty: g.qty });
      else {
        if (g.qty - rest > 0) out.push({ name: g.name, price: unit, qty: g.qty - rest });
        out.push({ name: g.name, price: unit + 1, qty: rest });
      }
    });
  }
  return { goods: out, delivery };
}

module.exports = { normCode, KINDS, OPEN, checkPromo, bonusLimit, spendBonus, earnBonus, releaseOrder, reservedMap, receiptLines, round };
