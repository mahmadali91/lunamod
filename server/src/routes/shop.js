// Публичное API интернет-магазина: каталог, вход по email, заказы, оплата Т-Банк
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../db');
const captcha = require('../captcha');
const { pushEndpointOk } = require('../notify');
const { ah, HttpError, nextNumber, num, str, like, articleOf, idOfArticle, fillImages, clientIp, limiter } = require('../util');
const bcrypt = require('bcryptjs');
const { getShopSettings, tbankReady } = require('../shop/settings');
const tbank = require('../shop/tbank');
const delivery = require('../shop/delivery');
const legal = require('../shop/legal');
const { notifyAdmins, getVapid } = require('../notify');
const chat = require('../chat');

const r = express.Router();
const SECRET = (process.env.JWT_SECRET || 'change-me-please') + ':customer'; // токены покупателей не подходят к админке
const round = (v) => Math.round(v * 100) / 100;

// ---------- телефон и авторизация ----------
function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10 && d[0] === '9') d = '7' + d;
  if (!/^7\d{10}$/.test(d)) throw new HttpError(400, 'Введите номер телефона в формате +7 900 000-00-00');
  return d;
}
const hashCode = (phone, code) => crypto.createHash('sha256').update(`${phone}:${code}:${SECRET}`).digest('hex');
const ipOf = clientIp; // адрес клиента без подделки через X-Forwarded-For

function customerAuth(required = true) {
  return async (req, res, next) => {
    const h = req.headers.authorization || '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (t) { try { req.customer = jwt.verify(t, SECRET); } catch { /* недействителен */ } }
    // пароль сменили (или сбросили при подтверждении почты владельцем) — прежние входы больше не действуют
    if (req.customer) {
      const c = await prisma.customer.findUnique({ where: { id: req.customer.cid }, select: { passwordChangedAt: true } }).catch(() => null);
      // во входе записана «версия пароля» (время его установки); не совпала — вход выдан до смены/сброса пароля
      if (c?.passwordChangedAt && req.customer.pv !== c.passwordChangedAt.getTime()) req.customer = null;
    }
    if (required && !req.customer) return res.status(401).json({ error: 'Войдите в аккаунт' });
    next();
  };
}
const customerToken = (c) => jwt.sign({ cid: c.id, phone: c.phone, pv: c.passwordChangedAt ? new Date(c.passwordChangedAt).getTime() : undefined }, SECRET, { expiresIn: '90d' });

// фоновые задачи (напоминания) — заодно при обращениях к магазину: хостинг может «усыплять» сервер без посетителей
r.use((req, res, next) => { require('../jobs').run(); next(); });

// ---------- витрина ----------
async function stockWhere(s) { return s.warehouseId ? { warehouseId: Number(s.warehouseId) } : {}; }
const { slugify } = require('./products');
const productUrl = (p) => `/product/${p.id}-${p.slug || slugify(p.name) || 'tovar'}`;

const sumStock = (stocks, s) => (stocks || []).filter((x) => !s.warehouseId || x.warehouseId === Number(s.warehouseId)).reduce((a, x) => a + x.quantity, 0);
const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', '4XL', 'ONE SIZE'];
const sizeRank = (x) => { const i = SIZE_ORDER.indexOf(String(x).toUpperCase()); return i >= 0 ? i : 100 + (parseFloat(x) || 0); };

