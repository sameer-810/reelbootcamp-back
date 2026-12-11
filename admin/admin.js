// NF Skills admin dashboard. Same-origin with the API; every write sends the session's CSRF token.
// All data is rendered with textContent (never innerHTML), so participant input cannot inject markup.

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/** h('tag.class', { attr }, ...children): children may be strings, nodes, arrays, null. */
function h(spec, attrs = {}, ...kids) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

/** Like el.replaceChildren(), but skips null/false and flattens arrays the way h() does. */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));

const inr = (paise) => (paise === null || paise === undefined ? '—' : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: paise % 100 ? 2 : 0 }).format(paise / 100));
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) : '—');
const pill = (status) => h(`span.pill.pill--${String(status ?? 'unknown').replace(/[^a-z_]/g, '')}`, { text: String(status ?? '—').replace('_', ' ') });
const dash = (v) => (v === null || v === undefined || v === '' ? '—' : v);

let me = null;
let csrf = '';

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (method !== 'GET') headers['X-CSRF-Token'] = csrf;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  const data = await res.json().catch(() => ({ success: false, message: 'Unexpected response from the server.' }));
  if (res.status === 401 && path !== '/api/admin/login') { showLogin(data.message); throw Object.assign(new Error(data.message), { silent: true }); }
  if (!data.success) throw Object.assign(new Error(data.message || 'Request failed.'), { errors: data.errors, status: res.status });
  return data.data;
}

function toast(message, error = false) {
  const t = $('[data-toast]');
  t.textContent = message;
  t.classList.toggle('is-error', error);
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
}
const fail = (error) => { if (!error.silent) toast(error.message, true); };

/* ---------------- auth ---------------- */
function showLogin(message = '') {
  me = null; csrf = '';
  $('[data-view="app"]').hidden = true;
  $('[data-view="login"]').hidden = false;
  $('[data-login-err]').textContent = message && message !== 'Please sign in.' ? message : '';
  $('[data-login] input[name="email"]').focus();
}

function showApp(admin, token) {
  me = admin; csrf = token;
  $('[data-me-name]').textContent = admin.name || admin.email;
  $('[data-me-role]').textContent = admin.role === 'admin' ? 'Administrator' : 'Viewer (read-only)';
  for (const el of $$('[data-role="admin"]')) el.hidden = admin.role !== 'admin';
  $('[data-view="login"]').hidden = true;
  $('[data-view="app"]').hidden = false;
  route();
}

$('[data-login]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const btn = form.querySelector('button');
  btn.disabled = true;
  $('[data-login-err]').textContent = '';
  try {
    const data = await api('/api/admin/login', { method: 'POST', body: { email: form.email.value, password: form.password.value } });
    form.password.value = '';
    showApp(data.admin, data.csrf);
  } catch (error) {
    $('[data-login-err]').textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});

$('[data-logout]').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

