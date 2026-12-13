'use strict';

(() => {
  const field = (id) => document.getElementById(id);
  const dialog = field('account');
  const openButton = field('open-account');
  const emailForm = field('account-email-form');
  const codeForm = field('account-code-form');
  const codeDetails = field('account-code-details');
  const resendButton = field('edit-email');
  const codeButton = field('send-code');
  const logoutButton = field('account-logout');
  const status = field('account-status');
  const returnTo = 'https://syarte.github.io/fiksipelki-fm/';
  let config;
  let session;
  let pendingEmail = '';
  let sending = false;

  const callback = new URLSearchParams(location.hash.slice(1));
  const callbackToken = callback.get('access_token');
  const callbackError = callback.get('error_code') || callback.get('error');
  if (callbackToken || callbackError) history.replaceState(null, '', location.pathname + location.search);

  const configReady = fetch('./account-config.json', { cache: 'no-store' }).then(async (response) => {
    if (!response.ok) return;
    const data = await response.json();
    if (/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(data.url) &&
        /^sb_publishable_[\w-]+$/.test(data.publishableKey)) config = data;
  }).catch(() => {});

  function drawAccount() {
    emailForm.hidden = Boolean(session || pendingEmail);
    codeDetails.hidden = Boolean(session) || !pendingEmail;
    resendButton.hidden = Boolean(session) || !pendingEmail;
    logoutButton.hidden = !session;
    codeButton.disabled = !config;
    openButton.textContent = session ? 'Аккаунт' : 'Войти';
  }

  async function auth(path, body, token) {
    const headers = { apikey: config.publishableKey, 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(config.url + '/auth/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers, body: JSON.stringify(body), cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(15000)
    });
    if (response.status === 429) throw new Error('Слишком много попыток. Попробуй чуть позже.');
    if (!response.ok) {
      throw new Error(path === 'verify' ? 'Проверь код из письма или запроси новый.'
        : 'Не удалось выполнить запрос. Попробуй ещё раз.');
    }
    return response.json().catch(() => ({}));
  }

  async function run(action) {
    if (!config || sending) return;
    sending = true;
    dialog.setAttribute('aria-busy', 'true');
    status.textContent = 'Подождите…';
    try {
      await action();
    } catch (error) {
      status.textContent = error.message || 'Не удалось подключиться.';
    } finally {
      sending = false;
      dialog.removeAttribute('aria-busy');
      drawAccount();
    }
  }

  openButton.addEventListener('click', async () => {
    if (!dialog.open) dialog.showModal();
    if (!config && !session) status.textContent = 'Проверяем настройки входа…';
    await configReady;
    if (!config) status.textContent = 'Вход по почте ещё не подключён.';
    drawAccount();
  });
  field('close-account').addEventListener('click', () => dialog.close());
  if (callbackToken || callbackError) {
    void configReady.then(() => {
      if (!dialog.open) dialog.showModal();
      if (!config || callbackError || !callbackToken) {
        status.textContent = 'Ссылка входа не сработала. Запроси новое письмо.';
        drawAccount();
        return;
      }
      void run(async () => {
        const user = await auth('user', undefined, callbackToken);
        if (!user.email) throw new Error('Не удалось подтвердить вход.');
        session = { email: user.email, token: callbackToken };
        status.textContent = 'Ты вошёл как ' + session.email + '.';
      });
    });
  }
  emailForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const email = field('account-email').value.trim();
      const request = 'otp?' + new URLSearchParams({ redirect_to: returnTo });
      await auth(request, { email, create_user: true, gotrue_meta_security: {} });
      pendingEmail = email;
      status.textContent = 'Проверь почту ' + email + '. Нажми Sign in в письме. Если откроется 404, добавь fiksipelki-fm/ перед знаком # в адресе.';
    });
  });
  codeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const result = await auth('verify', { email: pendingEmail, token: field('account-code').value.trim(), type: 'email' });
      if (!result.access_token || !result.user?.email) throw new Error('Не удалось открыть сессию.');
      session = { email: result.user.email, token: result.access_token };
      pendingEmail = '';
      codeForm.reset();
      status.textContent = 'Ты вошёл как ' + session.email + '.';
    });
  });
  resendButton.addEventListener('click', () => {
    if (sending) return;
    pendingEmail = '';
    codeForm.reset();
    status.textContent = '';
    drawAccount();
    field('account-email').focus();
  });
  logoutButton.addEventListener('click', () => {
    void run(async () => {
      const token = session.token;
      session = undefined;
      emailForm.reset();
      await auth('logout?scope=local', {}, token).catch(() => {});
      status.textContent = 'Ты вышел из аккаунта.';
    });
  });
})();