/** Карточка для витрины. У товара с размерами: варианты, цена «от», наличие по сумме вариантов */
function publicProduct(p, s, full) {
  const vs = (p.variants || []).filter((v) => v.active !== false).map((v) => {
    const st = Math.max(0, sumStock(v.stocks, s));
    return { id: v.id, color: v.color, size: v.size, sizeRu: v.sizeRu || null, price: v.price, oldPrice: (v.oldPrice ?? p.oldPrice) > v.price ? (v.oldPrice ?? p.oldPrice) : null, stock: st, inStock: st > 0 };
  });
  vs.sort((x, y) => String(x.color || '').localeCompare(String(y.color || '')) || sizeRank(x.size) - sizeRank(y.size));
  const stock = p.hasVariants ? vs.reduce((a, v) => a + v.stock, 0) : Math.max(0, sumStock(p.stocks, s));
  const price = p.hasVariants && vs.length ? Math.min(...vs.map((v) => v.price)) : p.price;
  const images = (p.images || []).map((i) => i.path);
  const out = {
    id: p.id, article: articleOf(p.id), name: p.name, sku: p.sku, price, oldPrice: p.oldPrice && p.oldPrice > price ? p.oldPrice : null, unit: p.unit, brand: p.brand || null,
    category: p.category ? { id: p.category.id, name: p.category.name } : null, url: productUrl(p),
    images: images.filter((_, i) => (p.images[i].kind || 'image') === 'image'),
    stock, inStock: stock > 0, isNew: Date.now() - new Date(p.createdAt).getTime() < 30 * 864e5,
    hasVariants: p.hasVariants, sizes: [...new Set(vs.filter((v) => v.size).sort((a, b) => sizeRank(a.size) - sizeRank(b.size)).map((v) => v.size))],
    color: p.color || null,
    colors: [...new Set([p.color, ...vs.map((v) => v.color), ...(p.group?.products || []).map((g) => g.color)].filter(Boolean))],
    priceFrom: p.hasVariants && new Set(vs.map((v) => v.price)).size > 1,
  };
  if (full) {
    Object.assign(out, {
      description: p.description, modelInfo: p.modelInfo || null, variants: vs,
      media: (p.images || []).map((i) => ({ path: i.path, kind: i.kind || 'image', color: i.color || null })),
      attributes: (p.attributes || []).map((a) => ({ name: a.name, value: a.value })),
    });
  }
  return out;
}

const cardInclude = (s) => ({
  images: { orderBy: { sort: 'asc' }, take: 6 }, category: true, stocks: true,
  variants: { where: { active: true }, include: { stocks: true } },
  group: { select: { products: { where: { active: true, showInShop: true }, select: { id: true, color: true } } } },
});

// Наличие: у простого товара — свой остаток, у карточки с размерами — хотя бы у одного варианта
async function inStockWhere(s) {
  const sw = { quantity: { gt: 0 }, ...(await stockWhere(s)) };
  return { OR: [{ hasVariants: false, stocks: { some: sw } }, { hasVariants: true, variants: { some: { active: true, stocks: { some: sw } } } }] };
}
const list = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 30);

const productWhere = async (s, q) => {
  const and = [{ active: true, showInShop: true, parentId: null, OR: [{ price: { gt: 0 } }, { hasVariants: true }] }];
  if ((s.showOutOfStock !== '1' && !q.ids) || q.inStock) and.push(await inStockWhere(s));
  if (q.category) and.push({ categoryId: Number(q.category) });
  if (q.q) { const t = String(q.q).trim(); const art = idOfArticle(t); and.push({ OR: [...(art ? [{ id: art }] : []), { name: like(t) }, { sku: like(t) }, { brand: like(t) }, { barcodes: { some: { code: t } } }, { variants: { some: { barcodes: { some: { code: t } } } } }] }); }
  if (q.sizes) and.push({ variants: { some: { active: true, size: { in: list(q.sizes) } } } });
  if (q.colors) and.push({ OR: [{ color: { in: list(q.colors) } }, { variants: { some: { active: true, color: { in: list(q.colors) } } } }] });
  if (q.brands) and.push({ brand: { in: list(q.brands) } });
  if (q.ids) and.push({ id: { in: list(q.ids).map(Number).filter(Boolean) } });
  if (q.sale) and.push({ oldPrice: { not: null } });
  if (q.new) and.push({ createdAt: { gte: new Date(Date.now() - 30 * 864e5) } });
  return { AND: and };
};