/* ---------------- routing ---------------- */
const PAGES = { overview: renderOverview, registrations: renderRegistrations, payments: renderPayments, bootcamp: renderBootcamp, audit: renderAudit };
function route() {
  if (!me) return;
  let name = location.hash.slice(1).split('?')[0] || 'overview';
  if (!PAGES[name] || (name === 'audit' && me.role !== 'admin')) name = 'overview';
  for (const a of $$('[data-nav]')) {
    if (a.dataset.nav === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  for (const s of $$('[data-page]')) s.hidden = s.dataset.page !== name;
  PAGES[name]($(`[data-page="${name}"]`)).catch(fail);
}
addEventListener('hashchange', route);

/* ---------------- overview ---------------- */
async function renderOverview(root) {
  fill(root, h('p.muted', { text: 'Loading…' }));
  const d = await api('/api/admin/dashboard');
  const m = d.metrics;
  const tile = (value, label, note) => h('div.tile', {}, h('b', { text: value }), h('span', { text: label }), note ? h('small', { text: note }) : null);
  const reg = d.program.registration;
  fill(root, 
    h('div.head', {},
      h('div', {}, h('h1', { text: 'Overview' }), h('p.muted', { text: `${d.program.name} · registration ${reg.status}${reg.paymentsEnabled ? ' · payments on' : ' · payments off'}${d.program.testMode ? ' · Razorpay TEST mode' : ''}` })),
      me.role === 'admin' ? h('button.btn.btn--ghost', { type: 'button', onclick: reconcileOpen }, 'Re-check open orders with Razorpay') : null),
    d.storage !== 'mongodb' ? h('p.notice', { text: `Storage: ${d.storage}. This is for local development only; production needs MONGODB_URI.` }) : null,
    h('div.tiles', {},
      tile(String(m.totalRegistrations), 'Total registrations', 'Everyone who opened checkout'),
      tile(String(m.confirmed), 'Confirmed participants'),
      tile(String(m.pendingPayments), 'Pending payments', 'Orders not yet paid'),
      tile(String(m.failedAttempts), 'Failed payment attempts'),
      tile(String(m.successfulPayments), 'Successful payments'),
      tile(String(m.refundedPayments), 'Refunded payments', 'Fully refunded'),
      tile(inr(m.grossPaise), 'Gross collected'),
      tile(inr(m.netPaise), 'Net collected', `After ${inr(m.refundedPaise)} refunds, before gateway fees`)),
    h('h2', { text: 'Latest activity' }),
    registrationTable(d.recent));
}

async function reconcileOpen(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const { results } = await api('/api/admin/payments/reconcile-open', { method: 'POST' });
    const confirmed = results.filter((r) => r.state === 'confirmed').length;
    toast(`Checked ${results.length} open order${results.length === 1 ? '' : 's'}: ${confirmed} confirmed by Razorpay.`);
    route();
  } catch (error) { fail(error); } finally { btn.disabled = false; }
}

/* ---------------- registrations ---------------- */
const regState = { q: '', status: '', page: 1 };
function registrationTable(items) {
  if (!items.length) return h('div.table-wrap', {}, h('p.empty', { text: 'No registrations yet.' }));
  return h('div.table-wrap', {}, h('table', {},
    h('thead', {}, h('tr', {}, ['Registration', 'Name', 'Mobile', 'Email', 'Status', 'Amount', 'Updated'].map((t, i) => h(`th${i === 5 ? '.num' : ''}`, { scope: 'col', text: t })))),
    h('tbody', {}, items.map((r) => h('tr', { tabindex: 0, onclick: () => openRegistration(r), onkeydown: (e) => { if (e.key === 'Enter') openRegistration(r); } },
      h('td.mono', { text: r.registrationId }), h('td', { text: dash(r.name) }), h('td', { text: dash(r.phone) }), h('td', { text: dash(r.email) }),
      h('td', {}, pill(r.status)), h('td.num', { text: inr(r.amountPaise) }), h('td', { text: when(r.updatedAt) }))))));
}

async function renderRegistrations(root) {
  const params = new URLSearchParams({ q: regState.q, status: regState.status, page: regState.page, pageSize: 25 });
  const d = await api(`/api/admin/registrations?${params}`);
  const exportHref = `/api/admin/registrations/export?${new URLSearchParams({ q: regState.q, status: regState.status })}`;
  fill(root, 
    h('div.head', {}, h('div', {}, h('h1', { text: 'Registrations' }), h('p.muted', { text: `${d.total} matching` })),
      me.role === 'admin' ? h('a.btn.btn--ghost', { href: exportHref, download: true }, 'Export CSV') : null),
    searchTools(regState, [['', 'All statuses'], ['confirmed', 'Confirmed'], ['pending', 'Pending payment'], ['payment_failed', 'Payment failed'], ['refunded', 'Refunded']],
      'Name, email, mobile, registration ID, payment ID or invoice', () => renderRegistrations(root).catch(fail)),
    registrationTable(d.items),
    pager(d, regState, () => renderRegistrations(root).catch(fail)));
}

function searchTools(state, statuses, placeholder, reload) {
  let timer;
  const q = h('input', { type: 'search', value: state.q, placeholder, 'aria-label': 'Search' });
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.q = q.value.trim(); state.page = 1; reload(); }, 300); });
  const sel = h('select', { 'aria-label': 'Status' }, statuses.map(([v, t]) => h('option', { value: v, selected: state.status === v, text: t })));
  sel.addEventListener('change', () => { state.status = sel.value; state.page = 1; reload(); });
  return h('div.tools', {}, h('label', {}, 'Search', q), h('label.narrow', {}, 'Status', sel));
}

