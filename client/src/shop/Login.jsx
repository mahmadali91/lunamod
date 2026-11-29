import { useEffect, useRef, useState } from 'react';
import { X, Mail, Loader2, Lock, Eye, EyeOff } from 'lucide-react';
import { Link } from 'react-router-dom';
import { shopApi } from './api';
import { useShop } from './store';
import { solveCaptcha } from '../captcha';

const inputCls = 'w-full rounded-2xl border border-slate-300 py-3.5 pr-4 pl-11 text-base outline-none focus:border-slate-900';

/**
 * Вход в аккаунт покупателя:
 *  — «Вход»: email + пароль;
 *  — «Регистрация»: email + пароль, кабинет работает сразу, почту можно подтвердить потом в профиле;
 *  — «Вход по коду из письма»: без пароля (и если пароль забыли).
 */
export default function LoginModal() {
  const { loginOpen, setLoginOpen, auth, notify } = useShop();
  const [mode, setMode] = useState('login'); // login | register | code
  const [step, setStep] = useState('input'); // для входа по коду: input | code
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [show, setShow] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needCaptcha, setNeedCaptcha] = useState(false);
  const [wait, setWait] = useState(0);
  const [consent, setConsent] = useState(false);
  const codeRef = useRef(null);

  useEffect(() => {
    if (loginOpen) { setMode('login'); setStep('input'); setCode(''); setError(''); setConsent(false); setPassword(''); setNeedCaptcha(false); }
  }, [loginOpen]);
  useEffect(() => { if (wait <= 0) return; const t = setTimeout(() => setWait(wait - 1), 1000); return () => clearTimeout(t); }, [wait]);
  useEffect(() => { if (step === 'code') codeRef.current?.focus(); }, [step]);
  if (!loginOpen) return null;

  const close = () => setLoginOpen(null);
  const normEmail = email.trim().toLowerCase();
  const validEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normEmail);
  const switchMode = (m) => { setMode(m); setStep('input'); setError(''); setNeedCaptcha(false); };

  const done = (r, msg) => {
    auth.login(r.token, r.customer);
    notify(msg);
    const then = loginOpen.then;
    close();
    then?.();
  };

  const login = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const body = { email: normEmail, password, ...(needCaptcha ? { captcha: await solveCaptcha() } : {}) };
      done(await shopApi('/auth/login', { method: 'POST', body }), 'Вы вошли');
    } catch (err) {
      if (err.data?.captcha || /робот/.test(err.message)) { setNeedCaptcha(true); setError('Проверка от роботов — нажмите «Войти» ещё раз'); }
      else setError(err.message);
    } finally { setBusy(false); }
  };

  const register = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const captcha = await solveCaptcha();
      const r = await shopApi('/auth/register', { method: 'POST', body: { email: normEmail, password, name: name.trim(), consent, captcha } });
      done(r, r.verifySent ? 'Аккаунт создан. Подтвердить почту можно в профиле — код уже в письме' : 'Аккаунт создан. Почту можно подтвердить позже в профиле');
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  const request = async (e) => {
    e?.preventDefault();
    setBusy(true); setError('');
    try {
      const captcha = await solveCaptcha();
      await shopApi('/auth/email/request-code', { method: 'POST', body: { email: normEmail, captcha } });
      setStep('code'); setWait(60);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  const verify = async (value = code) => {
    setBusy(true); setError('');
    try {
      const r = await shopApi('/auth/email/verify', { method: 'POST', body: { email: normEmail, code: value, consent } });
      done(r, r.passwordReset ? 'Почта подтверждена. Задайте новый пароль в профиле' : 'Вы вошли');
    } catch (err) { setError(err.message); setCode(''); } finally { setBusy(false); }
  };

  const emailField = (
    <div className="relative">
      <Mail size={18} className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-slate-400" />
      <input autoFocus type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.ru" className={inputCls} />
    </div>
  );
  const passwordField = (
    <div className="relative">
      <Lock size={18} className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-slate-400" />
      <input type={show ? 'text' : 'password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)}
        placeholder={mode === 'register' ? 'Придумайте пароль (от 8 символов)' : 'Пароль'} className={inputCls + ' pr-12'} />
      <button type="button" onClick={() => setShow(!show)} className="absolute top-1/2 right-3 -translate-y-1/2 p-1 text-slate-400" aria-label={show ? 'Скрыть пароль' : 'Показать пароль'}>{show ? <EyeOff size={18} /> : <Eye size={18} />}</button>
    </div>
  );
  const consentBox = (
    <label className="flex items-start gap-2.5 text-sm text-slate-600">
      <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-slate-900" />
      <span>Даю <Link to="/legal/consent" target="_blank" className="underline">согласие на обработку персональных данных</Link> и принимаю <Link to="/legal/privacy" target="_blank" className="underline">политику конфиденциальности</Link></span>
    </label>
  );
  const submitBtn = (label, disabled) => (
    <button disabled={busy || disabled} className="flex w-full items-center justify-center gap-2 rounded-2xl bg-slate-900 py-3.5 font-semibold text-white disabled:opacity-40">
      {busy && <Loader2 size={18} className="animate-spin" />} {label}
    </button>
  );
  const title = mode === 'register' ? 'Регистрация' : mode === 'code' ? (step === 'code' ? 'Введите код' : 'Вход по коду из письма') : 'Вход';

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/50 sm:items-center" onMouseDown={close}>
      <div className="w-full max-w-sm rounded-t-3xl bg-white p-6 shadow-2xl sm:rounded-3xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-xl font-bold">{title}</h2>
          <button onClick={close} className="rounded-full p-1.5 text-slate-400 hover:bg-slate-100" aria-label="Закрыть"><X size={20} /></button>
        </div>

        {mode !== 'code' && (
          <div className="mb-4 flex rounded-2xl bg-slate-100 p-1 text-sm font-medium">
            <button type="button" onClick={() => switchMode('login')} className={`flex-1 rounded-xl py-2 ${mode === 'login' ? 'bg-white shadow-sm' : 'text-slate-500'}`}>Вход</button>
            <button type="button" onClick={() => switchMode('register')} className={`flex-1 rounded-xl py-2 ${mode === 'register' ? 'bg-white shadow-sm' : 'text-slate-500'}`}>Регистрация</button>
          </div>
        )}

        {mode === 'login' && (
          <form onSubmit={login} className="space-y-3">
            {emailField}
            {passwordField}
            {error && <p className="text-sm text-rose-600">{error}</p>}
            {submitBtn('Войти', !validEmail || !password)}
            <button type="button" onClick={() => switchMode('code')} className="w-full text-sm text-slate-500 underline">Забыли пароль? Войти по коду из письма</button>
          </form>
        )}

        {mode === 'register' && (
          <form onSubmit={register} className="space-y-3">
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="Как к вам обращаться (необязательно)" className="w-full rounded-2xl border border-slate-300 px-4 py-3.5 text-base outline-none focus:border-slate-900" />
            {emailField}
            {passwordField}
            <p className="text-xs text-slate-500">Кабинет заработает сразу. Подтвердить почту можно позже в профиле — телефон укажете при оформлении заказа.</p>
            {consentBox}
            {error && <p className="text-sm text-rose-600">{error}</p>}
            {submitBtn(busy ? 'Создаём аккаунт…' : 'Зарегистрироваться', !validEmail || password.length < 8 || !consent)}
          </form>
        )}

        {mode === 'code' && step === 'input' && (
          <form onSubmit={request} className="space-y-4">
            <p className="text-sm text-slate-500">Пришлём код на email. Если аккаунта нет — он создастся. Если вы регистрировались с паролем — после входа задайте новый пароль в профиле.</p>
            {emailField}
            {consentBox}
            {error && <p className="text-sm text-rose-600">{error}</p>}
            {submitBtn(busy ? 'Проверяем и отправляем…' : 'Получить код', !consent || !validEmail)}
            <button type="button" onClick={() => switchMode('login')} className="w-full text-sm text-slate-500 underline">Войти по паролю</button>
          </form>
        )}

        {mode === 'code' && step === 'code' && (
          <div className="space-y-4">
            <p className="text-sm text-slate-500">
              Код отправлен на {normEmail}{' '}
              <button onClick={() => { setStep('input'); setError(''); }} className="text-slate-900 underline">изменить</button>
            </p>
            <input ref={codeRef} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code}
              onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 6); setCode(v); if (v.length === 6) verify(v); }}
              className="w-full rounded-2xl border border-slate-300 py-3.5 text-center text-3xl font-semibold tracking-[0.35em] outline-none focus:border-slate-900" placeholder="······" />
            {error && <p className="text-sm text-rose-600">{error}</p>}
            {busy && <div className="flex justify-center"><Loader2 className="animate-spin text-slate-400" /></div>}
            <button disabled={wait > 0 || busy} onClick={request} className="w-full text-sm text-slate-500 disabled:opacity-60">{wait > 0 ? `Отправить код повторно через ${wait} с` : 'Отправить код ещё раз'}</button>
          </div>
        )}
      </div>
    </div>
  );
}