// Ссылки на соцсети: принимаем только http(s); WhatsApp можно указать номером
function socialLinks(s) {
  const url = (v) => { v = String(v || '').trim(); if (!v) return null; if (!/^https?:\/\//i.test(v)) v = 'https://' + v.replace(/^\/+/, ''); try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
  const wa = String(s.socialWhatsapp || '').trim();
  const out = {
    telegram: url(s.socialTelegram && !/[/.]/.test(s.socialTelegram) ? 't.me/' + s.socialTelegram.replace(/^@/, '') : s.socialTelegram),
    vk: url(s.socialVk), max: url(s.socialMax), instagram: url(s.socialInstagram),
    whatsapp: /^[+\d\s()-]{10,}$/.test(wa) ? 'https://wa.me/' + wa.replace(/\D/g, '').replace(/^8(\d{10})$/, '7$1') : url(wa),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

r.get('/config', ah(async (req, res) => {
  const s = await getShopSettings();
  const store = await prisma.setting.findMany({ where: { key: { in: ['storeName', 'currency'] } } });
  const g = Object.fromEntries(store.map((x) => [x.key, x.value]));
  res.json({
    enabled: s.enabled === '1', title: s.title || g.storeName || 'Интернет-магазин', tagline: s.tagline, currency: g.currency || '₽',
    phone: s.phone, email: s.email, address: s.address, workHours: s.workHours,
    deliveryMethods: delivery.getMethods(s).filter((m) => m.enabled).map((m) => ({ id: m.id, carrier: m.carrier, name: m.name, needs: m.needs, api: m.api, price: m.api ? null : delivery.applyMarkup(m, Number(m.price || 0), 0), freeFrom: Number(m.freeFrom || 0), days: m.days, description: m.description })),
    pickupAddress: delivery.getMethods(s).find((m) => m.carrier === 'pickup' && m.enabled)?.description || s.pickupAddress,
    seller: { name: s.sellerName, inn: s.sellerInn, ogrn: s.sellerOgrn, address: s.sellerAddress, email: s.sellerEmail || s.email, phone: s.sellerPhone || s.phone },
    legal: Object.entries(legal.DOCS).map(([id, title]) => ({ id, title })),
    chat: { enabled: s.chatEnabled === '1', greeting: s.chatGreeting },
    emailAuth: Boolean(String(s.smtpHost || '').trim() && String(s.smtpFrom || s.smtpUser || '').trim()),
    vapidKey: (await getVapid()).publicKey,
    payments: { cash: s.cashEnabled === '1', tbank: tbankReady(s), sbp: s.sbpEnabled === '1' && tbankReady(s) },
    reviews: s.reviewsEnabled === '1',
    testMode: s.tbankEnabled === '1' && !tbankReady(s), allowBackorder: s.allowBackorder === '1',
    socials: socialLinks(s),
    metrika: /^\d{5,12}$/.test(s.metrikaId) ? { id: Number(s.metrikaId), ecommerce: s.metrikaEcommerce === '1' } : null,
  });
}));


r.get('/categories', ah(async (req, res) => {
  const s = await getShopSettings();
  const base = await productWhere(s, {});
  const cats = await prisma.category.findMany({ orderBy: { name: 'asc' }, include: {
    _count: { select: { products: { where: base } } },
    products: { where: { AND: [base, { images: { some: {} } }] }, take: 1, select: { images: { where: { kind: 'image' }, take: 1, orderBy: { sort: 'asc' }, select: { path: true } } } },
  } });
  res.json(cats.filter((c) => c._count.products > 0).map((c) => ({ id: c.id, name: c.name, count: c._count.products, image: c.products[0]?.images[0]?.path || null })));
}));

// Значения для фильтров каталога (с учётом категории и поиска)
r.get('/facets', ah(async (req, res) => {
  const s = await getShopSettings();
  const where = await productWhere(s, { category: req.query.category, q: req.query.q, sale: req.query.sale });
  const items = await prisma.product.findMany({ where, select: { price: true, brand: true, color: true, hasVariants: true, variants: { where: { active: true }, select: { size: true, color: true, price: true } } } });
  const prices = items.flatMap((p) => (p.hasVariants ? p.variants.map((v) => v.price) : [p.price])).filter((x) => x > 0);
  const count = (arr) => Object.entries(arr.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {}));
  res.json({
    sizes: count(items.flatMap((p) => [...new Set(p.variants.map((v) => v.size).filter(Boolean))])).sort((a, b) => sizeRank(a[0]) - sizeRank(b[0])).map(([v, n]) => ({ v, n })),
    colors: count(items.flatMap((p) => [...new Set([p.color, ...p.variants.map((v) => v.color)].filter(Boolean))])).sort((a, b) => b[1] - a[1]).map(([v, n]) => ({ v, n })),
    brands: count(items.map((p) => p.brand).filter(Boolean)).sort((a, b) => a[0].localeCompare(b[0])).map(([v, n]) => ({ v, n })),
    price: prices.length ? { min: Math.floor(Math.min(...prices)), max: Math.ceil(Math.max(...prices)) } : null,
  });
}));

const effPrice = (p) => (p.hasVariants && p.variants.length ? Math.min(...p.variants.map((v) => v.price)) : p.price);

r.get('/products', ah(async (req, res) => {
  const s = await getShopSettings();
  const where = await productWhere(s, req.query);
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(60, Number(req.query.limit) || 24);
  const include = cardInclude(s);
  const min = num(req.query.min), max = num(req.query.max);
  const sort = req.query.sort;
  // сортировка по цене — по фактической цене (у карточки с размерами — минимальной)
  let all = await prisma.product.findMany({ where, include, orderBy: sort === 'name' ? { name: 'asc' } : { id: 'desc' } });
  // по умолчанию: сначала закреплённые (в заданном порядке), затем новые поступления
  if (!sort || sort === 'default') all.sort((a, b) => (a.featuredPos ?? 1e9) - (b.featuredPos ?? 1e9) || b.id - a.id);
  // карточка подходит, если хотя бы один её вариант попадает в диапазон цен
  const inRange = (v) => (!min || v >= min) && (!max || v <= max);
  if (min || max) all = all.filter((p) => (p.hasVariants && p.variants.length ? p.variants.some((v) => inRange(v.price)) : inRange(p.price)));
  if (sort === 'cheap') all.sort((a, b) => effPrice(a) - effPrice(b));
  if (sort === 'expensive') all.sort((a, b) => effPrice(b) - effPrice(a));
  if (sort === 'popular') {
    // по продажам за 90 дней (варианты считаются в карточку)
    const ids = all.flatMap((p) => [p.id, ...p.variants.map((v) => v.id)]);
    const top = await prisma.saleItem.groupBy({ by: ['productId'], _sum: { quantity: true }, where: { productId: { in: ids }, sale: { date: { gte: new Date(Date.now() - 90 * 864e5) } } } });
    const sold = {}; const parentOf = {};
    all.forEach((p) => { parentOf[p.id] = p.id; p.variants.forEach((v) => { parentOf[v.id] = p.id; }); });
    top.forEach((t) => { const k = parentOf[t.productId]; sold[k] = (sold[k] || 0) + (t._sum.quantity || 0); });
    all.sort((a, b) => (sold[b.id] || 0) - (sold[a.id] || 0));
  }
  if (req.query.ids) { const order = list(req.query.ids).map(Number); all.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)); }
  const total = all.length;
  const items = all.slice((page - 1) * limit, page * limit);
  res.json({ items: items.map((p) => publicProduct(p, s)), total, page, limit });
}));

r.get('/products/:id', ah(async (req, res) => {
  const s = await getShopSettings();
  const id = parseInt(req.params.id, 10);
  let p = await prisma.product.findFirst({ where: { id, active: true, showInShop: true }, include: { ...cardInclude(s), images: { orderBy: { sort: 'asc' } }, attributes: true, sizeChart: true, category: { include: { sizeChart: true } },
    looks: { orderBy: { sort: 'asc' }, include: { linked: { include: cardInclude(s) } } } } });
  // ссылка на вариант — открываем карточку
  if (p?.parentId) return res.json({ redirect: `/product/${p.parentId}` });
  if (!p) throw new HttpError(404, 'Товар не найден');
  const base = await productWhere(s, {});
  const [related, reviews, alsoIds] = await Promise.all([
    prisma.product.findMany({ where: { AND: [base, { categoryId: p.categoryId, id: { not: p.id } }] }, include: cardInclude(s), take: 8 }),
    reviewSummary(p.id),
    alsoBought(p),
  ]);
  const also = alsoIds.length ? await prisma.product.findMany({ where: { AND: [base, { id: { in: alsoIds } }] }, include: cardInclude(s) }) : [];
  const chart = p.sizeChart || p.category?.sizeChart;
  // другие цвета этой модели — отдельные карточки (как на WB)
  const siblings = p.groupId ? await prisma.product.findMany({ where: { groupId: p.groupId, active: true, showInShop: true }, include: cardInclude(s), orderBy: { id: 'asc' } }) : [];
  res.json({
    ...publicProduct(p, s, true),
    groupCards: siblings.map((x) => { const c = publicProduct(x, s); return { id: c.id, url: c.url, color: c.color, image: c.images[0] || null, inStock: c.inStock, price: c.price }; }),
    sizeChart: chart ? { name: chart.name, ...JSON.parse(chart.data) } : null,
    related: related.map((x) => publicProduct(x, s)),
    look: p.looks.map((l) => l.linked).filter((x) => x.active && x.showInShop).map((x) => publicProduct(x, s)),
    also: alsoIds.map((i) => also.find((x) => x.id === i)).filter(Boolean).map((x) => publicProduct(x, s)),
    reviews,
  });
}));

// «С этим покупают»: товары из тех же продаж и заказов (по карточкам)
async function alsoBought(p) {
  const ids = [p.id, ...p.variants.map((v) => v.id)];
  const sales = await prisma.saleItem.findMany({ where: { productId: { in: ids } }, select: { saleId: true }, orderBy: { id: 'desc' }, take: 300 });
  if (!sales.length) return [];
  const other = await prisma.saleItem.findMany({ where: { saleId: { in: [...new Set(sales.map((x) => x.saleId))] }, productId: { notIn: ids } }, select: { productId: true, quantity: true, product: { select: { parentId: true } } } });
  const score = {};
  other.forEach((o) => { const k = o.product.parentId || o.productId; score[k] = (score[k] || 0) + 1; });
  return Object.entries(score).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k]) => Number(k));
}