function pager(d, state, reload) {
  const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
  return h('div.pager', {},
    h('span', { text: `Page ${d.page} of ${pages}` }),
    h('button.btn.btn--ghost.btn--sm', { type: 'button', disabled: d.page <= 1, onclick: () => { state.page -= 1; reload(); } }, 'Previous'),
    h('button.btn.btn--ghost.btn--sm', { type: 'button', disabled: d.page >= pages, onclick: () => { state.page += 1; reload(); } }, 'Next'));
}

function openDrawer(title, ...content) {
  $('[data-drawer-title]').textContent = title;
  fill($('[data-drawer-body]'), ...content);
  const d = $('[data-drawer]');
  if (!d.open) d.showModal();
}
$('[data-close]').addEventListener('click', () => $('[data-drawer]').close());

const kv = (pairs) => h('dl.kv', {}, pairs.filter(Boolean).map(([k, v]) => [h('dt', { text: k }), h('dd', {}, v instanceof Node ? v : String(dash(v)))]));

function openRegistration(r) {
  openDrawer(r.name || r.registrationId,
    kv([['Registration ID', h('span.mono', { text: r.registrationId })], ['Status', pill(r.status)], ['Name', r.name], ['Email', r.email], ['Mobile', r.phone],
      ['Occupation', r.occupation], ['Experience', r.experience], ['Reason', r.reason], ['Marketing consent', r.marketing ? 'Yes' : 'No'],
      ['Amount', inr(r.amountPaise)], ['Payment ID', r.paymentId ? h('span.mono', { text: r.paymentId }) : '—'], ['Order ID', r.orderId ? h('span.mono', { text: r.orderId }) : '—'],
      ['Invoice', r.invoiceNo], ['Confirmed', when(r.confirmedAt)], ['First seen', when(r.createdAt)], ['Updated', when(r.updatedAt)]]),
    r.paymentId ? h('div.actions', {},
      h('button.btn.btn--ghost', { type: 'button', onclick: () => openPayment(r.paymentId) }, 'Payment details'),
      h('a.btn.btn--ghost', { href: `/api/admin/invoices/${encodeURIComponent(r.paymentId)}`, target: '_blank', rel: 'noopener' }, 'Open invoice')) : null);
}

