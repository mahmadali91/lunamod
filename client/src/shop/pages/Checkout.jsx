import { useEffect, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { Banknote, CreditCard, Loader2, QrCode, Tag, Gift, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import DeliveryPicker from '../DeliveryPicker';
import { shopApi } from '../api';
import { useShop } from '../store';
import { ecommerce } from '../metrika';
import Img from '../Img';

function Option({ active, onClick, icon: Icon, title, sub }) {
  return (
    <button type="button" onClick={onClick} className={`flex w-full items-start gap-3 rounded-2xl border-2 p-4 text-left transition ${active ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-300'}`}>
      <Icon className="mt-0.5 shrink-0" size={20} /><div><div className="font-semibold">{title}</div>{sub && <div className="text-sm text-slate-500">{sub}</div>}</div>
    </button>
  );
}

export default function Checkout() {
  const { config, cart, money, auth, notify } = useShop();
  useEffect(() => { cart.check(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const navigate = useNavigate();
  const pay = config.payments;
  const [f, setF] = useState({ name: '', phone: '', paymentMethod: pay.sbp ? 'sbp' : pay.tbank ? 'tbank' : 'cash', comment: '' });
  const [dl, setDl] = useState({ ready: false });
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [promoInput, setPromoInput] = useState('');
  const [promo, setPromo] = useState(null); // { code, kind, discount }
  const [promoErr, setPromoErr] = useState('');
  const [promoBusy, setPromoBusy] = useState(false);
  const [useBonus, setUseBonus] = useState(false);
  useEffect(() => { if (auth.me) setF((x) => ({ ...x, name: x.name || auth.me.name || '', phone: x.phone || (auth.me.phone ? '+' + auth.me.phone : '') })); }, [auth.me]);
  if (!auth.me) return <Navigate to="/cart" replace />;
  if (!cart.items.length) return <Navigate to="/cart" replace />;

  const deliveryPrice = dl.price ?? null;
  const lines = cart.items.map((i) => ({ productId: i.id, quantity: i.quantity }));
  // скидка: для «бесплатной доставки» — стоимость доставки, иначе — от суммы товаров (сервер всё пересчитает)
  const discount = !promo ? 0 : promo.kind === 'delivery' ? (deliveryPrice || 0) : promo.discount;
  const goodsAfter = cart.total - (promo && promo.kind !== 'delivery' ? promo.discount : 0);
  const bonusCfg = config.bonus;
  const balance = Math.floor(auth.me.bonusBalance || 0);
  const bonusMax = bonusCfg ? Math.max(0, Math.floor(Math.min(balance, goodsAfter * bonusCfg.maxPayPercent / 100))) : 0;
  const bonus = useBonus ? bonusMax : 0;
  const total = Math.max(0, cart.total + (deliveryPrice || 0) - discount - bonus);

  const applyPromo = async () => {
    setPromoBusy(true); setPromoErr('');
    try { setPromo(await shopApi('/promo/check', { method: 'POST', body: { code: promoInput, items: lines, deliveryPrice: deliveryPrice || 0 } })); }
    catch (err) { setPromo(null); setPromoErr(err.message); } finally { setPromoBusy(false); }
  };

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const r = await shopApi('/orders', { method: 'POST', body: { ...f, items: lines, delivery: dl.methodId, deliveryTo: dl.to, agree, promoCode: promo?.code || '', bonus } });
      ecommerce('purchase', cart.items.map((i) => ({ id: i.id, name: i.name, price: i.price, quantity: i.quantity })), { id: r.order.number || r.order.id, revenue: r.order.total });
      // онлайн-оплата: товары остаются в корзине, пока банк не подтвердит оплату
      const online = ['tbank', 'sbp'].includes(r.order.paymentMethod) && r.order.paymentStatus !== 'paid';
      if (online) cart.waitPayment(r.order.id); else cart.clear();
      if (r.paymentUrl) { window.location.href = r.paymentUrl; return; }
      if (r.paymentError) notify(r.paymentError, 'error');
      navigate(`/order/${r.order.id}?new=1`);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="mx-auto max-w-5xl px-4 pt-8">
      <h1 className="mb-6 text-3xl font-semibold tracking-tight">Оформление заказа</h1>
      <div className="grid gap-8 lg:grid-cols-3">
        <div className="space-y-8 lg:col-span-2">
          <section>
            <h2 className="mb-3 text-lg font-semibold">Получатель</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Имя" className="rounded-2xl border border-slate-300 px-4 py-3 outline-none focus:border-slate-900" />
              <input required value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} inputMode="tel" placeholder="Телефон +7 900 000-00-00" className="rounded-2xl border border-slate-300 px-4 py-3 outline-none focus:border-slate-900" />
            </div>
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">Доставка</h2>
            <DeliveryPicker items={lines} subtotal={cart.total} initialAddress={auth.me.address} onChange={setDl} />
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">Оплата</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {pay.sbp && <Option active={f.paymentMethod === 'sbp'} onClick={() => setF({ ...f, paymentMethod: 'sbp' })} icon={QrCode} title="СБП" sub="по QR-коду или в приложении банка, без комиссии" />}
              {pay.tbank && <Option active={f.paymentMethod === 'tbank'} onClick={() => setF({ ...f, paymentMethod: 'tbank' })} icon={CreditCard} title="Онлайн картой" sub="банковская карта или T-Pay (Т-Банк)" />}
              {pay.cash && <Option active={f.paymentMethod === 'cash'} onClick={() => setF({ ...f, paymentMethod: 'cash' })} icon={Banknote} title="При получении" sub="наличными или картой" />}
            </div>
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">Комментарий</h2>
            <textarea rows={2} value={f.comment} onChange={(e) => setF({ ...f, comment: e.target.value })} placeholder="Например, удобное время доставки" className="w-full rounded-2xl border border-slate-300 px-4 py-3 outline-none focus:border-slate-900" />
          </section>
        </div>
        <div className="h-fit rounded-3xl bg-slate-50 p-6 lg:sticky lg:top-24">
          <div className="space-y-2 text-sm">
            {cart.items.map((i) => <div key={i.id} className="flex items-center gap-3"><div className="h-12 w-9 shrink-0 overflow-hidden rounded-md bg-slate-100"><Img src={i.image} icon={14} /></div><span className="min-w-0 flex-1 text-slate-600">{i.name} × {i.quantity}</span><span className="shrink-0">{money(i.price * i.quantity)}</span></div>)}
          </div>
          <div className="mt-4 space-y-1 border-t border-slate-200 pt-4 text-sm">
            <div className="flex justify-between"><span className="text-slate-600">Товары</span><span>{money(cart.total)}</span></div>
            <div className="flex justify-between"><span className="text-slate-600">Доставка{dl.days ? ` (${dl.days})` : ''}</span><span>{deliveryPrice === null ? '—' : deliveryPrice ? money(deliveryPrice) : 'бесплатно'}</span></div>
            {discount > 0 && <div className="flex justify-between text-emerald-700"><span>Промокод {promo.code}</span><span>−{money(discount)}</span></div>}
            {bonus > 0 && <div className="flex justify-between text-emerald-700"><span>Баллами</span><span>−{money(bonus)}</span></div>}
          </div>
          {config.promo && (
            <div className="mt-4">
              {promo ? (
                <div className="flex items-center gap-2 rounded-2xl bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
                  <Tag size={16} className="shrink-0" /><span className="flex-1">Промокод <b>{promo.code}</b> применён{promo.kind === 'delivery' ? ' — доставка бесплатно' : ''}</span>
                  <button type="button" onClick={() => { setPromo(null); setPromoInput(''); }} className="rounded-full p-1 hover:bg-emerald-100" aria-label="Убрать промокод"><X size={16} /></button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <input value={promoInput} onChange={(e) => setPromoInput(e.target.value.toUpperCase())} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (promoInput.trim()) applyPromo(); } }}
                    placeholder="Промокод" autoComplete="off" className="min-w-0 flex-1 rounded-2xl border border-slate-300 bg-white px-4 py-2.5 text-sm uppercase outline-none focus:border-slate-900" />
                  <button type="button" disabled={!promoInput.trim() || promoBusy} onClick={applyPromo} className="shrink-0 rounded-2xl border border-slate-900 px-4 text-sm font-semibold disabled:opacity-40">{promoBusy ? <Loader2 size={16} className="animate-spin" /> : 'Применить'}</button>
                </div>
              )}
              {promoErr && <p className="mt-1.5 text-xs text-rose-600">{promoErr}</p>}
            </div>
          )}
          {bonusCfg && (
            <label className={`mt-3 flex items-start gap-2.5 rounded-2xl bg-white p-3 text-sm ${bonusMax ? '' : 'opacity-60'}`}>
              <input type="checkbox" disabled={!bonusMax} checked={useBonus && bonusMax > 0} onChange={(e) => setUseBonus(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-slate-900" />
              <span><span className="flex items-center gap-1.5 font-medium"><Gift size={15} />Списать баллы{bonusMax ? `: ${bonusMax}` : ''}</span>
                <span className="block text-xs text-slate-500">На счёте {balance} б. · можно оплатить до {bonusCfg.maxPayPercent}% товаров · за этот заказ начислим ~{Math.floor((goodsAfter - bonus) * bonusCfg.percent / 100)} б.</span></span>
            </label>
          )}
          <div className="mt-3 flex justify-between text-lg font-semibold"><span>Итого</span><span>{money(total)}</span></div>
          <label className="mt-4 flex items-start gap-2.5 text-xs text-slate-600">
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-slate-900" />
            <span>Согласен с <Link to="/legal/offer" target="_blank" className="underline">условиями продажи</Link> и <Link to="/legal/returns" target="_blank" className="underline">условиями возврата</Link></span>
          </label>
          {error && <p className="mt-3 text-sm text-rose-600">{error}</p>}
          <button disabled={busy || !agree || !dl.ready} className="mt-5 flex w-full items-center justify-center gap-2 rounded-full bg-slate-900 py-3.5 font-semibold text-white hover:bg-slate-800 disabled:opacity-50">
            {busy && <Loader2 size={18} className="animate-spin" />}{f.paymentMethod === 'cash' ? 'Подтвердить заказ' : 'Перейти к оплате'}
          </button>
        </div>
      </div>
    </form>
  );
}
