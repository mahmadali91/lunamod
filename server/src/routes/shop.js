// Публичное API интернет-магазина (/api/shop) — собрано из частей в routes/shop/:
//   common.js — вход покупателя (токен), почтовые коды; catalog.js — витрина, доставка, корзина;
//   orders.js — заказы и оплата; account.js — регистрация, вход, профиль, избранное; community.js — отзывы, чат, push, посещения
const express = require('express');
const catalog = require('./shop/catalog');
const orders = require('./shop/orders');
const account = require('./shop/account');
const community = require('./shop/community');
const { normPhone } = require('./shop/common');

const r = express.Router();
r.use((req, res, next) => { require('../jobs').run(); next(); });
r.use(catalog.router);
r.use(orders.router);
r.use(account.router);
r.use(community.router);

module.exports = {
  router: r, normPhone, applyPaymentStatus: orders.applyPaymentStatus, socialLinks: catalog.socialLinks, productWhere: catalog.productWhere,
  publicProduct: catalog.publicProduct, cardInclude: catalog.cardInclude, reviewSummary: community.reviewSummary,
};