/* ---------------- payments ---------------- */
const payState = { q: '', status: '', page: 1 };
async function renderPayments(root) {
  const params = new URLSearchParams({ q: payState.q, status: payState.status, page: payState.page, pageSize: 25 });
  const d = await api(`/api/admin/payments?${params}`);
  const lookup = h('input', { placeholder: 'pay_XXXXXXXXXXXXXX', 'aria-label': 'Razorpay payment ID', spellcheck: 'false', autocomplete: 'off' });
  const reconcileForm = me.role === 'admin' ? h('form.panel', {
    onsubmit: async (e) => {
      e.preventDefault();
      const id = lookup.value.trim();
      if (!/^pay_[A-Za-z0-9]{6,32}$/.test(id)) return toast('Enter a Razorpay payment ID that starts with pay_.', true);
      try {
        const r = await api(`/api/admin/payments/${encodeURIComponent(id)}/reconcile`, { method: 'POST' });
        toast(`Razorpay reports ${r.razorpayStatus}: recorded as ${r.state}.`);
        renderPayments(root).catch(fail);
      } catch (error) { fail(error); }
    },
  }, h('h2', { text: 'Reconcile a payment' }),
  h('p.hint', { text: 'Re-reads the payment from Razorpay and records what Razorpay reports. It cannot mark an unpaid payment as successful.' }),
  h('div.field-row', {}, lookup, h('button.btn.btn--primary', { type: 'submit' }, 'Reconcile'))) : null;
  fill(root, 
    h('div.head', {}, h('div', {}, h('h1', { text: 'Payments' }), h('p.muted', { text: `${d.total} matching` }))),
    reconcileForm,
    searchTools(payState, [['', 'All statuses'], ['captured', 'Captured'], ['failed', 'Failed'], ['refunded', 'Refunded'], ['authorized', 'Authorized'], ['created', 'Created']],
      'Payment ID, order ID, registration ID, name, email, mobile', () => renderPayments(root).catch(fail)),
    d.items.length ? h('div.table-wrap', {}, h('table', {},
      h('thead', {}, h('tr', {}, ['Payment', 'Name', 'Status', 'Amount', 'Refunded', 'Method', 'Date'].map((t, i) => h(`th${[3, 4].includes(i) ? '.num' : ''}`, { scope: 'col', text: t })))),
      h('tbody', {}, d.items.map((p) => h('tr', { tabindex: 0, onclick: () => openPayment(p.paymentId), onkeydown: (e) => { if (e.key === 'Enter') openPayment(p.paymentId); } },
        h('td.mono', { text: p.paymentId }), h('td', { text: dash(p.name) }), h('td', {}, pill(p.status)), h('td.num', { text: inr(p.amountPaise) }),
        h('td.num', { text: p.refundedPaise ? inr(p.refundedPaise) : '—' }), h('td', { text: dash(p.method) }), h('td', { text: when(p.paidAt ?? p.createdAt) }))))))
      : h('div.table-wrap', {}, h('p.empty', { text: 'No payments recorded yet.' })),
    pager(d, payState, () => renderPayments(root).catch(fail)));
}

async function openPayment(paymentId) {
  openDrawer(paymentId, h('p.muted', { text: 'Loading…' }));
  try {
    const d = await api(`/api/admin/payments/${encodeURIComponent(paymentId)}`);
    const p = d.payment ?? {};
    const live = d.live;
    const mismatch = live && p.status && live.status !== p.status;
    fill($('[data-drawer-body]'), 
      mismatch ? h('p.notice', { text: `Razorpay now reports "${live.status}" but the dashboard has "${p.status}". Reconcile to update it.` }) : null,
      h('h3', { text: 'Recorded' }),
      d.payment ? kv([['Status', pill(p.status)], ['Amount', inr(p.amountPaise)], ['Refunded', inr(p.refundedPaise ?? 0)], ['Registration', p.registrationId], ['Name', p.name], ['Email', p.email], ['Mobile', p.phone],
        ['Order ID', p.orderId], ['Invoice', p.invoiceNo], ['Paid at', when(p.paidAt)], ['Failure reason', p.errorReason], ['Updated', when(p.updatedAt)]]) : h('p.muted', { text: 'Not recorded in the dashboard yet.' }),
      h('h3', { text: 'Live from Razorpay' }),
      live ? kv([['Status', pill(live.status)], ['Captured', live.captured ? 'Yes' : 'No'], ['Amount', inr(live.amountPaise)], ['Refunded', inr(live.refundedPaise)],
        ['Method', [live.method, live.bank, live.wallet].filter(Boolean).join(' · ')], ['Gateway fee', inr(live.feePaise)], ['Tax on fee', inr(live.taxPaise)],
        ['Error', live.errorReason], ['Created', when(live.createdAt)]]) : h('p.muted', { text: 'Razorpay is not configured or did not answer.' }),
      d.refunds?.length ? [h('h3', { text: 'Refunds' }), kv(d.refunds.map((r) => [r._id, `${inr(r.amountPaise)} · ${r.status} · ${when(r.createdAt)}`]))] : null,
      h('div.actions', {},
        me.role === 'admin' ? h('button.btn.btn--primary', { type: 'button', onclick: async () => {
          try {
            const r = await api(`/api/admin/payments/${encodeURIComponent(paymentId)}/reconcile`, { method: 'POST' });
            toast(`Razorpay reports ${r.razorpayStatus}: recorded as ${r.state}.`);
            openPayment(paymentId);
          } catch (error) { fail(error); }
        } }, 'Reconcile with Razorpay') : null,
        (p.status === 'captured' || live?.status === 'captured') ? h('a.btn.btn--ghost', { href: `/api/admin/invoices/${encodeURIComponent(paymentId)}`, target: '_blank', rel: 'noopener' }, 'Open invoice') : null));
  } catch (error) {
    fill($('[data-drawer-body]'), h('p.err', { text: error.message }));
  }
}