// ---------- юридические документы ----------
r.get('/legal/:doc', ah(async (req, res) => {
  const id = req.params.doc;
  if (!legal.DOCS[id]) throw new HttpError(404, 'Документ не найден');
  const s = await getShopSettings();
  res.json({ id, title: legal.DOCS[id], text: legal.render(s['legal_' + id] || legal.TEMPLATES[id], s) });
}));

// ---------- доставка ----------
r.get('/delivery/cdek/cities', ah(async (req, res) => res.json(await delivery.cdekCities(await getShopSettings(), String(req.query.q || '')))));
r.get('/delivery/yandex/cities', ah(async (req, res) => res.json(await delivery.yandexCities(await getShopSettings(), String(req.query.q || '')))));
r.get('/delivery/yandex/points', ah(async (req, res) => res.json(await delivery.yandexPoints(await getShopSettings(), req.query.geoId))));
r.get('/delivery/cdek/points', ah(async (req, res) => res.json(await delivery.cdekPoints(await getShopSettings(), req.query.cityCode))));

async function cartInfo(tx, s, lines) {
  const items = []; let weight = 0;
  for (const l of lines) {
    const p = await tx.product.findFirst({ where: { id: l.productId, active: true, showInShop: true }, include: { stocks: true } });
    if (!p || p.price <= 0) throw new HttpError(400, 'Некоторые товары больше не продаются — откройте корзину, она обновится');
    if (p.hasVariants) throw new HttpError(400, `«${p.name}»: выберите размер`);
    items.push({ p, quantity: l.quantity });
    weight += (p.weight || num(s.defaultWeight) || 500) * l.quantity;
  }
  return { items, weight, subtotal: round(items.reduce((a, i) => a + i.p.price * i.quantity, 0)) };
}
const parseLines = (raw) => (raw || []).map((i) => ({ productId: Number(i.productId), quantity: Math.floor(num(i.quantity)) })).filter((i) => i.productId && i.quantity > 0);

