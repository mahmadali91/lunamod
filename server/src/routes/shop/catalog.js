// Витрина: каталог, карточка товара, документы, доставка, корзина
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
// ---------- витрина ----------
async function stockWhere(s) { return s.warehouseId ? { warehouseId: Number(s.warehouseId) } : {}; }
const { slugify } = require('../products');
const { reviewSummary } = require('./community');
const { reservedMap } = require('../../shop/loyalty');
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
    bonus: s.bonusEnabled === '1' ? { percent: Number(s.bonusPercent) || 0, maxPayPercent: Number(s.bonusMaxPayPercent) || 0 } : null,
    promo: (await prisma.promoCode.count({ where: { active: true } })) > 0,
    stores: (await prisma.warehouse.findMany({ where: { active: true, storeVisible: true }, orderBy: { id: 'asc' }, select: { id: true, name: true, address: true, storeHours: true } }))
      .map((w) => ({ id: w.id, name: w.name, address: w.address || '', hours: w.storeHours || '' })),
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
// наличие карточки (по размерам) в магазинах, где можно забрать заказ; за вычетом отложенного под заказы
r.get('/products/:id(\\d+)/stores', ah(async (req, res) => {
  const s = await getShopSettings();
  const stores = await prisma.warehouse.findMany({ where: { active: true, storeVisible: true }, orderBy: { id: 'asc' } });
  if (!stores.length) return res.json([]);
  const card = await prisma.product.findUnique({ where: { id: Number(req.params.id) }, select: { id: true, parentId: true } });
  if (!card) throw new HttpError(404, 'Товар не найден');
  const cardId = card.parentId || card.id;
  const variants = await prisma.product.findMany({ where: { OR: [{ id: cardId }, { parentId: cardId }], active: true }, select: { id: true, parentId: true, size: true, sizeRu: true, stocks: { select: { warehouseId: true, quantity: true } } }, orderBy: { id: 'asc' } });
  const sized = variants.filter((v) => v.parentId); // у карточки с размерами остаток лежит на размерах
  const list = sized.length ? sized : variants;
  const def = s.warehouseId ? Number(s.warehouseId) : null;
  const out = [];
  for (const w of stores) {
    const reserved = await reservedMap(prisma, list.map((v) => v.id), { warehouseId: w.id, defaultWarehouseId: def });
    const sizes = list.map((v) => ({ productId: v.id, size: v.size || '', sizeRu: v.sizeRu || '', qty: Math.max(0, (v.stocks.find((x) => x.warehouseId === w.id)?.quantity || 0) - (reserved.get(v.id) || 0)) }));
    out.push({ id: w.id, name: w.name, address: w.address || '', hours: w.storeHours || '', sizes, total: sizes.reduce((a, x) => a + x.qty, 0) });
  }
  res.json(out);
}));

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


module.exports = { router: r, socialLinks, productWhere, publicProduct, cardInclude, cartInfo, parseLines };