/* ---------------- bootcamp settings ---------------- */
const MULTILINE = new Set(['CONFIRMED_BENEFITS', 'CONFIRMED_DELIVERABLES', 'JOINING_INSTRUCTIONS']);
const LISTS = new Set(['CONFIRMED_BENEFITS', 'CONFIRMED_DELIVERABLES']);
const SOURCE = { admin: 'Set here', environment: 'From server environment', unset: 'Not set' };
const LEARNING_MODES = ['Online (live)', 'Online (recorded)', 'In person', 'Hybrid (online + in person)'];

// Registration close time: the picker works in India time (IST, UTC+05:30); the server stores ISO 8601.
const IST_MS = 5.5 * 3600 * 1000;
const isoToIstInput = (iso) => {
  const t = Date.parse(iso ?? '');
  return Number.isNaN(t) ? '' : new Date(t + IST_MS).toISOString().slice(0, 16);
};
const istInputToIso = (v) => (v ? `${v}:00+05:30` : '');

/** Builds a <select>. A saved value that is not in the list is kept as an extra option, so it is never lost. */
function selectControl(id, value, options, disabled) {
  const all = value && !options.some(([v]) => v === value) ? [...options, [value, `${value} (current)`]] : options;
  return h('select', { id, disabled }, all.map(([v, t]) => h('option', { value: v, selected: value === v, text: t })));
}