// Проверка корзины: что ещё продаётся, актуальные цены и наличие (корзина хранится в браузере и может устареть)
r.post('/cart/check', ah(async (req, res) => {
  const s = await getShopSettings();
  const lines = parseLines(req.body.items).slice(0, 100);
  const found = await prisma.product.findMany({ where: { id: { in: lines.map((l) => l.productId) } }, include: { stocks: true, images: { where: { kind: 'image' }, take: 1, orderBy: { sort: 'asc' }, select: { path: true } }, parent: { select: { id: true, active: true, showInShop: true } } } });
  await fillImages(found); // фото размера = фото карточки
  res.json({ items: lines.map((l) => {
    const p = found.find((x) => x.id === l.productId);
    const alive = p && p.active && p.showInShop && p.price > 0 && !p.hasVariants && (!p.parent || (p.parent.active && p.parent.showInShop));
    if (!alive) return { productId: l.productId, ok: false, reason: p?.hasVariants ? 'size' : 'gone' };
    const stock = Math.max(0, sumStock(p.stocks, s));
    return { productId: p.id, ok: true, name: p.name, price: p.price, stock, image: p.images[0]?.path || null, quantity: s.allowBackorder === '1' ? l.quantity : Math.min(l.quantity, stock) };
  }) });
}));

