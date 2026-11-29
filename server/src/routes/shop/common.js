// Публичное API интернет-магазина: каталог, вход по email, заказы, оплата Т-Банк
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../../db');
const captcha = require('../../captcha');
const { pushEndpointOk } = require('../../notify');
const { ah, HttpError, nextNumber, num, str, like, articleOf, idOfArticle, fillImages, clientIp, limiter } = require('../../util');
const bcrypt = require('bcryptjs');
const { getShopSettings, tbankReady } = require('../../shop/settings');
const tbank = require('../../shop/tbank');
const delivery = require('../../shop/delivery');
const legal = require('../../shop/legal');
const { notifyAdmins, getVapid } = require('../../notify');
const chat = require('../../chat');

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
const avatarUpload = require('../../avatar');
const mail = require('../../shop/mail');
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

module.exports = { SECRET, round, normPhone, hashCode, ipOf, customerAuth, customerToken, avatarUpload, mail, hashEmail, normEmail, emailReady, emailCodeLimits, emailFailsLimit, sendEmailCode };