async function renderBootcamp(root) {
  const d = await api('/api/admin/bootcamp');
  const editable = me.role === 'admin';
  const inputs = new Map();
  const fieldEls = d.fields.map((f) => {
    const id = `set-${f.name}`;
    let value = LISTS.has(f.name) ? f.value.split('|').join('\n') : f.value;
    let control;
    if (f.name === 'REGISTRATION_STATUS') {
      control = selectControl(id, value, [['', 'Automatic (open when a fee is set)'], ['closed', 'Closed'], ['upcoming', 'Upcoming'], ['waitlist', 'Waitlist']], !editable);
    } else if (f.name === 'LEARNING_MODE') {
      control = selectControl(id, value, [['', 'Not set (hidden on the website)'], ...LEARNING_MODES.map((m) => [m, m])], !editable);
    } else if (f.name === 'START_DATE') {
      control = h('input', { id, type: 'date', value, disabled: !editable });
    } else if (f.name === 'REGISTRATION_CLOSES_AT') {
      value = isoToIstInput(value);
      control = h('input', { id, type: 'datetime-local', value, disabled: !editable });
    } else if (MULTILINE.has(f.name)) {
      control = h('textarea', { id, disabled: !editable, placeholder: LISTS.has(f.name) ? 'One item per line' : '' });
      control.value = value;
    } else {
      control = h('input', { id, value, disabled: !editable, inputmode: f.name.endsWith('_PAISE') ? 'numeric' : null, placeholder: f.name === 'START_DATE' ? 'YYYY-MM-DD' : null });
    }
    inputs.set(f.name, { control, initial: value });
    const err = h('p.field-err', { 'data-err': f.name });
    const hint = f.name.endsWith('_PAISE') ? h('span.field-src', { text: ' ₹1 = 100 paise' })
      : f.name === 'REGISTRATION_CLOSES_AT' ? h('span.field-src', { text: ' India time (IST)' }) : null;
    return h('div', {},
      h('label', { for: id }, f.label, hint, ' ', h('span.field-src', { text: `· ${SOURCE[f.source]}` })),
      h('div.field-row', {}, control,
        editable && f.source === 'admin' ? h('button.btn.btn--ghost.btn--sm', { type: 'button', title: 'Remove the override and use the server environment value', onclick: () => save({ [f.name]: null }) }, 'Reset') : null),
      err);
  });

  async function save(patch) {
    for (const e of $$('[data-err]', root)) e.textContent = '';
    try {
      const r = await api('/api/admin/bootcamp', { method: 'PATCH', body: patch });
      toast(r.changes.length ? `Saved ${r.changes.length} change${r.changes.length === 1 ? '' : 's'}. The public site updates within a minute.` : 'Nothing changed.');
      renderBootcamp(root).catch(fail);
    } catch (error) {
      if (error.errors) for (const [k, msg] of Object.entries(error.errors)) { const el = $(`[data-err="${k}"]`, root); if (el) el.textContent = msg; }
      fail(error);
    }
  }

  const fee = d.effective.pricing;
  fill(root, 
    h('div.head', {}, h('div', {}, h('h1', { text: 'Bootcamp settings' }),
      h('p.muted', { text: fee ? `Participants pay ${inr(fee.totalPaise)}${fee.taxPaise ? ` (incl. ${fee.taxLabel} ${fee.taxPercent}%)` : ''}. Registration: ${d.effective.registration.status}.` : 'No fee set: payments are off.' }))),
    h('p.notice', { text: 'Only publish confirmed facts. Empty fields stay hidden on the website. Razorpay keys and tax are managed in the server environment, not here.' }),
    h('form.settings', { onsubmit: (e) => {
      e.preventDefault();
      const patch = {};
      for (const [name, { control, initial }] of inputs) {
        if (control.value === initial) continue;
        patch[name] = LISTS.has(name) ? control.value.split('\n').map((s) => s.trim()).filter(Boolean)
          : name === 'REGISTRATION_CLOSES_AT' ? istInputToIso(control.value)
          : control.value;
      }
      if (!Object.keys(patch).length) return toast('Nothing changed.');
      save(patch);
    } }, fieldEls, editable ? h('div.actions', {}, h('button.btn.btn--primary', { type: 'submit' }, 'Save changes')) : h('p.hint', { text: 'Your account is read-only.' })));
}

/* ---------------- audit log ---------------- */
const auditState = { page: 1 };
async function renderAudit(root) {
  const d = await api(`/api/admin/audit-logs?page=${auditState.page}&pageSize=50`);
  fill(root, 
    h('div.head', {}, h('div', {}, h('h1', { text: 'Audit log' }), h('p.muted', { text: 'Sign-ins, exports, invoice views, reconciliations and settings changes.' }))),
    d.items.length ? h('div.table-wrap', {}, h('table', {},
      h('thead', {}, h('tr', {}, ['When', 'Who', 'Action', 'Target', 'Details', 'IP'].map((t) => h('th', { scope: 'col', text: t })))),
      h('tbody', {}, d.items.map((a) => h('tr', {},
        h('td', { text: when(a.at) }), h('td', { text: dash(a.actor) }), h('td', { text: a.action }), h('td.mono', { text: dash(a.target) }),
        h('td', { text: a.details ? JSON.stringify(a.details).slice(0, 160) : '—' }), h('td.mono', { text: dash(a.ip) }))))))
      : h('div.table-wrap', {}, h('p.empty', { text: 'Nothing logged yet.' })),
    pager(d, auditState, () => renderAudit(root).catch(fail)));
}

/* ---------------- boot ---------------- */
(async () => {
  try {
    const d = await api('/api/admin/session');
    showApp(d.admin, d.csrf);
  } catch (error) {
    if (!error.silent) showLogin(error.status === 503 ? error.message : '');
  }
})();