r.post('/delivery/quote', ah(async (req, res) => {
  const s = await getShopSettings();
  const lines = parseLines(req.body.items).slice(0, 100);
  if (!lines.length) throw new HttpError(400, 'Корзина пуста');
  const c = await cartInfo(prisma, s, lines);
  const q = await delivery.quote(s, String(req.body.methodId), req.body.to || {}, { subtotal: c.subtotal, weight: c.weight });
  res.json({ price: q.price, days: q.days, name: q.name });
}));

r.get('/me', customerAuth(), ah(async (req, res) => {
  const c = await prisma.customer.findUnique({ where: { id: req.customer.cid }, omit: { passwordHash: false } });
  if (!c) throw new HttpError(401, 'Войдите заново');
  const { passwordHash, ...rest } = c;
  res.json({ ...rest, hasPassword: Boolean(passwordHash) });
}));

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

  // проверка остатков и цен — по базе; доставка — пересчёт на сервере
  const c = await cartInfo(prisma, s, lines);
  for (const { p, quantity } of c.items) {
    const stock = p.stocks.filter((x) => !s.warehouseId || x.warehouseId === Number(s.warehouseId)).reduce((a, x) => a + x.quantity, 0);
    if (s.allowBackorder !== '1' && quantity > stock) throw new HttpError(400, stock > 0 ? `«${p.name}»: в наличии только ${stock} шт.` : `«${p.name}» закончился`);
  }
  const q = await delivery.quote(s, String(b.delivery || ''), b.deliveryTo || {}, { subtotal: c.subtotal, weight: c.weight });

  const order = await prisma.$transaction(async (tx) => {
    const number = await nextNumber(tx, 'order_seq', 'Z-');
    return tx.order.create({ data: {
      number, customerId: customer.id, paymentMethod: method,
      delivery: q.methodId, deliveryName: q.name, deliveryInfo: JSON.stringify(q.info), address: q.address,
      name: str(b.name) || customer.name, phone: orderPhone, comment: str(b.comment), agreedAt: new Date(),
      subtotal: c.subtotal, deliveryPrice: q.price, total: round(c.subtotal + q.price),
      items: { create: c.items.map(({ p, quantity }) => ({ productId: p.id, name: p.name, price: p.price, quantity })) },
    }, include: orderInclude });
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
  await prisma.order.update({ where: { id: o.id }, data: { status: 'cancelled' } });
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

// ---------- отзывы ----------
const reviewUpload = (() => {
  const multer = require('multer');
  const dir = require('path').join(require('../paths').UPLOAD_DIR, 'reviews');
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
    photos.forEach((f) => require('fs').unlink(require('path').join(require('../paths').UPLOAD_DIR, f.replace('/uploads/', '')), () => {}));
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
  const cleanup = () => [files.image, files.audio].filter(Boolean).forEach((f) => require('fs').unlink(require('path').join(require('../paths').UPLOAD_DIR, f.replace('/uploads/', '')), () => {}));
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

// ---------- профиль клиента, посещения, рассылки ----------
const avatarUpload = require('../avatar');
const mail = require('../shop/mail');
const hashEmail = (email, code) => crypto.createHash('sha256').update(`${email}:${code}:${SECRET}`).digest('hex');
const normEmail = (v) => {
  const e = String(v || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(e) || e.length > 200) throw new HttpError(400, 'Введите корректный email');
  return e;
};
const emailReady = (s) => process.env.SHOP_TEST_EMAIL_CODE === '1' || Boolean(String(s.smtpHost || '').trim() && String(s.smtpFrom || s.smtpUser || '').trim());
const code6 = () => String(crypto.randomInt(100000, 1000000));

/** Лимиты на почтовые коды — защита от рассылки по чужим адресам */
/** login: true — код для входа, false — код подтверждения почты в профиле (минутный интервал у них раздельный) */
async function emailCodeLimits(email, ip, login = true) {
  const last = await prisma.emailCode.findFirst({ where: { email, customerId: login ? null : { not: null } }, orderBy: { id: 'desc' } });
  if (last && Date.now() - last.createdAt.getTime() < 60e3) throw new HttpError(429, 'Код уже отправлен. Повторите через минуту.');
  const hourAgo = new Date(Date.now() - 3600e3);
  if (await prisma.emailCode.count({ where: { email, createdAt: { gte: hourAgo } } }) >= 5) throw new HttpError(429, 'Слишком много запросов кода. Попробуйте через час.');
  if (ip && await prisma.emailCode.count({ where: { ip, createdAt: { gte: hourAgo } } }) >= 20) throw new HttpError(429, 'Слишком много запросов. Попробуйте позже.');
}

/** Неверные коды по адресу за сутки (по всем кодам) — нельзя перебирать, запрашивая новые коды */
async function emailFailsLimit(email) {
  const day = await prisma.emailCode.aggregate({ _sum: { attempts: true }, where: { email, createdAt: { gte: new Date(Date.now() - 864e5) } } });
  if ((day._sum.attempts || 0) >= 15) throw new HttpError(429, 'Слишком много неверных кодов. Вход для этого адреса заблокирован на сутки — напишите нам.');
}

/** Отправить письмо с кодом и сохранить его хэш */
/** customer = null — код для входа; customer = { id } — код подтверждения email в профиле этого клиента */
async function sendEmailCode(s, customer, email, ip = null) {
  if (!emailReady(s)) throw new HttpError(503, 'Почта на сайте ещё не настроена — напишите нам');
  const code = code6();
  // тестовый стенд: письма не отправляем, код отдаём в ответе (только при SHOP_TEST_EMAIL_CODE=1)
  if (process.env.SHOP_TEST_EMAIL_CODE !== '1') {
    await mail.sendMail(s, { to: email, subject: 'Код для входа', text: `Ваш код для входа на сайт ${s.title || ''}: ${code}\n\nКод действует 5 минут. Если вы не запрашивали код — просто проигнорируйте письмо.` });
  }
  await prisma.emailCode.create({ data: { email, codeHash: hashEmail(email, code), expiresAt: new Date(Date.now() + 5 * 60e3), customerId: customer?.id || null, ip } });
  return code;
}

// Вход по email: только для аккаунта с подтверждённым email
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


module.exports = { router: r, normPhone, applyPaymentStatus, socialLinks, productWhere, publicProduct, cardInclude, reviewSummary };
