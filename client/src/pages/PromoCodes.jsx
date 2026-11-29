import { useState } from 'react';
import { Plus, Ticket, Pencil, Trash2 } from 'lucide-react';
import { api } from '../api';
import { Badge, Button, Empty, Field, Modal, PageHeader, Spinner, useLoad, useToast } from '../ui';

const KIND = { percent: 'Процент', fixed: 'Сумма, ₽', delivery: 'Бесплатная доставка' };
const money = (v) => Math.round(v || 0).toLocaleString('ru-RU') + ' ₽';
const day = (v) => (v ? new Date(v).toLocaleDateString('ru-RU') : '');
const dateInput = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
const EMPTY = { code: '', kind: 'percent', value: 10, minTotal: 0, startsAt: '', endsAt: '', maxUses: '', perCustomer: 1, active: true, note: '' };

function state(p) {
  const now = Date.now();
  if (!p.active) return <Badge>Отключён</Badge>;
  if (p.endsAt && new Date(p.endsAt).getTime() < now) return <Badge color="amber">Истёк</Badge>;
  if (p.startsAt && new Date(p.startsAt).getTime() > now) return <Badge color="amber">Ещё не начался</Badge>;
  if (p.maxUses && p.uses >= p.maxUses) return <Badge color="amber">Исчерпан</Badge>;
  return <Badge color="green">Действует</Badge>;
}
const what = (p) => (p.kind === 'percent' ? `−${p.value}%` : p.kind === 'fixed' ? `−${money(p.value)}` : 'доставка 0 ₽');

export default function PromoCodes() {
  const toast = useToast();
  const { data, loading, reload } = useLoad('/promo-codes');
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      // окончание — включительно: до конца выбранного дня
      const body = { ...edit, endsAt: edit.endsAt ? edit.endsAt + 'T23:59:59' : '', startsAt: edit.startsAt ? edit.startsAt + 'T00:00:00' : '' };
      await api(edit.id ? '/promo-codes/' + edit.id : '/promo-codes', { method: edit.id ? 'PUT' : 'POST', body });
      toast('Промокод сохранён'); setEdit(null); reload();
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };
  const remove = async (p) => {
    if (!confirm(`Удалить промокод ${p.code}?`)) return;
    const r = await api('/promo-codes/' + p.id, { method: 'DELETE' });
    toast(r.deactivated ? 'Промокод уже применяли — он отключён, история сохранена' : 'Удалён'); reload();
  };
  const set = (k) => (e) => setEdit({ ...edit, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  return (
    <div>
      <PageHeader title="Промокоды" subtitle="Скидки для покупателей интернет-магазина">
        <Button icon={Plus} onClick={() => setEdit({ ...EMPTY })}>Новый промокод</Button>
      </PageHeader>
      {loading && !data ? <Spinner /> : !data?.length ? (
        <Empty icon={Ticket} title="Промокодов пока нет" text="Создайте код — покупатель введёт его при оформлении заказа и получит скидку." />
      ) : (
        <div className="card divide-y divide-slate-100">
          {data.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2"><span className="font-mono text-base font-bold">{p.code}</span><span className="font-semibold text-indigo-600">{what(p)}</span>{state(p)}</div>
                <div className="mt-0.5 text-xs text-slate-500">
                  {[p.minTotal > 0 && `от ${money(p.minTotal)}`, p.startsAt && `с ${day(p.startsAt)}`, p.endsAt && `по ${day(p.endsAt)}`,
                    `применён ${p.uses}${p.maxUses ? ` из ${p.maxUses}` : ''}`, p.perCustomer ? `${p.perCustomer} раз на покупателя` : 'без ограничения на покупателя', p.note].filter(Boolean).join(' · ')}
                </div>
              </div>
              <div className="text-right text-xs text-slate-500">{p.orders} заказ. на {money(p.revenue)}<br />скидка {money(p.discountSum)}</div>
              <div className="flex gap-1">
                <Button variant="ghost" size="sm" icon={Pencil} onClick={() => setEdit({ ...p, startsAt: dateInput(p.startsAt), endsAt: dateInput(p.endsAt), maxUses: p.maxUses ?? '', note: p.note || '' })} aria-label="Изменить" />
                <Button variant="ghost" size="sm" icon={Trash2} onClick={() => remove(p)} aria-label="Удалить" />
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal open={Boolean(edit)} onClose={() => setEdit(null)} title={edit?.id ? 'Промокод ' + edit.code : 'Новый промокод'}
        footer={<><Button variant="secondary" onClick={() => setEdit(null)}>Отмена</Button><Button type="submit" form="promo-form" loading={busy}>Сохранить</Button></>}>
        {edit && (
          <form id="promo-form" onSubmit={save} className="grid gap-3 sm:grid-cols-2">
            <Field label="Код *"><input required className="input font-mono uppercase" value={edit.code} onChange={(e) => setEdit({ ...edit, code: e.target.value.toUpperCase().replace(/\s/g, '') })} placeholder="ЛУНАРА10" /></Field>
            <Field label="Тип скидки">
              <select className="input" value={edit.kind} onChange={set('kind')}>{Object.entries(KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            </Field>
            {edit.kind !== 'delivery' && <Field label={edit.kind === 'percent' ? 'Скидка, %' : 'Скидка, ₽'}><input required type="number" min="1" max={edit.kind === 'percent' ? 100 : undefined} className="input" value={edit.value} onChange={set('value')} /></Field>}
            <Field label="Минимальная сумма товаров, ₽"><input type="number" min="0" className="input" value={edit.minTotal} onChange={set('minTotal')} /></Field>
            <Field label="Действует с"><input type="date" className="input" value={edit.startsAt} onChange={set('startsAt')} /></Field>
            <Field label="Действует по (включительно)"><input type="date" className="input" value={edit.endsAt} onChange={set('endsAt')} /></Field>
            <Field label="Всего применений (пусто — без лимита)"><input type="number" min="1" className="input" value={edit.maxUses} onChange={set('maxUses')} /></Field>
            <Field label="Раз на одного покупателя (0 — без лимита)"><input type="number" min="0" className="input" value={edit.perCustomer} onChange={set('perCustomer')} /></Field>
            <Field label="Заметка (видна только вам)" className="sm:col-span-2"><input className="input" value={edit.note} onChange={set('note')} placeholder="Например: для подписчиков ВК" /></Field>
            <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={edit.active} onChange={set('active')} /> Активен</label>
          </form>
        )}
      </Modal>
    </div>
  );
}
