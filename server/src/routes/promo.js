// Промокоды (админка). Создавать и менять — только администратор.
const express = require('express');
const prisma = require('../db');
const { ah, HttpError, num, str } = require('../util');
const { requireAdmin } = require('../auth');
const { normCode, KINDS } = require('../shop/loyalty');

const r = express.Router();
const date = (v) => (v ? new Date(v) : null);

function pick(b) {
  const code = normCode(b.code);
  if (!/^[A-Z0-9А-ЯЁ_-]{3,40}$/.test(code)) throw new HttpError(400, 'Промокод: 3–40 букв или цифр без пробелов');
  const kind = KINDS.includes(b.kind) ? b.kind : 'percent';
  const value = kind === 'delivery' ? 0 : num(b.value);
  if (kind === 'percent' && (value <= 0 || value > 100)) throw new HttpError(400, 'Скидка в процентах — от 1 до 100');
  if (kind === 'fixed' && value <= 0) throw new HttpError(400, 'Укажите сумму скидки');
  const maxUses = b.maxUses === '' || b.maxUses == null ? null : Math.max(0, Math.floor(num(b.maxUses))) || null;
  return {
    code, kind, value, minTotal: Math.max(0, num(b.minTotal)), startsAt: date(b.startsAt), endsAt: date(b.endsAt),
    maxUses, perCustomer: Math.max(0, Math.floor(num(b.perCustomer))), active: b.active !== false, note: str(b.note),
  };
}

r.get('/', ah(async (req, res) => {
  const list = await prisma.promoCode.findMany({ orderBy: { id: 'desc' } });
  // сумма заказов и скидок по каждому коду (без отменённых)
  const stats = await prisma.order.groupBy({ by: ['promoCode'], where: { promoCode: { not: null }, status: { not: 'cancelled' } }, _sum: { total: true, discount: true }, _count: true });
  const m = new Map(stats.map((x) => [x.promoCode, x]));
  res.json(list.map((p) => ({ ...p, orders: m.get(p.code)?._count || 0, revenue: m.get(p.code)?._sum.total || 0, discountSum: m.get(p.code)?._sum.discount || 0 })));
}));

r.post('/', requireAdmin, ah(async (req, res) => {
  const data = pick(req.body);
  if (await prisma.promoCode.findUnique({ where: { code: data.code } })) throw new HttpError(400, 'Такой промокод уже есть');
  res.status(201).json(await prisma.promoCode.create({ data }));
}));

r.put('/:id(\\d+)', requireAdmin, ah(async (req, res) => {
  const id = Number(req.params.id);
  const data = pick(req.body);
  const dup = await prisma.promoCode.findUnique({ where: { code: data.code } });
  if (dup && dup.id !== id) throw new HttpError(400, 'Такой промокод уже есть');
  res.json(await prisma.promoCode.update({ where: { id }, data }));
}));

r.delete('/:id(\\d+)', requireAdmin, ah(async (req, res) => {
  const p = await prisma.promoCode.findUnique({ where: { id: Number(req.params.id) } });
  if (!p) throw new HttpError(404, 'Не найдено');
  // уже применённый код не удаляем — история заказов ссылается на него; отключаем
  if (await prisma.order.count({ where: { promoCode: p.code } })) {
    await prisma.promoCode.update({ where: { id: p.id }, data: { active: false } });
    return res.json({ ok: true, deactivated: true });
  }
  await prisma.promoCode.delete({ where: { id: p.id } });
  res.json({ ok: true });
}));

module.exports = r;
