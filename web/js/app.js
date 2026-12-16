// HouseHub: single page app (vanilla JS, hash routing).
import * as db from './supabase.js';
import { AppError } from './supabase.js';
import { LEDGERS, LEDGER_ORDER, MEMBER_DEF, optionPairs, optionLabel } from './schema.js';
import { EVENT_TYPES, collectEvents, upcomingEvents, monthlyCost, monthlyTotal, todayJST, toDayNumber } from './events.js';
import {
  parseField, parseTags, validateLinks, parseLinksCell, linksCell, parseNotifyDays, notifyDaysText, findCardNumberLike, safeUrl,
} from './validate.js';
import { parseCSV, toCSV, decodeCSVBytes, unescapeFormula } from './csv.js';
import { sortedHistory, applyPriceChange, periodText, priceAt } from './prices.js';
import {
  parseMfRows, classifyMf, matchContract, normalizeText, summarizeMonth, plannedInMonth, personalTotal, settlementMemo, depositCandidates, depositEntryFor, DEPOSIT_AUTO_FROM, accountFlows,
} from './mf.js';
import { createZip } from './zip.js';
import { compressImage } from './image.js';
import { parseOcrText, receiptMemo, recognizeImage } from './ocr.js';
import { parseBankRows, monthEndBalances, latestBalance, missingImports, lastImports, DEFAULT_LOW_BALANCE } from './bank.js';
import { lowBalanceAlert, importAlert } from './alerts.js';
import { surveyYearFor, reiwa, overviewUrl, lookups, lookupText } from './wage.js';
import { MF_CATEGORIES, MAX_BUDGET, percents, proposal, baseRule, planBaseChange, advanceCategory, monthActual, compareRows, incomeOf, applyFrom,
  categoryAdjustments, categoryRatioQuery, categoryRatiosError, categoryRatioName } from './budget.js';
import * as push from './push.js';
import { icon, LEDGER_ICONS } from './icons.js';
import { timelineChart, barChart, lineChart, flowGraph, urgency } from './charts.js';
import {
  ymAdd, ymLabel, participantIds, firstYM, history, statement, contribution, YM_RE, contractDeduction, planRuleSync, ruleSchedule,
} from './shared.js';
import {
  CATEGORIES, GROUPS, CYCLES, WEEKDAYS, monthlyHours, basePoints, adjustedPoints, timesPerCycle, workload, choreSharers, isDueOn, scheduleText, choreKind, choreBalances,
} from './chores.js';

const FREE_DB_BYTES = 500 * 1024 * 1024;
const FREE_STORAGE_BYTES = 1024 * 1024 * 1024;
const BACKUP_REMIND_DAYS = 30;
const MAX_PHOTOS_PER_ITEM = 20;
const MAX_IMPORT_ROWS = 2000;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const DEFAULT_SHORTCUTS = [
  { label: 'マネーフォワード ME', url: 'https://moneyforward.com/' },
  { label: 'Amazon', url: 'https://www.amazon.co.jp/' },
  { label: 'Google パスワードマネージャー', url: 'https://passwords.google.com/' },
];

const state = {
  loaded: false,
  data: { accounts: [], cards: [], contracts: [], items: [], memberships: [] },
  photos: [],
  settings: {},
  members: [],
  chores: [],
  sharedRules: [],
  sharedEntries: [],
  adjustEntries: [], // per-category ratio corrections, worked out from the statement (not stored)
  notices: [], // お知らせ (newest first)
  wfTypes: [], // ワークフロー: types, requests (newest first) and answers
  wfRequests: [],
  wfReplies: [],
  choreRecords: [], // 家事の対価: chores done (approved) and payments between people
  personPayments: [],
  wfAttachments: [], // images of workflow requests (個人間の支払い)
  wfEvents: [], // the history of each 申請書 (oldest first)
  wfTypeFilter: '', // 申請: the type shown ('' = all)
  noticeReads: [],
  depositReports: [], // 入金報告 (reference only)
  attachments: [], // images of one-off items and deposit reports
  balances: [], // account balances from the bank statement
  budgets: [], // budget per 大項目 and year
  budgetYears: [], // savings target and ratio per year
  budgetAttachments: [], // evidence files of the budget
  tx: new Map(), // ym -> statement lines (null while loading)
  txYear: new Map(), // 'YYYY' -> statement lines of the year (null while loading)
  boxPeriods: {}, // お金: the period of each box ('tab:box' -> 'YYYY-MM' or 'YYYY')
  money: { tab: 'member', member: null, ext: null, flow: null }, // お金の流れ: the open tab and each tab's month or year
  personal: null, // { pending, review } statement lines owed by one person / being checked (null until loaded)
};
const photoUrls = new Map();

// ---------------------------------------------------------------- DOM helpers

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'multiple' || k === 'required') el[k] = Boolean(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

function extLink(url, text) {
  const safe = safeUrl(url);
  if (!safe) return h('span', {}, text || url);
  return h('a', { href: safe, target: '_blank', rel: 'noopener noreferrer' }, text || safe);
}

// A shortcut as a tile with the site's icon (its /favicon.ico). When the icon cannot be loaded, the
// first letter of the name is shown instead.
function shortcutTile(s) {
  const safe = safeUrl(s.url);
  const label = s.label || safe || s.url;
  const letter = h('span', { class: 'shortcut-letter', 'aria-hidden': 'true' }, Array.from(String(label).trim())[0] || '?');
  const badge = h('span', { class: 'shortcut-icon' }, letter);
  if (safe) {
    const img = h('img', { src: `${new URL(safe).origin}/favicon.ico`, alt: '', referrerpolicy: 'no-referrer', width: 28, height: 28 });
    img.addEventListener('load', () => {
      if (img.naturalWidth > 1) badge.replaceChildren(img);
    });
    img.addEventListener('error', () => img.remove());
  }
  const body = [badge, h('span', { class: 'shortcut-label' }, label)];
  return safe
    ? h('a', { class: 'shortcut', href: safe, target: '_blank', rel: 'noopener noreferrer' }, ...body)
    : h('span', { class: 'shortcut' }, ...body);
}

function view() {
  return document.getElementById('view');
}

// A new page starts at the top; drawing the same page again (a box's period, data that came in) keeps
// the place on the page.
let lastViewHash = null;
function setView(title, ...nodes) {
  document.title = title ? `${title} | HouseHub` : 'HouseHub';
  const root = view();
  const same = location.hash === lastViewHash;
  const y = window.scrollY;
  if (same) root.style.minHeight = `${root.offsetHeight}px`; // no jump while the new nodes take their place
  root.replaceChildren(...nodes.flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
  updateStickyOffset();
  if (same) {
    window.scrollTo(0, y);
    requestAnimationFrame(() => { root.style.minHeight = ''; });
  } else window.scrollTo(0, 0);
  lastViewHash = location.hash;
}

// ---------------------------------------------------------------- page frame (same on every page)
//
// The page head stays at the top while the page scrolls (below the app bar; on wide screens below the
// menu too): ① back link + icon + title + main action, ② main tabs, ③ sub switch (one row).
const PAGE_ICONS = { home: ['home', 'lg-home'], ledgers: ['grid', 'lg-ledgers'], chores: ['chore', 'lg-chores'], flow: ['flow', 'lg-flow'], settings: ['gear', 'lg-settings'], bell: ['bell', 'lg-home'], workflow: ['workflow', 'lg-home'] };

function pageIcon(name) {
  if (LEDGERS[name]) return ledgerIcon(name);
  const [ic, cls] = PAGE_ICONS[name] || ['grid', 'lg-ledgers'];
  return h('span', { class: `icbox ${cls}` }, icon(ic));
}

// { title, icon: page key or ledger key, back: { href, text }, action: node, tabs: [{ key, label, href }],
//   tab: active key, sub: node, help: [title, ...paragraphs] }
function pageHead({ title, icon: iconName, back, action, tabs, tab, sub, help, switcher }) {
  return h('div', { class: 'page-head' },
    h('div', { class: 'page-title' },
      back ? h('a', { class: 'back-btn', href: back.href, 'aria-label': back.text || '戻る' }, h('span', { 'aria-hidden': 'true' }, '‹')) : null,
      iconName ? pageIcon(iconName) : null,
      h('h1', {}, title),
      help ? helpButton(...help) : null,
      action ? h('div', { class: 'page-action' }, action) : null),
    switcher ? h('div', { class: 'page-switch' }, switcher) : null,
    tabs ? h('nav', { class: 'tabs', 'aria-label': `${title}の表示` }, tabs.map((t) => h('a', {
      class: `tab${t.key === tab ? ' active' : ''}`, href: t.href, 'aria-current': t.key === tab ? 'page' : null,
    }, t.label))) : null,
    sub ? h('div', { class: 'page-sub' }, sub) : null);
}

// Small segmented switch: [{ label, href, active }]
function segmented(items, label) {
  return h('div', { class: 'segmented', role: 'group', 'aria-label': label }, items.map((i) => h('a', {
    class: i.active ? 'active' : '', href: i.href, 'aria-current': i.active ? 'true' : null,
  }, i.label)));
}

// 「?」: an explanation opens in a small window instead of text on the page.
function helpButton(title, ...paragraphs) {
  return h('button', { type: 'button', class: 'help-btn', 'aria-label': `${title}の説明`, onclick: (ev) => { ev.preventDefault(); openHelp(title, paragraphs); } }, '?');
}

function openHelp(title, paragraphs) {
  const dialog = h('dialog', { class: 'help-dialog', 'aria-label': title },
    h('h2', {}, title),
    paragraphs.flat().filter(Boolean).map((p) => (typeof p === 'string' ? h('p', {}, p) : p)),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: () => dialog.close() }, '閉じる')));
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (ev) => { if (ev.target === dialog) dialog.close(); });
  document.body.append(dialog);
  dialog.showModal();
}

// A card heading: icon + title (+ ? + right-side link or action).
function cardHead(iconName, title, { help, action } = {}) {
  return h('div', { class: 'card-head' },
    h('h2', { class: 'with-icon' }, iconName ? icon(iconName) : null, title, help ? helpButton(title, ...help) : null),
    action || null);
}

// Height of the bars above the page head (app bar, and the menu when it sits at the top).
function updateStickyOffset() {
  const header = document.querySelector('.app-header');
  const nav = document.getElementById('nav');
  let top = header ? header.offsetHeight : 0;
  if (nav && !nav.hidden && getComputedStyle(nav).position === 'sticky') top += nav.offsetHeight;
  document.documentElement.style.setProperty('--page-head-top', `${top}px`);
}
window.addEventListener('resize', updateStickyOffset);

function toast(message, kind = 'info') {
  const box = document.getElementById('toast');
  const item = h('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  box.append(item);
  setTimeout(() => item.remove(), kind === 'error' ? 8000 : 4000);
}

function handleError(e) {
  if (e instanceof AppError) {
    console.error(e.detail || e.message);
    toast(e.message, 'error');
  } else {
    console.error(e);
    toast('予期しないエラーが発生しました。画面を再読み込みしてください。', 'error');
  }
}

// Run an async action with the button disabled; errors become toasts.
async function busy(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (e) {
    handleError(e);
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

function yen(n) {
  return `${Math.round(n).toLocaleString('ja-JP')}円`;
}

function formatBytes(n) {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

function download(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function byName(a, b) {
  return a.name.localeCompare(b.name, 'ja');
}

// The logged-in person in the user master (null: not registered or inactive).
function me() {
  const email = (db.currentEmail() || '').toLowerCase();
  return state.members.find((m) => m.active && m.email && m.email === email) || null;
}

function isAdmin() {
  const m = me();
  return Boolean(m && m.role === 'admin');
}

function memberById(id) {
  return state.members.find((m) => m.id === id) || null;
}

function nick(m) {
  return m.nickname || m.name;
}

// Holder fields show the legal name; everything else (greeting, assignee, history) the nickname.
function memberName(id) {
  const m = memberById(id);
  if (!m) return '（削除済み）';
  return m.active ? m.name : `${m.name}（無効）`;
}

// The person's color (ユーザーマスターの性別): a class that sets --person / --person-soft, and the color.
function personClass(id) {
  const m = id ? memberById(id) : null;
  return m && (m.gender === 'male' || m.gender === 'female') ? `person-${m.gender}` : '';
}

function personColor(id) {
  const c = personClass(id);
  return c ? `var(--${c.slice(7)})` : null;
}

// A name shown in the person's color.
function personChip(id, text = memberNick(id)) {
  return h('span', { class: `person-chip ${personClass(id)}` }, text);
}

// The signed-in person's color is the accent of the whole app.
function applyTheme() {
  const m = me();
  const root = document.documentElement;
  root.classList.toggle('theme-male', Boolean(m && m.gender === 'male'));
  root.classList.toggle('theme-female', Boolean(m && m.gender === 'female'));
}

function memberNick(id) {
  const m = memberById(id);
  if (!m) return '（削除済み）';
  return m.active ? nick(m) : `${nick(m)}（無効）`;
}

const ROLE_FIELD = MEMBER_DEF.fields.find((f) => f.key === 'role');

function activeAdminsWithLogin(exceptId) {
  return state.members.filter((m) => m.role === 'admin' && m.active && m.email && m.id !== exceptId);
}

function find(ledger, id) {
  return state.data[ledger].find((r) => r.id === id) || null;
}

function recordLink(ledger, record) {
  if (!record) return h('span', { class: 'muted' }, '（削除済み）');
  return h('a', { href: `#/view/${ledger}/${record.id}` }, record.name, record.status === 'closed' ? '（解約済み）' : '');
}

// ---------------------------------------------------------------- data loading

async function loadAll() {
  const [accounts, cards, contracts, items, memberships, photos, settings, members, chores, sharedRules, sharedEntries, depositReports, attachments, balances, budgets, budgetYears, budgetAttachments, notices, noticeReads, wfTypes, wfRequests, wfReplies, choreRecords, personPayments, newestTx, wfAttachments, wfEvents] = await Promise.all([
    db.selectAll('accounts'),
    db.selectAll('cards'),
    db.selectAll('contracts'),
    db.selectAll('items'),
    db.selectAll('memberships'),
    db.selectAll('item_photos', 'created_at.asc'),
    db.selectAll('settings', 'key.asc'),
    db.selectAll('members'),
    db.selectAll('chores'),
    db.selectAll('shared_rules', 'start_ym.asc'),
    db.selectAll('shared_entries', 'ym.asc'),
    db.selectAll('deposit_reports', 'paid_on.asc'),
    db.selectAll('shared_attachments', 'created_at.asc'),
    db.selectAll('account_balances', 'date.asc'),
    db.selectAll('budgets', 'year.asc'),
    db.selectAll('budget_years', 'year.asc'),
    db.selectAll('budget_attachments', 'created_at.asc'),
    db.selectAll('notices', 'deliver_at.desc'),
    db.selectAll('notice_reads', 'read_at.asc'),
    db.selectAll('workflow_types', 'sort.asc'),
    db.selectAll('workflow_requests', 'created_at.desc'),
    db.selectAll('workflow_replies', 'replied_at.asc'),
    db.selectAll('chore_records', 'done_on.asc'),
    db.selectAll('person_payments', 'paid_on.asc'),
    db.selectWhere('transactions', 'order=created_at.desc&limit=1'),
    db.selectAll('workflow_attachments', 'created_at.asc'),
    selectWorkflowEvents(),
  ]);
  Object.assign(state, { wfTypes, wfRequests, wfReplies, choreRecords, personPayments, wfAttachments, wfEvents });
  state.data = { accounts, cards, contracts, items, memberships };
  state.photos = photos;
  state.settings = Object.fromEntries(settings.map((s) => [s.key, s.value]));
  state.members = members;
  state.chores = chores;
  state.sharedRules = sharedRules;
  state.sharedEntries = sharedEntries;
  state.depositReports = depositReports;
  state.attachments = attachments;
  state.balances = balances;
  state.newestTxAt = newestTx.length ? newestTx[0].created_at : null;
  state.budgets = budgets;
  state.budgetYears = budgetYears;
  state.budgetAttachments = budgetAttachments;
  state.notices = notices;
  state.noticeReads = noticeReads;
  await loadAdjustments();
  state.loaded = true;
}

// The corrections of the per-category ratios (費目ごとの負担率): only the lines of those 大項目 are loaded.
async function loadAdjustments() {
  const q = categoryRatioQuery(state.budgetYears);
  const txs = q ? await fetchAllPaged('transactions', `${q}&order=date.asc`) : [];
  state.adjustEntries = categoryAdjustments({ txs, years: state.budgetYears, members: state.members, memberIds: budgetMemberIds() });
}

// The entries of the people with the per-category corrections: what the statements are worked out from.
function allEntries() {
  return state.adjustEntries.length ? [...state.sharedEntries, ...state.adjustEntries] : state.sharedEntries;
}

async function reloadLedger(ledger) {
  state.data[ledger] = await db.selectAll(ledger);
}

async function saveSetting(key, value) {
  await db.upsertRows('settings', [{ key, value }], 'key');
  state.settings[key] = value;
}

// The time of an import, for the monthly reminder. Only administrators may write settings; when saving is
// refused the import goes on (the reminder also looks at the newest rows themselves).
async function saveImportTime(key) {
  try {
    await saveSetting(key, new Date().toISOString());
  } catch (e) {
    console.warn(`could not save ${key}: ${e.message}`);
  }
}

function resetState() {
  state.notices = [];
  state.noticeReads = [];
  state.mfBox = null;
  state.loaded = false;
  state.data = { accounts: [], cards: [], contracts: [], items: [], memberships: [] };
  state.photos = [];
  state.settings = {};
  state.members = [];
  state.chores = [];
  state.sharedRules = [];
  state.sharedEntries = [];
  state.depositReports = [];
  state.attachments = [];
  state.budgets = [];
  state.budgetYears = [];
  state.budgetAttachments = [];
  clearTxCache();
  state.personal = null;
  for (const url of photoUrls.values()) URL.revokeObjectURL(url);
  photoUrls.clear();
}

// ---------------------------------------------------------------- routing

function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  return { page: parts[0] || 'home', a: parts[1], b: parts[2], c: parts[3], d: parts[4] };
}

function setNav(page) {
  for (const a of document.querySelectorAll('#nav a')) {
    const target = a.dataset.page;
    const active = target === page || (target === 'ledgers' && ['list', 'view', 'edit'].includes(page))
      || (target === 'settings' && page === 'member')
      || (target === 'chores' && ['chore', 'chore-edit'].includes(page))
      || (target === 'workflow' && ['chore-ask', 'payment'].includes(page))
      || (target === 'flow' && ['shared', 'shared-entry', 'shared-rule', 'tx', 'deposit-report', 'budget', 'ratio', 'report'].includes(page));
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

async function render() {
  const nav = document.getElementById('nav');
  if (!db.isConfigured()) {
    nav.hidden = true;
    renderSetupNeeded();
    return;
  }
  document.getElementById('bell').hidden = true; // shown again below for members
  document.getElementById('head-info').hidden = true;
  if (!db.isSignedIn()) {
    nav.hidden = true;
    renderLogin();
    return;
  }
  nav.hidden = false;
  if (!state.loaded) {
    setView('', h('p', { class: 'muted' }, '読み込み中…'));
    try {
      await loadAll();
    } catch (e) {
      handleError(e);
      if (!db.isSignedIn()) return render();
      setView('エラー', h('section', { class: 'card' }, h('p', {}, 'データを読み込めませんでした。'),
        h('button', { type: 'button', onclick: () => render() }, '再読み込み')));
      return;
    }
  }
  if (route().page === 'password') {
    nav.hidden = !me();
    setNav('settings');
    renderPassword();
    return;
  }
  if (!me()) {
    nav.hidden = true;
    renderNotMember();
    return;
  }
  applyTheme();
  const { page, a, b, c, d } = route();
  setNav(page);
  updateHeadInfo();
  updateBell();
  refreshNoticesSoon(page);
  if (page === 'home') renderHome();
  else if (page === 'ledgers') renderLedgers();
  else if (page === 'list' && LEDGERS[a]) renderList(a);
  else if (page === 'view' && LEDGERS[a]) renderView(a, b);
  else if (page === 'edit' && LEDGERS[a]) renderEdit(a, b);
  else if (page === 'settings') renderSettings(a);
  else if (page === 'flow') renderMoney(a, b);
  else if (page === 'shared') renderMoney('member', a || thisYM());
  else if (page === 'shared-entry') renderSharedEntry(a, b);
  else if (page === 'deposit-report') renderDepositReport(a, b);
  else if (page === 'shared-rule') location.hash = '#/flow/member'; // former 定例項目 screens
  else if (page === 'budget') renderBudget(a);
  else if (page === 'ratio') renderBudget(a, 'ratio');
  else if (page === 'tx') renderTx(a);
  else if (page === 'chores') renderChores(a);
  else if (page === 'chore') renderChore(a);
  else if (page === 'chore-edit') renderChoreEdit(a);
  else if (page === 'member') renderMember(a);
  else if (page === 'notices') renderNotices(a);
  else if (page === 'workflow') renderWorkflow(a, b, c, d);
  else if (page === 'chore-ask') renderChoreAsk(a, b); // the daily question (push)
  else if (page === 'payment') location.hash = `#/workflow/new/payment${a ? `/${encodeURIComponent(a)}` : ''}`; // former links
  else if (page === 'report') renderReport(a);
  else location.hash = '#/';
  readNoticesOfPage();
}

// Opening the page a お知らせ points to (from its notification or 「開く」) reads it (2026-12-16: they stayed
// unread until お知らせ itself was opened).
function readNoticesOfPage() {
  const here = location.hash;
  const list = state.notices.filter((n) => n.url && n.url === here && noticeDelivered(n) && noticeForMe(n) && !noticeRead(n));
  if (list.length) setNoticeReads(list).catch((e) => console.error(`mark notices read failed: ${e && (e.detail || e.message)}`));
}

// The notifications left on this device are cleared when the app is shown: what waits is in the app (2026-12-16).
function clearDeviceNotifications() {
  if (!('serviceWorker' in navigator) || !db.isSignedIn()) return;
  navigator.serviceWorker.getRegistration()
    .then((reg) => (reg && reg.getNotifications ? reg.getNotifications() : []))
    .then((list) => list.forEach((n) => n.close()))
    .catch((e) => console.error(`clear notifications failed: ${e && e.message}`));
  if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
}

// ---------------------------------------------------------------- お知らせ (2026-11-03)
//
// What the app sent to devices and the messages people write, on one page that everyone sees. Messages
// (also scheduled ones) are pushed by the Supabase Edge Function "notify" (pg_cron, every 10 minutes).

const NOTICE_TITLE_MAX = 100;
const NOTICE_BODY_MAX = 1000;

const noticeDelivered = (n) => new Date(n.deliver_at).getTime() <= Date.now();
const noticeForMe = (n) => !n.to_members || n.to_members.length === 0 || n.to_members.includes(me().id);
// what my お知らせ list shows (2026-11-20): for me, for everyone, or a message I sent; never someone else's
const noticeVisibleToMe = (n) => noticeForMe(n) || (n.kind === 'message' && n.from_member === me().id);
const myRead = (n) => state.noticeReads.find((r) => r.notice_id === n.id && r.member_id === me().id);
const noticeRead = (n) => Boolean(myRead(n));
const noticeHidden = (n) => Boolean(myRead(n) && myRead(n).hidden);
const unreadNotices = () => state.notices.filter((n) => noticeDelivered(n) && noticeForMe(n) && !noticeRead(n));
// changes (budget, ratios, records) wait for everyone's 「確認しました」
const needsMyAck = (n) => Boolean(n.needs_ack) && noticeDelivered(n) && !(myRead(n) && myRead(n).acked_at);
const pendingAcks = () => state.notices.filter(needsMyAck);
// what the bell and ホーム ask me to look at: unread ones and changes I have not confirmed
const attentionNotices = () => state.notices.filter((n) => (noticeDelivered(n) && noticeForMe(n) && !noticeRead(n)) || needsMyAck(n));

// The top bar: today's date (Japan) and who is logged in. The date is checked every minute.
function updateHeadInfo() {
  const box = document.getElementById('head-info');
  if (!box) return;
  const m = me();
  box.hidden = !m;
  if (!m) return;
  const today = todayJST();
  document.getElementById('head-date').textContent = `${Number(today.slice(5, 7))}/${Number(today.slice(8, 10))}(${weekdayJa(today)})`;
  const user = document.getElementById('head-user');
  user.className = `head-user ${personClass(m.id)}`;
  const isAdminName = /管理者/.test(nick(m));
  user.replaceChildren(...[h('span', {}, nick(m)), m.role === 'admin' && !isAdminName ? h('span', { class: 'head-role' }, '管理者') : null].filter(Boolean));
  user.setAttribute('aria-label', `ログイン中：${nick(m)}${m.role === 'admin' ? '（管理者）' : ''}。アカウント設定へ`);
}
setInterval(() => {
  const el = document.getElementById('head-date');
  if (el && !document.getElementById('head-info').hidden) updateHeadInfo();
}, 60000);

function updateBell() {
  const bell = document.getElementById('bell');
  if (!bell) return;
  bell.hidden = !me();
  if (!me()) return;
  const count = attentionNotices().length;
  const badge = bell.querySelector('.bell-count');
  badge.hidden = count === 0;
  badge.textContent = count > 99 ? '99+' : String(count);
  bell.setAttribute('aria-label', count ? `お知らせ（未読 ${count}件）` : 'お知らせ');
  // the 申請 tab shows what waits for me (an answer, or correcting what was sent back)
  const turn = myTurn().length;
  const tabCount = document.querySelector('#nav a[data-page="workflow"] .nav-count');
  const tabLink = document.querySelector('#nav a[data-page="workflow"]');
  if (tabCount && tabLink) {
    tabCount.hidden = turn === 0;
    tabCount.textContent = turn > 99 ? '99+' : String(turn);
    tabLink.setAttribute('aria-label', turn ? `申請（あなたの番 ${turn}件）` : '申請');
  }
}

// お知らせ change without this app (the job, the database, the other person): fetch them again at most
// every 30 seconds when moving between pages, and redraw ホーム / お知らせ if something changed.
let noticesFetchedAt = Date.now();
function refreshNoticesSoon(page) {
  if (Date.now() - noticesFetchedAt < 30000) return;
  noticesFetchedAt = Date.now();
  const snapshot = () => JSON.stringify([state.notices.map((n) => [n.id, n.body, n.delivered_at]), state.noticeReads,
    state.wfRequests.map((r) => [r.id, r.status, r.body]), state.wfReplies.length, state.wfEvents.length]);
  const before = snapshot();
  reloadNotices().then(() => {
    updateBell();
    const changed = snapshot() !== before;
    if (changed && ['home', 'notices', 'workflow', 'chores'].includes(page) && route().page === page) render();
  }).catch((e) => console.error('refresh notices failed', e));
}

async function reloadNotices() {
  noticesFetchedAt = Date.now();
  [state.notices, state.noticeReads] = await Promise.all([db.selectAll('notices', 'deliver_at.desc'), db.selectAll('notice_reads', 'read_at.asc')]);
  await reloadWorkflow();
}

async function reloadWorkflow() {
  [state.wfRequests, state.wfReplies, state.choreRecords, state.personPayments, state.wfAttachments, state.wfEvents] = await Promise.all([
    db.selectAll('workflow_requests', 'created_at.desc'), db.selectAll('workflow_replies', 'replied_at.asc'),
    db.selectAll('chore_records', 'done_on.asc'), db.selectAll('person_payments', 'paid_on.asc'),
    db.selectAll('workflow_attachments', 'created_at.asc'), selectWorkflowEvents()]);
}

// The history of the 申請書. Until the database has it (the app may be published before the database is
// updated), the screens fall back to what the requests and answers tell.
function selectWorkflowEvents() {
  return db.selectAll('workflow_events', 'created_at.asc').catch((e) => {
    console.error(`workflow_events not readable: ${e && (e.detail || e.message)}`);
    return [];
  });
}

function recipientsText(n) {
  return !n.to_members || n.to_members.length === 0 ? '全員' : n.to_members.map((id) => memberNick(id)).join('・');
}

// Marks notices as read (and, with hidden, clears them from my list or brings them back).
async function setNoticeReads(list, values = {}) {
  if (list.length === 0) return;
  const mine = me().id;
  await db.upsertRows('notice_reads', list.map((n) => ({ notice_id: n.id, member_id: mine, ...values })), 'notice_id,member_id');
  state.noticeReads = await db.selectAll('notice_reads', 'read_at.asc');
  updateBell();
}

// Who confirmed a change and when (everyone can see it).
function ackStatus(n) {
  const people = state.members.filter((m) => m.active && m.email).sort(meFirst);
  return h('p', { class: 'ack-status small' }, '確認：', people.map((m, i) => {
    const r = state.noticeReads.find((x) => x.notice_id === n.id && x.member_id === m.id && x.acked_at);
    return h('span', { class: r ? 'acked' : 'not-acked' }, `${i ? '・' : ''}${nick(m)} ${r ? `済（${formatTime(r.acked_at)}）` : '未確認'}`);
  }));
}

function noticeItem(n, { unread = false, pending = false, actions = [] } = {}) {
  const from = n.kind === 'system' || !n.from_member ? 'アプリ' : memberNick(n.from_member);
  const ack = needsMyAck(n) ? [['確認しました', async () => {
    await setNoticeReads([n], { acked_at: new Date().toISOString() });
    toast('確認しました。');
    render();
  }]] : [];
  return h('div', { class: `notice${unread || needsMyAck(n) ? ' unread' : ''}${n.needs_ack ? ' needs-ack' : ''}` },
    h('div', { class: 'notice-title' }, n.title, needsMyAck(n) ? h('span', { class: 'tag tag-ack' }, '確認待ち') : null),
    n.body ? h('p', { class: 'notice-body' }, n.body) : null,
    n.needs_ack ? ackStatus(n) : null,
    h('div', { class: 'notice-actions muted small' },
      h('span', {}, `${from} → ${recipientsText(n)}・${pending ? `${formatTime(n.deliver_at)}に送る予定` : formatTime(n.deliver_at)}`),
      n.url && /^#\//.test(n.url) ? h('a', { href: n.url }, '開く') : null,
      ...[...ack, ...actions].map(([label, fn]) => h('button', { type: 'button', class: label === '確認しました' ? 'small primary' : 'link', onclick: (ev) => busy(ev.currentTarget, fn) }, label)),
      pending ? h('button', { type: 'button', class: 'link', onclick: (ev) => busy(ev.currentTarget, async () => {
        if (!confirm('この予約を取り消しますか？')) return;
        await db.deleteWhere('notices', 'id', n.id);
        await reloadNotices();
        toast('予約を取り消しました。');
        render();
      }) }, '取り消す') : null));
}

function renderNotices(sub) {
  if (sub === 'new') {
    renderNoticeForm();
    return;
  }
  const mine = me().id;
  const pending = state.notices.filter((n) => n.kind === 'message' && n.from_member === mine && !n.delivered_at && !noticeDelivered(n))
    .sort((a, b) => a.deliver_at.localeCompare(b.deliver_at));
  const delivered = state.notices.filter((n) => noticeDelivered(n) && noticeVisibleToMe(n));
  const hiddenCount = delivered.filter(noticeHidden).length;
  const showHidden = state.showHiddenNotices;
  const list = delivered.filter((n) => showHidden || !noticeHidden(n));
  const unread = new Set(unreadNotices().map((n) => n.id));
  const clearable = list.filter((n) => !unread.has(n.id) && !noticeHidden(n) && !needsMyAck(n));
  const actionsOf = (n) => {
    if (unread.has(n.id) || needsMyAck(n)) return [];
    return noticeHidden(n)
      ? [['戻す', async () => { await setNoticeReads([n], { hidden: false }); render(); }]]
      : [['消す', async () => { await setNoticeReads([n], { hidden: true }); render(); }]];
  };
  setView('お知らせ', pageHead({ title: 'お知らせ', icon: 'bell', action: h('a', { class: 'button primary', href: '#/notices/new' }, 'メッセージを送る'),
    help: ['お知らせ', 'アプリから端末に送った通知と、メッセージが並びます。出るのは、自分宛てと全員宛てのもの、自分が送ったメッセージだけです（ほかの人宛てのものは出ません）。', 'メッセージは送ってから10分ほどで、宛先の人の端末に通知が届きます（自動実行の混み具合で遅れることがあります）。予約したものは、その日時のあとに届きます。', '予算・負担率・負担額・入金や立替の記録が手で変えられたときや、入金の報告があったときは、変えた人以外にここでお知らせします（件名の先頭が画面の名前です。確認や承認はいりません）。マネーフォワードの取り込みで自動で記録された入金は知らせません。',
      '「消す」は自分の画面から消すだけで、相手には残ります。1年たったものは全員から消えます。'] }),
    pending.length ? h('section', { class: 'card' }, h('h2', {}, '予約中'), pending.map((n) => noticeItem(n, { pending: true }))) : null,
    h('section', { class: 'card' },
      h('div', { class: 'button-row notice-tools' },
        clearable.length ? h('button', { type: 'button', class: 'small', onclick: (ev) => busy(ev.currentTarget, async () => {
          await setNoticeReads(clearable, { hidden: true });
          toast(`既読の${clearable.length}件を消しました（自分の画面だけ）。`);
          render();
        }) }, '既読をまとめて消す') : null,
        hiddenCount ? h('button', { type: 'button', class: 'small', onclick: () => { state.showHiddenNotices = !showHidden; render(); } },
          showHidden ? '消したものを隠す' : `消したものも表示（${hiddenCount}件）`) : null),
      list.length ? list.map((n) => noticeItem(n, { unread: unread.has(n.id), actions: actionsOf(n) }))
        : h('p', { class: 'muted' }, hiddenCount ? '表示するお知らせはありません（消したものは上のボタンで表示できます）。' : 'お知らせはまだありません。')));
  // opening the page marks what was for me as read (the dots stay until the next visit)
  if (unread.size) {
    const rows = [...unread].map((id) => ({ notice_id: id, member_id: mine }));
    db.insertRows('notice_reads', rows).then((saved) => {
      state.noticeReads.push(...(Array.isArray(saved) ? saved : rows));
      updateBell();
    }).catch((e) => console.error('mark notices read failed', e));
  }
}

// ホーム's page head: the same as the top bar (who is logged in, and the お知らせ to look at).
function homeHeadInfo() {
  const m = me();
  const count = attentionNotices().length;
  return h('div', { class: 'home-head-info' },
    h('a', { class: `home-user ${personClass(m.id)}`, href: '#/settings/account' }, nick(m),
      m.role === 'admin' && !/管理者/.test(nick(m)) ? h('span', { class: 'head-role' }, '管理者') : null),
    h('a', { class: 'home-bell', href: '#/notices', 'aria-label': count ? `お知らせ（未読 ${count}件）` : 'お知らせ' }, icon('bell'),
      count ? h('span', { class: 'bell-count' }, count > 99 ? '99+' : String(count)) : null));
}

// ホーム: the unread お知らせ for me (or everyone), each can be marked as read here.
function unreadNoticesCard() {
  const list = attentionNotices();
  if (list.length === 0) return null;
  const waiting = pendingAcks().length;
  return h('section', { class: 'card unread-notices' },
    sectionHead('bell', `未読のお知らせ（${list.length}件${waiting ? `・うち確認待ち ${waiting}件` : ''}）`, { href: '#/notices', text: 'お知らせへ' }),
    list.slice(0, 10).map((n) => noticeItem(n, { unread: !noticeRead(n), actions: noticeRead(n) ? [] : [['既読にする', async () => { await setNoticeReads([n]); render(); }]] })),
    list.length > 10 ? h('p', { class: 'muted small' }, `ほか${list.length - 10}件はお知らせで見られます。`) : null);
}

function renderNoticeForm() {
  const people = state.members.filter((m) => m.active && m.email).sort(meFirst);
  const boxes = people.map((m) => ({ m, input: h('input', { type: 'checkbox', value: m.id, checked: m.id !== me().id, id: `to-${m.id}` }) }));
  const title = h('input', { type: 'text', id: 'notice-title', maxlength: NOTICE_TITLE_MAX, required: true });
  const body = h('textarea', { id: 'notice-body', maxlength: NOTICE_BODY_MAX, rows: 5 });
  const at = h('input', { type: 'datetime-local', id: 'notice-at' });
  const error = h('p', { class: 'error', role: 'alert' });
  const send = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    error.textContent = '';
    const to = boxes.filter((b) => b.input.checked).map((b) => b.m.id);
    const t = title.value.trim();
    const text = body.value.trim();
    const when = at.value ? new Date(at.value) : null;
    if (to.length === 0) error.textContent = '宛先を選んでください。';
    else if (!t) error.textContent = 'タイトルを入力してください。';
    else if (t.length > NOTICE_TITLE_MAX) error.textContent = `タイトルは${NOTICE_TITLE_MAX}文字以内で入力してください。`;
    else if (text.length > NOTICE_BODY_MAX) error.textContent = `本文は${NOTICE_BODY_MAX}文字以内で入力してください。`;
    else if (when && Number.isNaN(when.getTime())) error.textContent = '送る日時が正しくありません。';
    else if (when && when.getTime() < Date.now() - 60000) error.textContent = '送る日時は今より後にしてください（空欄ならすぐ送ります）。';
    if (error.textContent) return;
    const everyone = people.every((m) => to.includes(m.id));
    await db.insertRows('notices', [{ kind: 'message', from_member: me().id, to_members: everyone ? [] : to, title: t, body: text, deliver_at: (when || new Date()).toISOString() }]);
    await reloadNotices();
    toast(when ? `予約しました（${formatTime(when.toISOString())}のあとに送ります）。` : '送りました。端末への通知は10分ほどで届きます。');
    location.hash = '#/notices';
  }) }, '送る');
  setView('メッセージを送る', pageHead({ title: 'メッセージを送る', icon: 'bell', back: { href: '#/notices', text: 'お知らせへ' } }),
    h('section', { class: 'card' },
      h('fieldset', { class: 'field' }, h('legend', {}, '宛先'), h('div', { class: 'recipients' },
        boxes.map((b) => h('label', { for: `to-${b.m.id}` }, b.input, nick(b.m) + (b.m.id === me().id ? '（自分）' : ''))))),
      h('div', { class: 'field' }, h('label', { for: 'notice-title' }, 'タイトル', h('span', { class: 'req' }, ' *')), title),
      h('div', { class: 'field' }, h('label', { for: 'notice-body' }, '本文'), body),
      h('div', { class: 'field' }, h('label', { for: 'notice-at' }, '送る日時（空欄ならすぐ）'), at),
      error),
    h('div', { class: 'actions sticky-actions' }, send));
}

// ---------------------------------------------------------------- ワークフロー (2026-11-07)
//
// One mechanism for asking others: a type says when its content takes effect, how people answer and who
// answers; requests are made and answered only through the database functions (wf_submit, wf_reply,
// wf_withdraw), which also do what an approved request does (a chore counted, a payment recorded).

// 申請書 (2026-12-02): as in a general workflow system, each request is a document (#/workflow/r/<id>) with its
// number, content, attachments, the records it is about, who answered, the history with comments, and the
// actions; an approver may send it back (差し戻し) and the applicant corrects it and sends it again (再申請).

const WF_STATUS = { open: '返事待ち', returned: '差し戻し', done: '完了', rejected: '却下', withdrawn: '取り下げ', cancelled: '取り消し' };
const WF_REPLY = { approved: '承認', rejected: '却下', acked: '確認' };
const WF_ACTION = { submitted: '申請', resubmitted: '再申請', acked: '確認', approved: '承認', rejected: '却下', returned: '差し戻し',
  withdrawn: '取り下げ', cancelled: '取り消し', commented: 'コメント', changed: '変更の追加' };
const WF_TABS = { mine: 'やること', applied: '自分の申請', all: 'すべて' };
const WF_ACTIVE = ['open', 'returned'];
// 申請書の種類 (2026-12-07): what can be asked for from 申請 → 新しい申請, by category. 変更の回覧 is made by the app.
const WF_CATALOG = [
  { category: '家事', types: [{ key: 'chore_done', text: '対価のある家事をやった日（やる日）を申請します。払う人が承認すると1回分として数え、その対価が払う人の未払いに入ります。', who: '払う人が承認' }] },
  { category: 'お金', types: [{ key: 'payment', text: '人に払ったお金（家事の対価、立て替えの精算など）を申請します。受け取った人が承認すると、支払いとして数えます。家計費とは関係ありません。', who: '受け取った人が承認' }] },
  { category: '一般', types: [
    { key: 'circular', text: '決めたこと・変えたことを知らせます。相手が「確認しました」を押します。アプリの中身は変わりません。', who: '選んだ人が確認' },
    { key: 'proposal', text: '決める前に了承をとります。全員が承認したら決定です。アプリの中身は変わりません。', who: '選んだ人が承認' }] },
];
const CHORE_BACK_DAYS = 30; // 家事の実施: how far back a day can be asked for
// a chore's 「今日はやらない」 is kept (so the daily question is not asked again) but is not a 申請書
const wfListed = (r) => !(r.type_key === 'chore_done' && r.payload && r.payload.skip);

const wfType = (key) => state.wfTypes.find((t) => t.key === key) || { key, name: key, reply: 'ack', timing: 'after' };
const wfReplyOf = (r, memberId) => state.wfReplies.find((x) => x.request_id === r.id && x.member_id === memberId);
const wfNo = (r) => (r.seq ? `No.${r.seq}` : '');
const wfUrl = (r) => `#/workflow/r/${r.id}`;
const wfEventsOf = (r) => state.wfEvents.filter((e) => e.request_id === r.id);
const wfLastEvent = (r, action) => wfEventsOf(r).filter((e) => e.action === action).at(-1) || null;
const wfCanManage = (r) => Boolean(me() && r.applicant && (r.applicant === me().id || isAdmin()));
const wfWaitsForMe = (r) => Boolean(me() && r.status === 'open' && (r.approvers || []).includes(me().id) && !wfReplyOf(r, me().id));
const wfReturnedToMe = (r) => Boolean(me() && r.status === 'returned' && r.applicant === me().id);
// what waits for me: an answer, or correcting what was sent back to me
const myTurn = () => state.wfRequests.filter((r) => wfWaitsForMe(r) || wfReturnedToMe(r));
// my requests decided in the last 3 days (ホーム shows how they ended, 2026-12-16)
const myRecentResults = () => state.wfRequests.filter((r) => me() && r.applicant === me().id && r.type_key !== 'change' && ['done', 'rejected'].includes(r.status)
  && Date.now() - Date.parse(r.decided_at || r.updated_at || r.created_at) < 3 * 86400000).slice(0, 5);

// Where a request stands, in words: whom it waits for, or how it ended.
function wfStateText(r) {
  const verb = wfType(r.type_key).reply === 'ack' ? '確認' : '承認';
  if (r.status === 'open') {
    const waiting = (r.approvers || []).filter((id) => !wfReplyOf(r, id));
    return waiting.length ? `${waiting.map((id) => memberNick(id)).join('・')}の${verb}待ち` : `${verb}待ち`;
  }
  if (r.status === 'returned') return '差し戻されました';
  if (r.status === 'done') return `${verb}されました`;
  if (r.status === 'rejected') return '却下されました';
  if (r.status === 'withdrawn') return r.payload && r.payload.skip ? 'やらない' : '取り下げました';
  if (r.status === 'cancelled') return '取り消しました';
  return WF_STATUS[r.status] || r.status;
}

// Why it was sent back or rejected: { member_id, comment, at } (the history, or the answer of older requests).
function wfReason(r) {
  const action = r.status === 'returned' ? 'returned' : r.status === 'rejected' ? 'rejected' : null;
  if (!action) return null;
  const e = wfLastEvent(r, action);
  if (e) return { member_id: e.member_id, comment: e.comment || '', at: e.created_at };
  const x = state.wfReplies.find((y) => y.request_id === r.id && y.reply === action);
  return x ? { member_id: x.member_id, comment: x.comment || '', at: x.replied_at } : null;
}

async function wfCall(name, args, done) {
  try {
    const result = await db.rpc(name, args);
    await reloadWorkflow();
    updateBell();
    if (done) toast(done);
    return result;
  } catch (e) {
    const text = String((e && (e.detail || e.message)) || '');
    if (/already answered for this day/.test(text)) toast('この日はもう返事をしています。', 'error');
    else if (/already decided|not sent back/.test(text)) toast('もう決まっています。画面を更新してください。', 'error');
    else if (/comment required/.test(text)) toast('コメントを入力してください。', 'error');
    else if (/not asked|not yours|only the/.test(text)) toast('この操作はできません。', 'error');
    else handleError(e);
    throw e;
  }
}

// What the one who answers does, in a line, by type (変更の回覧: by what changed).
function wfHint(r) {
  const group = r.type_key === 'change' ? String(r.key || '').split(':')[1] : null;
  if (group === 'reports') return '振り込んだという報告です（計算には使いません）。金額・日付に心当たりがあれば「確認しました」。';
  if (r.type_key === 'change') return 'もう反映された変更です。内容を見たら「確認しました」。';
  return {
    circular: '内容を読んだら「確認しました」。',
    proposal: '賛成なら「承認」。直してほしいときは「差し戻し」、認めないときは「却下」（どちらも理由を書きます）。',
    chore_done: 'やっていれば「承認」（1回分として数えます）。日付などが違うときは理由を書いて「差し戻し」。',
    payment: '受け取っていれば「承認」（支払いとして数えます）。違うときは理由を書いて「差し戻し」。',
  }[r.type_key] || '内容を見て返事をしてください。';
}

// What a request is about, in a line (家事の実施 and 支払い).
function wfDetail(r) {
  const p = r.payload || {};
  if (r.type_key === 'chore_done' && p.value !== undefined) return `1回の価値 ${yen(p.value)}（${memberNick(p.payer_id)}が${memberNick(p.member_id)}に払う）`;
  if (r.type_key === 'payment' && p.amount) {
    const chore = p.chore_id ? state.chores.find((c) => c.id === p.chore_id) : null;
    return `${memberNick(p.from)} → ${memberNick(p.to)} ${yen(p.amount)}（${dateText(p.paid_on)}）${chore ? `・${chore.name}の分` : p.chore_id ? '・家事の対価' : ''}`;
  }
  return null;
}

// Who answers it and how far they are (承認経路; everyone at the same time).
function wfRouteStatus(r) {
  return (r.approvers || []).map((id) => {
    const x = wfReplyOf(r, id);
    const waiting = !x && r.status === 'open';
    return h('span', { class: x ? (x.reply === 'rejected' ? 'not-acked' : 'acked') : waiting ? 'waiting' : '' },
      `${memberNick(id)} ${x ? `${WF_REPLY[x.reply]}（${formatTime(x.replied_at)}）` : waiting ? '未' : '—'}${x && x.comment ? `「${x.comment}」` : ''}`);
  });
}

// The buttons of a request for the current member. comment: the comment box (needed for 差し戻し).
function wfActions(r, comment) {
  const t = wfType(r.type_key);
  const act = (label, fn, cls = 'small') => h('button', { type: 'button', class: cls, onclick: (ev) => busy(ev.currentTarget, async () => {
    if ((await fn()) !== false) render();
  }) }, label);
  const text = () => (comment ? comment.value.trim() : '');
  const actions = [];
  if (wfWaitsForMe(r) && t.reply === 'ack') {
    actions.push(act('確認しました', () => wfCall('wf_reply', { p_request: r.id, p_reply: 'acked', p_comment: text() || null }, '確認しました。'), 'small primary'));
  }
  if (wfWaitsForMe(r) && t.reply === 'approve') {
    actions.push(act('承認', () => wfCall('wf_reply', { p_request: r.id, p_reply: 'approved', p_comment: text() || null }, '承認しました。'), 'small primary'));
    if (comment) {
      const needReason = (what) => {
        toast(`${what}の理由をコメントに書いてください。`, 'error');
        comment.focus();
        return false;
      };
      actions.push(act('差し戻し', async () => {
        if (!text()) return needReason('差し戻し');
        await wfCall('wf_reply', { p_request: r.id, p_reply: 'returned', p_comment: text() }, '差し戻しました。申請した人に通知します。');
        return true;
      }));
      actions.push(act('却下', async () => {
        if (!text()) return needReason('却下');
        if (!confirm('却下すると、この申請はここで終わります（直して出し直してほしいときは「差し戻し」）。却下しますか？')) return false;
        await wfCall('wf_reply', { p_request: r.id, p_reply: 'rejected', p_comment: text() }, '却下しました。申請した人に通知します。');
        return true;
      }, 'small danger'));
    }
  }
  if (r.status === 'returned' && wfCanManage(r)) actions.push(h('a', { class: 'button small primary', href: `#/workflow/edit/${r.id}` }, '直して再申請'));
  if (WF_ACTIVE.includes(r.status) && wfCanManage(r) && r.type_key !== 'change') {
    actions.push(act('取り下げ', async () => {
      if (!confirm('この申請を取り下げますか？')) return false;
      await wfCall('wf_withdraw', { p_request: r.id }, '取り下げました。');
      return true;
    }));
  }
  if (r.status === 'done' && wfCanManage(r) && ['chore_done', 'payment'].includes(r.type_key)) {
    actions.push(act('取り消し', async () => {
      if (!confirm('承認済みの記録を取り消します（数えなくなります）。よろしいですか？')) return false;
      await wfCall('wf_withdraw', { p_request: r.id }, '取り消しました。相手に通知します。');
      return true;
    }, 'small danger'));
  }
  return actions;
}

// One request in a list (申請, ホーム): a row that opens its 申請書 — what it is and where it stands (2026-12-16:
// the comment boxes and buttons of every request made the lists hard to read; answers are given on the 申請書).
function wfItem(r) {
  const t = wfType(r.type_key);
  const turn = wfWaitsForMe(r) ? 'あなたの返事待ち' : wfReturnedToMe(r) ? '直して再申請' : null;
  const reason = wfReason(r);
  return h('a', { class: `wf-row${turn ? ' turn' : ''}`, href: wfUrl(r) },
    h('span', { class: 'wf-row-title' }, r.title),
    h('span', { class: `wf-row-state status-${r.status}` }, turn || wfStateText(r)),
    h('span', { class: 'wf-row-sub' }, [t.name, wfNo(r), r.applicant ? memberNick(r.applicant) : 'アプリ', formatTime(r.created_at)].filter(Boolean).join('・')),
    reason && reason.comment ? h('span', { class: 'wf-row-reason' }, `理由：${reason.comment}`) : null);
}

// #/workflow/<tab>: やること (my answer or correction), 自分の申請 (with their results) and すべて, newest first.
function renderWorkflow(sub, param, extra, extra2) {
  if (sub === 'new') {
    renderWorkflowNew(param, extra, extra2);
    return;
  }
  if (sub === 'r') {
    renderWorkflowRequest(param);
    return;
  }
  if (sub === 'edit') {
    renderWorkflowResubmit(param);
    return;
  }
  const tab = WF_TABS[sub] ? sub : (myTurn().length ? 'mine' : 'applied');
  const meId = me().id;
  const base = (tab === 'mine' ? myTurn()
    : tab === 'applied' ? state.wfRequests.filter((r) => r.applicant === meId)
      : state.wfRequests).filter(wfListed);
  const typeKeys = [...new Set(base.map((r) => r.type_key))];
  if (state.wfTypeFilter && !typeKeys.includes(state.wfTypeFilter)) state.wfTypeFilter = '';
  const typeSelect = tab === 'mine' || typeKeys.length < 2 ? null : h('select', { id: 'wf-type-filter', 'aria-label': '種類で絞り込む' },
    h('option', { value: '' }, 'すべての種類'),
    [...state.wfTypes].sort((x, y) => x.sort - y.sort).filter((t) => typeKeys.includes(t.key))
      .map((t) => h('option', { value: t.key, selected: t.key === state.wfTypeFilter }, t.name)));
  const tabs = Object.entries(WF_TABS).map(([key, label]) => ({ key, label: key === 'mine' && myTurn().length ? `${label}（${myTurn().length}）` : label, href: `#/workflow/${key}` }));
  const listBox = h('div', { class: 'wf-list' });
  const draw = () => {
    const list = base.filter((r) => !typeSelect || !state.wfTypeFilter || r.type_key === state.wfTypeFilter);
    const empty = tab === 'mine' ? 'あなたの返事や直しを待っている申請はありません。' : tab === 'applied' ? 'まだ申請していません（「新しい申請」から送れます）。' : 'まだありません。';
    listBox.replaceChildren(...(list.length ? list.slice(0, 200).map(wfItem) : [h('p', { class: 'muted' }, empty)]),
      ...(list.length > 200 ? [h('p', { class: 'muted small' }, `新しい順に200件まで表示しています（全${list.length}件）。`)] : []));
  };
  if (typeSelect) {
    typeSelect.addEventListener('change', () => {
      state.wfTypeFilter = typeSelect.value;
      draw();
    });
  }
  draw();
  setView('申請', pageHead({ title: '申請', icon: 'workflow', tabs, tab,
    action: h('a', { class: 'button primary', href: '#/workflow/new' }, '新しい申請'),
    help: ['申請', '「やること」は、あなたの返事を待っている申請と、差し戻されて直しを待っている申請です。',
      '「自分の申請」では、出した申請がどうなったか（承認・却下・差し戻しとその理由）が見られます。行を押すと申請書が開きます。'] }),
    h('section', { class: 'card' }, typeSelect ? h('div', { class: 'wf-tools' }, typeSelect) : null, listBox));
}

// The records a 変更の回覧 is about (payload.refs), each with its attachments and a link to it.
function wfRefItems(r) {
  const seen = new Set();
  const refs = ((r.payload && r.payload.refs) || []).filter((x) => x && x.id && !seen.has(`${x.table}:${x.id}`) && seen.add(`${x.table}:${x.id}`));
  return refs.map((ref) => {
    if (ref.table === 'deposit_reports') {
      const x = state.depositReports.find((d) => d.id === ref.id);
      if (!x) return h('li', { class: 'wf-ref muted' }, '入金の報告（削除されました）');
      const files = attachmentsOf('report', x.id);
      return h('li', { class: 'wf-ref' },
        h('a', { href: `#/deposit-report/${x.id}` }, `入金の報告：${memberNick(x.member_id)} ${dateText(x.paid_on)} ${yen(x.amount)}`),
        x.memo ? h('p', { class: 'small notice-body' }, x.memo) : null,
        files.length ? attachmentThumbs(files) : h('p', { class: 'small muted' }, '添付の画像はありません。'));
    }
    if (ref.table === 'shared_entries') {
      const x = state.sharedEntries.find((e) => e.id === ref.id);
      if (!x) return h('li', { class: 'wf-ref muted' }, '入金・立替の記録（削除されました）');
      const files = attachmentsOf('entry', x.id);
      return h('li', { class: 'wf-ref' },
        h('a', { href: `#/shared-entry/${x.id}` }, `${memberNick(x.member_id)} ${ymLabel(x.ym)}「${x.label}」 ${yen(x.amount)}`),
        x.memo ? h('p', { class: 'small notice-body' }, x.memo) : null,
        files.length ? attachmentThumbs(files) : null);
    }
    return null;
  }).filter(Boolean);
}

// The content of a request, by type.
function wfContent(r) {
  const p = r.payload || {};
  const row = (label, value) => (value === null || value === undefined || value === '' ? null : [h('dt', {}, label), h('dd', {}, value)]);
  if (r.type_key === 'payment') {
    const chore = p.chore_id ? state.chores.find((c) => c.id === p.chore_id) : null;
    return h('dl', { class: 'wf-meta' }, row('払った人', personChip(p.from)), row('受け取った人', personChip(p.to)), row('金額', yen(Number(p.amount || 0))),
      row('払った日', p.paid_on ? dateText(p.paid_on) : null), row('家事の対価', p.chore_id ? (chore ? chore.name : '（削除された家事）') : null),
      row(p.chore_id ? 'メモ' : '用途', p.memo || r.body || null));
  }
  if (r.type_key === 'chore_done') {
    const chore = state.chores.find((c) => c.id === p.chore_id);
    return h('dl', { class: 'wf-meta' }, row('家事', chore ? h('a', { href: `#/chore/${chore.id}` }, chore.name) : '（削除された家事）'),
      row('やった日', p.date ? dateText(p.date) : null),
      row('1回の価値', p.value !== undefined ? `${yen(p.value)}（${memberNick(p.payer_id)}が払う）` : null), row('メモ', r.body || null));
  }
  const refs = r.type_key === 'change' ? wfRefItems(r) : [];
  return [
    r.body ? h('p', { class: 'notice-body' }, r.body) : h('p', { class: 'muted' }, '（本文はありません）'),
    refs.length ? [h('h3', { class: 'wf-sub' }, '元の記録'), h('ul', { class: 'wf-refs' }, refs)] : null,
  ];
}

// The history of a request (made before the history was kept: what the request itself tells).
function wfHistory(r) {
  const events = wfEventsOf(r);
  if (events.length) return events;
  return [{ member_id: r.applicant, action: 'submitted', created_at: r.created_at },
    ...state.wfReplies.filter((x) => x.request_id === r.id).map((x) => ({ member_id: x.member_id, action: x.reply, comment: x.comment, created_at: x.replied_at }))];
}

// #/workflow/r/<id>: the 申請書 — where it stands (and why) first, its content, my answer; the history folded.
function renderWorkflowRequest(id) {
  const r = state.wfRequests.find((x) => x.id === id);
  const head = (title) => pageHead({ title, icon: 'workflow', back: { href: '#/workflow', text: '申請へ' } });
  if (!r) {
    setView('申請書', head('申請書'), h('section', { class: 'card' }, h('p', {}, 'この申請書は見つかりませんでした。'), h('a', { href: '#/workflow' }, '申請へ戻る')));
    return;
  }
  const t = wfType(r.type_key);
  const mine = wfWaitsForMe(r);
  const comment = mine ? h('textarea', { id: 'wf-reply-comment', maxlength: 1000, rows: 2,
    placeholder: t.reply === 'approve' ? '差し戻し・却下のときは理由' : '任意' }) : null;
  const actions = wfActions(r, comment);
  const files = attachmentsOf('request', r.id);
  const manage = WF_ACTIVE.includes(r.status) && wfCanManage(r) && r.type_key !== 'change';
  let attachNode = files.length ? attachmentThumbs(files) : null;
  if (manage) {
    const box = attachmentBox('request', r.id, r.type_key === 'payment' ? '添付（振込の画面など）' : '添付');
    // adding images is folded (most requests have none)
    attachNode = [attachNode, h('details', { class: 'wf-attach' }, h('summary', {}, files.length ? '画像を追加・削除' : '画像を添付'), box.el,
      h('button', { type: 'button', class: 'small', onclick: (ev) => busy(ev.currentTarget, async () => {
        const list = box.files();
        if (!list.length) {
          toast('追加する画像を選んでください。', 'error');
          return;
        }
        const saved = await uploadAttachments('request', r.id, list, box.status);
        toast(saved === list.length ? '画像を保存しました。' : '保存できなかった画像があります。', saved === list.length ? 'info' : 'error');
        render();
      }) }, '画像を保存'))];
  }
  const canComment = Boolean(me() && (r.applicant === me().id || (r.approvers || []).includes(me().id) || isAdmin()));
  const note = canComment ? h('textarea', { id: 'wf-note', maxlength: 1000, rows: 2 }) : null;
  const events = wfHistory(r);
  const history = events.map((e) => h('li', { class: `wf-event wf-event-${e.action}` },
    h('div', { class: 'wf-event-head' },
      h('span', { class: 'wf-event-action' }, WF_ACTION[e.action] || e.action),
      h('span', {}, e.member_id ? memberNick(e.member_id) : 'アプリ'),
      h('span', { class: 'muted small' }, formatTime(e.created_at))),
    e.comment ? h('p', { class: 'notice-body' }, e.comment) : null));
  const reason = wfReason(r);
  const headline = mine ? `あなたの${t.reply === 'ack' ? '確認' : '返事'}を待っています`
    : wfReturnedToMe(r) ? '差し戻されました。直して再申請してください' : wfStateText(r);
  const many = (r.approvers || []).length > 1;
  const stateBox = h('div', { class: `wf-state status-${r.status}${mine || wfReturnedToMe(r) ? ' turn' : ''}` },
    h('strong', {}, headline),
    reason ? h('p', {}, `${memberNick(reason.member_id)}より：${reason.comment || '（理由は書かれていません）'}`) : null,
    many && r.status === 'open' ? h('p', { class: 'small ack-status' }, wfRouteStatus(r).flatMap((x, i) => (i ? ['・', x] : [x]))) : null,
    r.decided_at && !WF_ACTIVE.includes(r.status) ? h('p', { class: 'small muted' }, formatTime(r.decided_at)) : null);
  // my answer in its own card; what the applicant (or an administrator) does stays on the 申請書
  const ANSWERS = ['確認しました', '承認', '差し戻し', '却下'];
  const answers = actions.filter((b) => ANSWERS.includes(b.textContent));
  const others = actions.filter((b) => !ANSWERS.includes(b.textContent));
  setView(`申請書 ${wfNo(r)}`.trim(), head('申請書'),
    h('section', { class: 'card wf-doc' },
      h('div', { class: 'notice-title' }, h('span', { class: 'tag tag-type' }, t.name),
        h('span', { class: `tag tag-status status-${r.status}` }, WF_STATUS[r.status] || r.status)),
      h('h2', { class: 'wf-doc-title' }, r.title),
      h('p', { class: 'muted small' }, [wfNo(r), r.applicant ? memberNick(r.applicant) : 'アプリ（自動）', formatTime(r.created_at)].filter(Boolean).join('・')),
      stateBox,
      wfContent(r),
      attachNode,
      r.url && /^#\//.test(r.url) && r.url !== '#/workflow' ? h('p', {}, h('a', { class: 'more', href: r.url }, '関連する画面を開く', icon('chevron', 'ic ic-sm'))) : null,
      others.length ? h('div', { class: 'button-row wf-manage' }, others) : null),
    mine ? h('section', { class: 'card wf-answer' }, h('h2', {}, 'あなたの返事'),
      h('p', { class: 'small' }, wfHint(r)),
      h('div', { class: 'field' }, h('label', { for: 'wf-reply-comment' }, 'コメント'), comment),
      h('div', { class: 'button-row' }, answers)) : null,
    h('details', { class: 'card wf-more' },
      h('summary', {}, `履歴・コメント（${events.length}件）`),
      h('ol', { class: 'wf-history' }, history),
      note ? [h('div', { class: 'field' }, h('label', { for: 'wf-note' }, 'コメントを書く'), note),
        h('div', { class: 'button-row' }, h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => {
          if (!note.value.trim()) {
            toast('コメントを入力してください。', 'error');
            return;
          }
          await wfCall('wf_comment', { p_request: r.id, p_comment: note.value.trim() }, 'コメントを送りました。相手に通知します。');
          render();
        }) }, 'コメントを送る'))] : null));
}

// #/workflow/edit/<id>: correct a request that was sent back and send it again (再申請).
function renderWorkflowResubmit(id) {
  const r = state.wfRequests.find((x) => x.id === id);
  if (!r || r.status !== 'returned' || !wfCanManage(r)) {
    location.hash = r ? wfUrl(r) : '#/workflow';
    return;
  }
  const p = r.payload || {};
  const returned = wfLastEvent(r, 'returned');
  const error = h('p', { class: 'error', role: 'alert' });
  const note = h('textarea', { id: 'wf-resend-note', maxlength: 1000, rows: 3 });
  let fields;
  let collect; // returns the arguments, or null after showing what is wrong
  if (r.type_key === 'payment') {
    const amount = h('input', { type: 'text', inputmode: 'numeric', id: 'resend-amount', class: 'num', value: String(p.amount || '') });
    const paidOn = h('input', { type: 'date', id: 'resend-on', value: p.paid_on || '' });
    const memo = h('input', { type: 'text', id: 'resend-memo', maxlength: 1000, value: p.memo || '' });
    fields = [
      h('p', { class: 'muted small' }, `${memberNick(p.from)} → ${memberNick(p.to)}（払った人と受け取った人は変えられません。違うときは取り下げて、新しく送ってください）`),
      h('div', { class: 'field' }, h('label', { for: 'resend-amount' }, '金額（円）', h('span', { class: 'req' }, ' *')), amount),
      h('div', { class: 'field' }, h('label', { for: 'resend-on' }, '払った日'), paidOn),
      h('div', { class: 'field' }, h('label', { for: 'resend-memo' }, p.chore_id ? 'メモ' : '用途', p.chore_id ? null : h('span', { class: 'req' }, ' *')), memo)];
    collect = () => {
      const v = parseYen(amount.value);
      if (!(v >= 1 && v <= 10000000)) error.textContent = '金額は1円から1,000万円までで入力してください。';
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn.value)) error.textContent = '払った日を入力してください。';
      else if (!p.chore_id && !memo.value.trim()) error.textContent = '用途を入力してください（例：旅行代の精算）。';
      if (error.textContent) return null;
      return { p_title: null, p_body: null, p_payload: { from: p.from, to: p.to, amount: v, paid_on: paidOn.value, chore_id: p.chore_id || null, memo: memo.value.trim() } };
    };
  } else if (r.type_key === 'chore_done') {
    const chore = state.chores.find((c) => c.id === p.chore_id);
    const date = h('input', { type: 'date', id: 'resend-date', value: p.date || '' });
    fields = [
      h('p', {}, `家事：${chore ? chore.name : '（削除された家事）'}`),
      h('div', { class: 'field' }, h('label', { for: 'resend-date' }, 'やった日（やる日）'), date)];
    collect = () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date.value)) error.textContent = 'やった日を入力してください。';
      if (error.textContent) return null;
      return { p_title: null, p_body: null, p_payload: { chore_id: p.chore_id, date: date.value } };
    };
  } else {
    const title = h('input', { type: 'text', id: 'resend-title', maxlength: 100, value: r.title });
    const body = h('textarea', { id: 'resend-body', maxlength: 2000, rows: 5 });
    body.value = r.body || '';
    fields = [
      h('div', { class: 'field' }, h('label', { for: 'resend-title' }, 'タイトル', h('span', { class: 'req' }, ' *')), title),
      h('div', { class: 'field' }, h('label', { for: 'resend-body' }, '内容'), body)];
    collect = () => {
      if (!title.value.trim()) error.textContent = 'タイトルを入力してください。';
      if (error.textContent) return null;
      return { p_title: title.value.trim(), p_body: body.value.trim(), p_payload: {} };
    };
  }
  const send = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    error.textContent = '';
    const args = collect();
    if (!args) return;
    await wfCall('wf_resubmit', { p_request: r.id, ...args, p_comment: note.value.trim() || null }, '直して再申請しました。相手に通知します。');
    location.hash = wfUrl(r);
  }) }, '再申請する');
  setView('直して再申請', pageHead({ title: '直して再申請', icon: 'workflow', back: { href: wfUrl(r), text: '申請書へ' } }),
    returned ? h('section', { class: 'card wf-guide' }, h('h2', {}, '差し戻しの理由'), h('p', { class: 'notice-body' }, returned.comment || ''),
      h('p', { class: 'muted small' }, `${memberNick(returned.member_id)}・${formatTime(returned.created_at)}`)) : null,
    h('section', { class: 'card' },
      h('p', { class: 'muted small' }, `${wfNo(r)} ${wfType(r.type_key).name}。直して送ると、回す相手にもう一度返事を頼みます（前の返事と差し戻しは履歴に残ります）。添付は申請書の画面で追加・削除できます。`),
      fields,
      h('div', { class: 'field' }, h('label', { for: 'wf-resend-note' }, '再申請のコメント（任意）'), note),
      error),
    h('div', { class: 'actions sticky-actions' }, send));
}

// #/workflow/new: the kinds of 申請書 by category; #/workflow/new/<type>[/<param>[/<extra>]]: its form.
function renderWorkflowNew(typeKey, param, extra) { // e.g. chore_done/<chore>/<date>, payment/<who or due:…>
  if (typeKey === 'chore_done') renderChoreDoneForm(param, extra);
  else if (typeKey === 'payment') renderPaymentForm(param);
  else if (typeKey === 'circular' || typeKey === 'proposal') renderWorkflowForm(typeKey);
  else renderWorkflowCatalog();
}

function renderWorkflowCatalog() {
  const myChores = myPaidChores();
  const item = (x) => {
    const t = wfType(x.key);
    const unavailable = x.key === 'chore_done' && myChores.length === 0
      ? 'あなたが担当の、対価のある家事はありません（家事の編集で「対価を払う人」を選ぶと使えます）。' : null;
    return h('div', { class: 'wf-kind' },
      h('div', { class: 'wf-kind-text' },
        h('h3', {}, t.name, h('span', { class: 'tag' }, x.who)),
        h('p', { class: 'small muted' }, x.text),
        unavailable ? h('p', { class: 'small' }, unavailable) : null),
      unavailable ? null : h('a', { class: 'button primary', href: `#/workflow/new/${x.key}` }, '申請する'));
  };
  setView('新しい申請', pageHead({ title: '新しい申請', icon: 'workflow', back: { href: '#/workflow', text: '申請へ' } }),
    WF_CATALOG.map((g) => h('section', { class: 'card' }, h('h2', {}, g.category), g.types.map(item))),
    h('p', { class: 'muted small' }, '予算・負担率や入金・立替の記録を変えたときは、変えた人以外にお知らせが届きます（申請や確認はいりません。以前の「変更の回覧」は「すべて」に残っています）。'));
}

function renderWorkflowForm(typeKey) {
  const t = wfType(typeKey);
  const people = state.members.filter((m) => m.active && m.email && m.id !== me().id).sort(meFirst);
  // the administrator's account is asked only when chosen (nobody answers from it, 2026-12-16)
  const onlyAdmins = people.every((m) => m.role === 'admin');
  const boxes = people.map((m) => ({ m, input: h('input', { type: 'checkbox', value: m.id, checked: onlyAdmins || m.role !== 'admin', id: `wf-to-${m.id}` }) }));
  const title = h('input', { type: 'text', id: 'wf-title', maxlength: 100, required: true });
  const body = h('textarea', { id: 'wf-body', maxlength: 2000, rows: 5 });
  const attach = attachmentBox('request', null, '添付（任意）');
  const error = h('p', { class: 'error', role: 'alert' });
  const send = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    error.textContent = '';
    const to = boxes.filter((b) => b.input.checked).map((b) => b.m.id);
    if (!title.value.trim()) error.textContent = 'タイトルを入力してください。';
    else if (to.length === 0) error.textContent = '回す相手を選んでください。';
    if (error.textContent) return;
    const id = await wfCall('wf_submit', { p_type: typeKey, p_title: title.value.trim(), p_body: body.value.trim(), p_payload: {}, p_approvers: to });
    if (!id) return;
    const files = attach.files();
    const saved = files.length ? await uploadAttachments('request', id, files, attach.status) : 0;
    toast(`送りました。相手に通知します。${files.length && saved < files.length ? '保存できなかった画像があります。' : ''}`, files.length && saved < files.length ? 'error' : 'info');
    location.hash = `#/workflow/r/${id}`;
  }) }, '送る');
  setView(t.name, pageHead({ title: t.name, icon: 'workflow', back: { href: '#/workflow/new', text: '申請書の種類へ' } }),
    h('section', { class: 'card' },
      h('p', { class: 'muted small' }, typeKey === 'circular'
        ? '決めたこと・変えたことを知らせ、相手が「確認しました」を押します（アプリの中身は変わりません）。'
        : '決める前に了承をとります。全員が承認したら決定、1人でも却下したら却下、差し戻されたら直して再申請します（アプリの中身は変わりません）。'),
      h('fieldset', { class: 'field' }, h('legend', {}, '回す相手'), h('div', { class: 'recipients' },
        boxes.map((b) => h('label', { for: `wf-to-${b.m.id}` }, b.input, nick(b.m))))),
      h('div', { class: 'field' }, h('label', { for: 'wf-title' }, 'タイトル', h('span', { class: 'req' }, ' *')), title),
      h('div', { class: 'field' }, h('label', { for: 'wf-body' }, '内容'), body),
      attach.el,
      error),
    h('div', { class: 'actions sticky-actions' }, send));
}

// ホーム: what waits for my answer (up to 5) and how my requests of the last 3 days ended.
function myTurnCard() {
  const list = myTurn();
  const results = myRecentResults();
  if (list.length === 0 && results.length === 0) return null;
  return h('section', { class: `card${list.length ? ' unread-notices' : ''}` },
    list.length ? [sectionHead('check', `申請：あなたの番（${list.length}件）`, { href: '#/workflow/mine', text: '申請へ' }),
      h('div', { class: 'wf-list' }, list.slice(0, 5).map(wfItem))] : null,
    results.length ? [list.length ? h('h3', { class: 'wf-sub' }, '最近決まった自分の申請') : sectionHead('check', '申請の結果', { href: '#/workflow/applied', text: '申請へ' }),
      h('div', { class: 'wf-list' }, results.map(wfItem))] : null);
}

// ---------------------------------------------------------------- 家事の対価 (2026-11-07)
//
// A chore can be done for its price: the one who asks (paid_by) pays the assignee the chore's value of one
// time for each time that was asked for (家事の実施) and approved. A daily question (prompt_hour) asks the
// assignee whether they do it today. Payments between people (個人間の支払い) are approved by who got them.

const isPaidChore = (c) => Boolean(c && c.paid_by && c.assignee_type === 'member' && c.assignee_id && c.status !== 'closed');
const hourJST = () => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
// a 「いいえ」 (やらない) of the day
const choreSkipped = (c, date) => state.wfRequests.find((r) => r.type_key === 'chore_done' && r.payload && r.payload.chore_id === c.id && r.payload.date === date
  && r.status === 'withdrawn' && r.payload.skip);
// the answer of the day: its 申請書 (also one sent after a 「いいえ」), else the 「いいえ」
const choreAnswer = (c, date) => choreApplied(c, date) || choreSkipped(c, date);
// a 申請書 of the day (not a 「いいえ」): one per chore and day
const choreApplied = (c, date) => state.wfRequests.find((r) => r.type_key === 'chore_done' && r.payload && r.payload.chore_id === c.id && r.payload.date === date
  && !r.payload.skip && ['open', 'returned', 'done'].includes(r.status));
// the chores done for their price that I can ask for (an administrator: all of them)
const myPaidChores = () => state.chores.filter((c) => isPaidChore(c) && (c.assignee_id === me().id || isAdmin()));
const choreFormUrl = (c, date) => `#/workflow/new/chore_done/${c.id}${date ? `/${date}` : ''}`;

// The chores whose daily question waits for my answer today.
function pendingChoreAsks() {
  if (!me()) return [];
  const today = todayJST();
  return state.chores.filter((c) => isPaidChore(c) && c.assignee_id === me().id && Number.isInteger(c.prompt_hour)
    && c.prompt_hour <= hourJST() && !choreAnswer(c, today));
}

// 「やらない」: kept so that the daily question is not asked again that day (not shown as a 申請書). Asked to
// confirm (2026-12-16: a 「いいえ」 by mistake could not be seen or undone; now it is shown and 「やっぱりやった」 sends one).
function choreSkipButton(c, date) {
  return h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => {
    if (!confirm(`${dateText(date)}の「${c.name}」は、やらないと記録します。よろしいですか？`)) return;
    try {
      await wfCall('wf_submit', { p_type: 'chore_done', p_title: null, p_body: null, p_payload: { chore_id: c.id, date, skip: true }, p_approvers: null },
        'やらないと記録しました。');
    } catch {
      // told by wfCall; the screen shows the answer that is there
    }
    render();
  }) }, 'やらない');
}

function choreAskBox(c, date) {
  const applied = choreApplied(c, date);
  if (applied) {
    return h('p', { class: 'chore-answer' }, `${dateText(date)}：やる（`, h('a', { href: wfUrl(applied) }, `${wfNo(applied)} ${wfStateText(applied)}`), '）');
  }
  if (choreSkipped(c, date)) {
    return h('div', { class: 'chore-answer' }, h('p', {}, `${dateText(date)}：やらない`),
      h('a', { class: 'button', href: choreFormUrl(c, date) }, 'やっぱりやった'));
  }
  return h('div', { class: 'choice-row' },
    h('a', { class: 'button primary', href: choreFormUrl(c, date) }, 'やる（申請へ）'),
    choreSkipButton(c, date));
}

function choreAskCards() {
  return pendingChoreAsks().map((c) => h('section', { class: 'card notice' },
    h('p', { class: 'with-icon alert-title' }, icon('chore'), `今日「${c.name}」をやりますか？`),
    h('p', { class: 'muted small' }, `やるときは申請書を送ります（${memberNick(c.paid_by)}が承認したら1回 ${yen(choreValue(c))}）。`),
    choreAskBox(c, todayJST())));
}

// #/chore-ask/<chore>/<date>: the daily question (push) — やる / やらない, or the answer already given.
function renderChoreAsk(id, date) {
  const c = state.chores.find((x) => x.id === id);
  const today = todayJST();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') && date <= today ? date : today;
  const head = pageHead({ title: '家事の確認', icon: 'chores', back: { href: '#/', text: 'ホームへ' } });
  if (!isPaidChore(c)) {
    setView('家事の確認', head, h('section', { class: 'card' }, h('p', {}, 'この家事は、対価のある家事ではありません。')));
    return;
  }
  setView('家事の確認', head, h('section', { class: 'card' },
    h('h2', {}, day === today ? `今日「${c.name}」をやりますか？` : `${dateText(day)}「${c.name}」をやりましたか？`),
    c.assignee_id !== me().id && !isAdmin() ? h('p', { class: 'muted' }, `${memberNick(c.assignee_id)}が答えます。`)
      : [h('p', { class: 'muted small' }, `やるときは申請書を送ります（${memberNick(c.paid_by)}が承認したら1回 ${yen(choreValue(c))}）。`), choreAskBox(c, day)]));
}

// 家事の実施 (#/workflow/new/chore_done/<chore>/<date>): the chore and the day (today or up to CHORE_BACK_DAYS
// before), an optional photo; the one who pays approves it. 「やらない」 is answered on the question, not here.
function renderChoreDoneForm(choreId, date) {
  const today = todayJST();
  const minDay = new Date(Date.parse(`${today}T00:00:00Z`) - CHORE_BACK_DAYS * 86400000).toISOString().slice(0, 10);
  const chores = myPaidChores();
  const head = pageHead({ title: '家事の実施', icon: 'workflow', back: { href: '#/workflow/new', text: '申請書の種類へ' } });
  if (chores.length === 0) {
    const c = state.chores.find((x) => x.id === choreId);
    setView('家事の実施', head, h('section', { class: 'card' }, h('p', {}, c && isPaidChore(c)
      ? `この家事は${memberNick(c.assignee_id)}が申請します。` : 'あなたが担当の、対価のある家事はありません。')));
    return;
  }
  const chore = h('select', { id: 'chore-done-chore' }, chores.map((c) => h('option', { value: c.id, selected: c.id === choreId },
    `${c.name}${c.assignee_id === me().id ? '' : `（担当 ${memberNick(c.assignee_id)}）`}`)));
  const day = h('input', { type: 'date', id: 'chore-done-date', min: minDay, max: today,
    value: /^\d{4}-\d{2}-\d{2}$/.test(date || '') && date >= minDay && date <= today ? date : today });
  const info = h('p', { class: 'small' });
  const status = h('p', { class: 'small', role: 'status' });
  const attach = attachmentBox('request', null, '添付（任意・写真など）');
  const error = h('p', { class: 'error', role: 'alert' });
  const choreOf = () => chores.find((c) => c.id === chore.value) || null;
  let applied = null;
  const send = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    error.textContent = '';
    const c = choreOf();
    if (!c) error.textContent = '家事を選んでください。';
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(day.value) || day.value < minDay || day.value > today) error.textContent = `やった日は今日から${CHORE_BACK_DAYS}日前までで選んでください。`;
    else if (choreApplied(c, day.value)) error.textContent = 'この日はもう申請しています。';
    if (error.textContent) return;
    let id;
    try {
      id = await wfCall('wf_submit', { p_type: 'chore_done', p_title: null, p_body: null,
        p_payload: { chore_id: c.id, date: day.value, skip: false, ...(choreSkipped(c, day.value) ? { after_skip: true } : {}) }, p_approvers: null });
    } catch {
      sync(); // told by wfCall; shows the answer that is there
      return;
    }
    if (!id) return;
    const files = attach.files();
    const saved = files.length ? await uploadAttachments('request', id, files, attach.status) : 0;
    toast(`${memberNick(c.paid_by)}に承認を頼みました。${files.length && saved < files.length ? '保存できなかった画像があります。' : ''}`, files.length && saved < files.length ? 'error' : 'info');
    location.hash = `#/workflow/r/${id}`;
  }) }, '送る');
  const sync = () => {
    const c = choreOf();
    info.textContent = c ? `${memberNick(c.paid_by)}が承認したら1回分として数えます（1回 ${yen(choreValue(c))}・${memberNick(c.paid_by)}が${memberNick(c.assignee_id)}に払う）。` : '';
    applied = c && /^\d{4}-\d{2}-\d{2}$/.test(day.value) ? choreApplied(c, day.value) : null;
    const skipped = !applied && c && /^\d{4}-\d{2}-\d{2}$/.test(day.value) ? choreSkipped(c, day.value) : null;
    status.replaceChildren(...(applied ? ['この日はもう申請しています（', h('a', { href: wfUrl(applied) }, `${wfNo(applied)} ${wfStateText(applied)}`), '）。']
      : skipped ? ['この日は「やらない」と答えています。やった場合は、このまま送ってください。'] : []));
    send.disabled = Boolean(applied);
  };
  chore.addEventListener('change', sync);
  day.addEventListener('change', sync);
  sync();
  setView('家事の実施', head,
    h('section', { class: 'card' },
      h('p', { class: 'muted small' }, `対価のある家事をやった日（やる日）を申請します。今日から${CHORE_BACK_DAYS}日前まで選べます。日付などが違うときは、払う人が差し戻します。`),
      h('div', { class: 'field' }, h('label', { for: 'chore-done-chore' }, '家事'), chore),
      h('div', { class: 'field' }, h('label', { for: 'chore-done-date' }, 'やった日（やる日）'), day),
      info, status,
      attach.el,
      error),
    h('div', { class: 'actions sticky-actions' }, send));
}

// 家事の対価 of a period per pair (who pays → who does), the same numbers on 家事 and on お金 → 個人間の支払い.
function choreBalancesOf(period) {
  const paidChores = state.chores.filter(isPaidChore);
  const pending = state.wfRequests
    .filter((r) => r.type_key === 'chore_done' && r.status === 'open' && r.payload && !r.payload.skip && r.payload.payer_id)
    .map((r) => ({ payer_id: r.payload.payer_id, member_id: r.payload.member_id, value: r.payload.value }));
  return choreBalances({ records: state.choreRecords, payments: state.personPayments, pending,
    pairsOf: paidChores.map((c) => ({ payer: c.paid_by, doer: c.assignee_id })) }, period);
}

// One pair's 家事の対価: carried over, this period's times per chore, paid, unpaid at the end, and the times
// waiting for approval. origin: 'chores' | 'money' (where 「払いました」 comes back to).
function choreBalanceCard(b, period, origin) {
  const isYear = period.length === 4;
  const label = isYear ? `${Number(period)}年` : ymLabel(period);
  const canPay = me() && (me().id === b.payer || isAdmin());
  const payHref = b.end > 0 ? `#/workflow/new/payment/due:${b.payer}:${b.doer}:${b.end}:${origin}` : `#/workflow/new/payment/${b.doer}`;
  return h('section', { class: 'card reward-card' },
    h('h2', { class: 'with-icon' }, icon('yen'), `家事の対価 ${memberNick(b.payer)} → ${memberNick(b.doer)}（${label}）`),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, '家事'), h('th', { class: 'num' }, '回数'), h('th', { class: 'num' }, '対価'))),
      h('tbody', {},
        h('tr', {}, h('th', { scope: 'row' }, `${isYear ? '前年' : '前月'}までの未払い（繰越）`), h('td', {}), h('td', { class: 'num' }, signedYen(b.carry))),
        b.chores.map((c) => h('tr', {}, h('td', {}, c.name), h('td', { class: 'num' }, `${c.times}回`), h('td', { class: 'num' }, yen(c.value)))),
        b.chores.length === 0 ? h('tr', {}, h('td', { colspan: '3', class: 'muted' }, 'この期間に承認された回はありません。')) : null,
        h('tr', { class: 'total' }, h('th', { scope: 'row' }, '対価の合計'), h('td', {}), h('td', { class: 'num' }, yen(b.owed))),
        h('tr', {}, h('th', { scope: 'row' }, '払った額'), h('td', {}), h('td', { class: 'num' }, yen(b.paid))),
        h('tr', { class: 'total' }, h('th', { scope: 'row' }, `未払い（${isYear ? '年末' : '月末'}・繰越を含む）`), h('td', {}), h('td', { class: `num${b.end > 0 ? ' due' : ''}` }, signedYen(b.end))),
        b.pending.times ? h('tr', { class: 'muted' }, h('th', { scope: 'row' }, '承認待ち（参考・合計に入らない）'), h('td', { class: 'num' }, `${b.pending.times}回`), h('td', { class: 'num' }, yen(b.pending.value))) : null))),
    // on お金 the list below has its own 「払いました」, so only the unpaid is offered here
    canPay && (origin === 'chores' || b.end > 0)
      ? h('div', { class: 'actions' }, h('a', { class: 'button primary', href: payHref }, b.end > 0 ? `未払いを払う（${yen(b.end)}）` : '払いました')) : null);
}

function choreRewardView(period) {
  const cards = choreBalancesOf(period).map((b) => choreBalanceCard(b, period, 'chores'));
  return cards.length ? cards : h('section', { class: 'card' }, h('p', { class: 'muted' }, '対価のある家事はまだありません（家事の編集で「対価を払う人」を選ぶと使えます）。'));
}

// The months of a year of one pair: 対価, 払った額 and the unpaid at each month's end.
function choreYearTable(year, payer, doer) {
  const rows = [];
  for (let m = 1; m <= 12; m += 1) {
    const ym = `${year}-${String(m).padStart(2, '0')}`;
    if (ym > thisYM()) break;
    const b = choreBalancesOf(ym).find((x) => x.payer === payer && x.doer === doer);
    if (b) rows.push({ ym, ...b });
  }
  if (!rows.length) return null;
  return h('section', { class: 'card' }, h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('caption', { class: 'small muted' }, `家事の対価の月ごと（${memberNick(payer)} → ${memberNick(doer)}）`),
    h('thead', {}, h('tr', {}, h('th', {}, '月'), h('th', { class: 'num' }, '対価'), h('th', { class: 'num' }, '払った額'), h('th', { class: 'num' }, '月末の未払い'))),
    h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, `${Number(r.ym.slice(5))}月`), h('td', { class: 'num' }, yen(r.owed)), h('td', { class: 'num' }, yen(r.paid)),
      h('td', { class: `num${r.end > 0 ? ' due' : ''}` }, signedYen(r.end))))))));
}

// 「払いました」: a payment from one person to another (個人間の支払い), for a chore (家事の対価) or anything
// else. The one who got it confirms it (承認); up to MAX_ATTACHMENTS images (the transfer screen etc.).
// param: a member id (from 家事の対価: for a chore, to that person) or 'other' (from お金: anything else).
function renderPaymentForm(param) {
  // 'due:<payer>:<doer>:<amount>:<origin>': paying what is unpaid of 家事の対価 (from its card)
  const due = /^due:([^:]+):([^:]+):(\d+):(chores|money)$/.exec(param || '');
  const fromMoney = param === 'other' || Boolean(due && due[4] === 'money');
  const toParam = due ? due[2] : param === 'other' ? null : param;
  const paidChores = state.chores.filter(isPaidChore);
  const choreOf = (id) => paidChores.find((c) => c.id === id) || null;
  const senders = state.members.filter((m) => m.active && m.email).sort(meFirst);
  const from = isAdmin() ? h('select', { id: 'pay-from' }, senders.map((m) => h('option', { value: m.id, selected: m.id === me().id }, nick(m)))) : null;
  const fromId = () => (from ? from.value : me().id);
  const to = h('select', { id: 'pay-to' }, senders.map((m) => h('option', { value: m.id, selected: m.id === toParam }, nick(m))));
  if (!toParam) {
    const other = senders.find((m) => m.id !== me().id);
    if (other) to.value = other.id;
  }
  const amount = h('input', { type: 'text', inputmode: 'numeric', id: 'pay-amount', class: 'num', value: due ? due[3] : '' });
  const paidOn = h('input', { type: 'date', id: 'pay-on', value: todayJST() });
  const kindChore = h('input', { type: 'radio', name: 'pay-kind', id: 'pay-kind-chore', value: 'chore', disabled: paidChores.length === 0 });
  const kindOther = h('input', { type: 'radio', name: 'pay-kind', id: 'pay-kind-other', value: 'other' });
  const useChore = (Boolean(due) || param !== 'other') && paidChores.length > 0;
  kindChore.checked = useChore;
  kindOther.checked = !useChore;
  const chore = h('select', { id: 'pay-chore' }, paidChores.map((c) => h('option', { value: c.id, selected: c.assignee_id === toParam && (!due || c.paid_by === due[1]) }, `${c.name}（${memberNick(c.paid_by)} → ${memberNick(c.assignee_id)}）`)));
  const memo = h('input', { type: 'text', id: 'pay-memo', maxlength: 1000 });
  const memoLabel = h('label', { for: 'pay-memo' });
  const choreField = h('div', { class: 'field' }, h('label', { for: 'pay-chore' }, 'どの家事の分か'), chore);
  const attach = attachmentBox('request', null, '添付（振込の画面など）');
  const error = h('p', { class: 'error', role: 'alert' });
  const sync = () => {
    const isChore = kindChore.checked;
    choreField.hidden = !isChore;
    memoLabel.replaceChildren(isChore ? 'メモ' : '用途', isChore ? null : h('span', { class: 'req' }, ' *'));
    memo.placeholder = isChore ? '' : '例：旅行代の精算';
    // a chore payment goes from the one who pays for it to the one who does it
    if (isChore) {
      const c = choreOf(chore.value);
      if (c) {
        to.value = c.assignee_id;
        if (from) from.value = c.paid_by;
      }
    }
  };
  for (const el of [kindChore, kindOther, chore]) el.addEventListener('change', sync);
  sync();
  const send = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    error.textContent = '';
    const v = parseYen(amount.value);
    const isChore = kindChore.checked;
    const text = memo.value.trim();
    if (!(v >= 1 && v <= 10000000)) error.textContent = '金額は1円から1,000万円までで入力してください。';
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn.value)) error.textContent = '払った日を入力してください。';
    else if (fromId() === to.value) error.textContent = '払った人と受け取った人が同じです。';
    else if (isChore && !choreOf(chore.value)) error.textContent = 'どの家事の分かを選んでください。';
    else if (!isChore && !text) error.textContent = '用途を入力してください（例：旅行代の精算）。';
    if (error.textContent) return;
    const id = await wfCall('wf_submit', { p_type: 'payment', p_title: null, p_body: null,
      p_payload: { from: fromId(), to: to.value, amount: v, paid_on: paidOn.value, chore_id: isChore ? chore.value : null, memo: text }, p_approvers: null });
    if (!id) return;
    const files = attach.files();
    const saved = files.length ? await uploadAttachments('request', id, files, attach.status) : 0;
    toast(`${memberNick(to.value)}に「受け取りました」の確認を頼みました。${files.length && saved < files.length ? '保存できなかった画像があります。' : ''}`);
    location.hash = `#/workflow/r/${id}`;
  }) }, '送る');
  setView('個人間の支払い', pageHead({ title: '個人間の支払い', icon: 'workflow',
    back: fromMoney ? { href: '#/flow/person', text: '個人間の支払いへ' } : param ? { href: '#/chores/pay', text: '家事の対価へ' } : { href: '#/workflow/new', text: '申請書の種類へ' } }),
    h('section', { class: 'card' },
      h('p', { class: 'muted small' }, '受け取った人が「承認（受け取りました）」を押すと、支払いとして数えます。家計費とは関係ありません。'),
      h('fieldset', { class: 'field radio-row' }, h('legend', {}, '種類'),
        h('label', { for: 'pay-kind-chore' }, kindChore, ' 家事の対価'),
        h('label', { for: 'pay-kind-other' }, kindOther, ' それ以外'),
        paidChores.length === 0 ? h('p', { class: 'muted small' }, '対価のある家事はまだありません。') : null),
      choreField,
      from ? h('div', { class: 'field' }, h('label', { for: 'pay-from' }, '払った人'), from) : null,
      h('div', { class: 'field' }, h('label', { for: 'pay-to' }, '受け取った人'), to),
      h('div', { class: 'field' }, h('label', { for: 'pay-amount' }, '金額（円）', h('span', { class: 'req' }, ' *')), amount),
      h('div', { class: 'field' }, h('label', { for: 'pay-on' }, '払った日'), paidOn),
      h('div', { class: 'field' }, memoLabel, memo),
      attach.el,
      error),
    h('div', { class: 'actions sticky-actions' }, send));
}

// お金 → 個人間の支払い: every payment between people in the period (by the day it was paid), what is
// waiting for the one who got it, and the totals of the confirmed ones in each direction.
function personPaymentsView(period) {
  const isYear = period.length === 4;
  const rows = state.wfRequests
    .filter((r) => r.type_key === 'payment' && r.payload && r.payload.paid_on && r.payload.paid_on.startsWith(isYear ? `${period}-` : period))
    .sort((a, b) => b.payload.paid_on.localeCompare(a.payload.paid_on) || String(b.created_at).localeCompare(String(a.created_at)));
  const totals = new Map();
  for (const r of rows.filter((x) => x.status === 'done')) {
    const k = `${r.payload.from}>${r.payload.to}`;
    totals.set(k, (totals.get(k) || 0) + Number(r.payload.amount || 0));
  }
  const ids = [...new Set(rows.flatMap((r) => [r.payload.from, r.payload.to]))];
  const pairs = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const ab = totals.get(`${ids[i]}>${ids[j]}`) || 0;
      const ba = totals.get(`${ids[j]}>${ids[i]}`) || 0;
      if (ab || ba) pairs.push({ a: ids[i], b: ids[j], ab, ba });
    }
  }
  const label = isYear ? `${Number(period)}年` : ymLabel(period);
  const purpose = (r) => {
    const c = r.payload.chore_id ? state.chores.find((x) => x.id === r.payload.chore_id) : null;
    if (r.payload.chore_id) return `家事の対価${c ? `（${c.name}）` : ''}${r.payload.memo ? `・${r.payload.memo}` : ''}`;
    return r.payload.memo || r.body || '';
  };
  const item = (r) => {
    const files = attachmentsOf('request', r.id);
    return h('li', { class: `payment-item status-${r.status}` },
      h('div', { class: 'payment-line' },
        h('span', { class: 'payment-date' }, dateText(r.payload.paid_on)),
        h('span', { class: 'payment-who' }, `${memberNick(r.payload.from)} → ${memberNick(r.payload.to)}`),
        h('span', { class: 'num payment-amount' }, yen(Number(r.payload.amount || 0))),
        h('span', { class: `tag tag-status status-${r.status}` }, r.status === 'open' ? '確認待ち' : r.status === 'done' ? '確定' : WF_STATUS[r.status] || r.status)),
      purpose(r) ? h('p', { class: 'small muted' }, purpose(r)) : null,
      files.length ? attachmentThumbs(files) : null,
      h('a', { class: 'small', href: wfUrl(r) }, `申請書を開く${wfNo(r) ? `（${wfNo(r)}）` : ''}`));
  };
  const balances = choreBalancesOf(period).map((b) => [choreBalanceCard(b, period, 'money'), isYear ? choreYearTable(period, b.payer, b.doer) : null]);
  return [
    balances,
    h('section', { class: 'card' },
      h('h2', { class: 'with-icon' }, icon('yen'), `個人間の支払い（${label}）`,
        helpButton('個人間の支払い', '二人の間のお金のやり取りの記録です。家計費（負担額・共用口座・予算）には入りません。',
          '「払いました」で申請し、受け取った人が「申請」の画面で「承認（受け取りました）」を押すと確定します。',
          '合計は確定したものだけです。家事の対価の分は、家事 → 家事の対価 の未払いにも反映されます。')),
      pairs.map((p) => {
        const net = p.ab - p.ba;
        return h('table', { class: 'table payment-totals' },
          h('caption', { class: 'small muted' }, '確定した支払いの合計'),
          h('tbody', {},
            h('tr', {}, h('th', { scope: 'row' }, `${memberNick(p.a)} → ${memberNick(p.b)}`), h('td', { class: 'num' }, yen(p.ab))),
            h('tr', {}, h('th', { scope: 'row' }, `${memberNick(p.b)} → ${memberNick(p.a)}`), h('td', { class: 'num' }, yen(p.ba))),
            h('tr', { class: 'total' }, h('th', { scope: 'row' }, '差し引き'),
              h('td', { class: 'num' }, net === 0 ? '0円' : `${memberNick(net > 0 ? p.a : p.b)} → ${memberNick(net > 0 ? p.b : p.a)} ${yen(Math.abs(net))}`))));
      }),
      rows.length ? h('ul', { class: 'payment-list' }, rows.map(item))
        : h('p', { class: 'muted' }, 'この期間の支払いはありません。'),
      h('div', { class: 'actions' }, h('a', { class: 'button primary', href: '#/workflow/new/payment/other' }, '払いました'))),
  ];
}

// ---------------------------------------------------------------- setup / login

function renderSetupNeeded() {
  setView('初期設定', h('section', { class: 'card' },
    h('h1', {}, '初期設定が必要です'),
    h('p', {}, 'web/js/config.js に Supabase の URL と公開キーを設定してください。'),
    h('p', { class: 'muted' }, '手順は docs/setup.md を参照してください。')));
}

// Logged in, but not an active member of the user master: no data is readable (RLS).
function renderNotMember() {
  setView('利用できません', h('section', { class: 'card' },
    h('h1', {}, 'このアカウントは利用者として登録されていません'),
    h('p', {}, `ログイン中: ${db.currentEmail() || ''}`),
    h('p', {}, '管理者に、ユーザーマスターへの登録（または有効化）を依頼してください。'),
    h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => { await db.signOut('local'); resetState(); render(); }) }, 'ログアウト')));
}

function renderLogin() {
  const email = h('input', { type: 'email', id: 'login-email', autocomplete: 'username', required: true });
  const password = h('input', { type: 'password', id: 'login-password', autocomplete: 'current-password', required: true });
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'ログイン');
  const form = h('form', {
    class: 'card login',
    onsubmit: async (ev) => {
      ev.preventDefault();
      error.textContent = '';
      if (!email.value.trim() || !password.value) {
        error.textContent = 'メールアドレスとパスワードを入力してください。';
        return;
      }
      submit.disabled = true;
      try {
        await db.signIn(email.value.trim(), password.value);
        password.value = '';
        resetState();
        // the page that was opened (e.g. from a notification) stays; only the password page goes home
        if (!/^#\//.test(location.hash) || route().page === 'password') location.hash = '#/';
        await render();
      } catch (e) {
        console.error(e.detail || e);
        error.textContent = e instanceof AppError ? e.message : 'ログインに失敗しました。';
      } finally {
        submit.disabled = false;
      }
    },
  },
  h('h1', {}, 'HouseHub'),
  state.loginNotice ? h('p', { class: 'error', role: 'alert' }, state.loginNotice) : null,
  h('label', { for: 'login-email' }, 'メールアドレス'), email,
  h('label', { for: 'login-password' }, 'パスワード'), password,
  error, submit);
  state.loginNotice = null;
  setView('ログイン', form, forgotPasswordBox(email));
}

// 「パスワードを忘れた場合」: Supabase e-mails a link that opens this app (see handleAuthLink).
function forgotPasswordBox(loginEmail) {
  const email = h('input', { type: 'email', id: 'reset-email', autocomplete: 'username', maxlength: 254 });
  const status = h('p', { role: 'status' });
  const send = h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => {
    status.className = '';
    const value = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || value.length > 254) {
      status.className = 'error';
      status.textContent = 'メールアドレスを正しく入力してください。';
      return;
    }
    await db.requestPasswordReset(value, `${location.origin}${location.pathname}`);
    status.className = 'muted';
    status.textContent = '登録されているメールアドレスなら、パスワードの再設定のメールを送りました。メールのリンクを、この端末で開いてください（リンクは一定時間で使えなくなります）。';
  }) }, '再設定のメールを送る');
  const box = h('details', { class: 'card forgot' },
    h('summary', {}, 'パスワードを忘れた場合'),
    h('label', { for: 'reset-email' }, '再設定するメールアドレス'), email, send, status);
  box.addEventListener('toggle', () => {
    if (box.open && !email.value) email.value = loginEmail.value.trim();
  });
  return box;
}

// Opened from a link in an e-mail (invite / password reset): keep the session, then set a password.
async function handleAuthLink() {
  const link = db.linkFragment(location.hash);
  if (!link) return;
  const base = `${location.pathname}${location.search}`;
  window.history.replaceState(null, '', `${base}#/`); // the tokens must not stay in the address bar or history
  if (link.error) {
    state.loginNotice = link.error;
    return;
  }
  try {
    await db.signInWithLink(link);
    resetState();
    state.passwordFromLink = true;
    window.history.replaceState(null, '', `${base}#/password`);
  } catch (e) {
    console.error(e.detail || e);
    await db.signOut('local').catch(() => {});
    state.loginNotice = 'メールのリンクでログインできませんでした。もう一度「パスワードを忘れた場合」からメールを送ってください。';
  }
}

// Change the password: with the current one, or (after an e-mail link) without it.
function renderPassword() {
  const fromLink = Boolean(state.passwordFromLink);
  const current = h('input', { type: 'password', id: 'pw-current', autocomplete: 'current-password' });
  const next = h('input', { type: 'password', id: 'pw-new', autocomplete: 'new-password', maxlength: db.MAX_PASSWORD, placeholder: `${db.MIN_PASSWORD}文字以上` });
  const again = h('input', { type: 'password', id: 'pw-again', autocomplete: 'new-password', maxlength: db.MAX_PASSWORD });
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'パスワードを変更');
  const done = fromLink ? '#/' : '#/settings/account';
  const form = h('form', { class: 'card form', novalidate: true, onsubmit: (ev) => {
    ev.preventDefault();
    busy(submit, async () => {
      error.textContent = '';
      const problem = !fromLink && !current.value ? '今のパスワードを入力してください。'
        : next.value.length < db.MIN_PASSWORD ? `新しいパスワードは${db.MIN_PASSWORD}文字以上にしてください。`
          : new TextEncoder().encode(next.value).length > db.MAX_PASSWORD ? '新しいパスワードが長すぎます（半角72文字まで）。'
            : next.value !== again.value ? '確認用のパスワードが一致しません。'
              : !fromLink && next.value === current.value ? '今と同じパスワードです。別のパスワードにしてください。' : null;
      if (problem) {
        error.textContent = problem;
        return;
      }
      if (!fromLink) {
        try {
          await db.signIn(db.currentEmail(), current.value);
        } catch (e) {
          console.error(e.detail || e);
          error.textContent = e.status === 400 || e.status === 401 ? '今のパスワードが違います。' : e.message;
          return;
        }
      }
      try {
        await db.changePassword(next.value);
      } catch (e) {
        console.error(e.detail || e);
        error.textContent = e instanceof AppError ? e.message : 'パスワードを変更できませんでした。';
        return;
      }
      for (const i of [current, next, again]) i.value = '';
      state.passwordFromLink = false;
      toast('パスワードを変更しました。');
      location.hash = done;
    });
  } },
  fromLink ? h('p', {}, `${db.currentEmail() || ''} の新しいパスワードを決めてください。`) : null,
  fromLink ? null : h('div', { class: 'field' }, h('label', { for: 'pw-current' }, '今のパスワード'), current),
  h('div', { class: 'field' }, h('label', { for: 'pw-new' }, '新しいパスワード'), next),
  h('div', { class: 'field' }, h('label', { for: 'pw-again' }, '新しいパスワード（確認）'), again),
  error,
  h('div', { class: 'actions' }, h('a', { class: 'button', href: done, onclick: () => { state.passwordFromLink = false; } }, fromLink ? 'あとで' : 'キャンセル'), submit));
  setView('パスワードの変更', pageHead({ title: fromLink ? 'パスワードの設定' : 'パスワードの変更', icon: 'settings', back: fromLink ? null : { href: '#/settings/account', text: '設定へ' } }), form);
}

// ---------------------------------------------------------------- home

const URGENCY_ICON = { past: 'check', crit: 'alert', warn: 'clock', ok: 'clock' };
// Short ledger names for the small dashboard tiles.

function ledgerIcon(ledger, extra = '') {
  return h('span', { class: `icbox lg-${ledger} ${extra}`.trim() }, icon(LEDGER_ICONS[ledger]));
}

// Status is shown by color + icon + text (never by color alone).
function eventBadge(e) {
  const u = urgency(e.daysLeft);
  const text = e.daysLeft < 0 ? `${-e.daysLeft}日前に過ぎました` : e.daysLeft === 0 ? '今日' : `あと${e.daysLeft}日`;
  return h('span', { class: `badge badge-${u}` }, icon(URGENCY_ICON[u]), text);
}

function eventList(events) {
  if (events.length === 0) return h('p', { class: 'muted' }, '近い予定はありません。');
  return h('ul', { class: 'events' }, events.map((e) => h('li', {},
    eventBadge(e),
    h('div', {},
      h('div', { class: 'event-name' }, h('a', { href: `#/view/${e.ledger}/${e.id}` }, e.name)),
      h('div', { class: 'muted small' }, `${e.label}・${e.date}`)))));
}

// Big "days left" panel on a detail page, with an elapsed-period gauge when the start date is known.
function deadlineHero(e, r) {
  const u = urgency(e.daysLeft);
  const start = e.type === 'warranty' ? r.purchase_date : e.type === 'contract_renewal' ? r.contract_date : null;
  const startN = start ? toDayNumber(start) : null;
  const endN = toDayNumber(e.date);
  const todayN = toDayNumber(todayJST());
  let gauge = null;
  if (startN !== null && endN > startN) {
    const ratio = Math.min(Math.max((todayN - startN) / (endN - startN), 0), 1);
    const fill = h('div', { class: `gauge-fill gauge-${u}` });
    fill.style.width = `${Math.round(ratio * 100)}%`; // CSSOM, allowed by the CSP
    gauge = [
      h('div', { class: 'gauge', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(ratio * 100), 'aria-label': `期間の経過 ${Math.round(ratio * 100)}%` }, fill),
      h('div', { class: 'gauge-scale muted small' }, h('span', {}, start), h('span', {}, `経過 ${Math.round(ratio * 100)}%`), h('span', {}, e.date)),
    ];
  }
  return h('section', { class: `card deadline deadline-${u}` },
    h('h2', { class: 'with-icon' }, icon('clock'), e.label),
    h('div', { class: 'deadline-main' },
      e.daysLeft < 0
        ? h('span', { class: 'deadline-days' }, '過ぎました')
        : [h('span', { class: 'deadline-days num' }, e.daysLeft === 0 ? '今日' : String(e.daysLeft)), e.daysLeft === 0 ? null : h('span', { class: 'deadline-unit' }, '日')],
      h('span', { class: 'deadline-date' }, eventBadge(e), h('span', { class: 'muted small' }, `${e.date}まで`))),
    gauge);
}

// Shortcuts from the 関連リンク of accounts (named after the bank) and cards (named after the link).
function bankShortcuts() {
  const pick = (r) => r.links.find((l) => /ログイン/.test(l.label)) || r.links[0];
  const live = (r) => r.status !== 'closed' && r.links && r.links.length > 0;
  return [
    ...state.data.accounts.filter(live).map((a) => ({ label: a.institution || a.name, url: pick(a).url })),
    ...state.data.cards.filter(live).map((c) => ({ label: pick(c).label || c.name, url: pick(c).url })),
  ].filter((v, i, list) => list.findIndex((x) => x.url === v.url) === i);
}

function backupReminder() {
  const total = LEDGER_ORDER.reduce((n, k) => n + state.data[k].length, 0);
  if (total === 0) return null;
  const last = state.settings.last_backup_at;
  const days = last ? Math.floor((Date.now() - Date.parse(last)) / 86400000) : null;
  if (days !== null && days < BACKUP_REMIND_DAYS) return null;
  return h('section', { class: 'card notice' },
    h('p', {}, days === null ? 'まだバックアップしていません。' : `最後のバックアップから${days}日たっています。`),
    h('a', { href: '#/settings/data', class: 'button' }, '設定画面でバックアップする'));
}

function weekdayJa(iso) {
  return '日月火水木金土'[new Date(`${iso}T00:00:00Z`).getUTCDay()];
}

function kpi(label, value, unit, cls = '') {
  return h('div', { class: `kpi ${cls}`.trim() }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value num' }, value, h('small', {}, unit)));
}

function sectionHead(iconName, title, link, help) {
  return h('h2', { class: 'with-icon' }, icon(iconName), title, help ? helpButton(title, ...help) : null,
    link ? h('a', { class: 'more', href: link.href }, link.text, icon('chevron', 'ic ic-sm')) : null);
}

function renderHome() {
  const today = todayJST();
  const events = upcomingEvents(collectEvents(state.data, today));
  const shortcuts = [...(state.settings.shortcuts || DEFAULT_SHORTCUTS), ...bankShortcuts()];
  const pushHint = h('div');
  const [, m, d] = today.split('-').map(Number);

  // ホーム: the signed-in person's deposits, today's chores, deadlines, shortcuts (2026-11-01)
  setView('ホーム',
    pageHead({ title: `${m}/${d}(${weekdayJa(today)})`, icon: 'home', action: homeHeadInfo() }),
    alertCards(),
    choreAskCards(),
    myTurnCard(),
    unreadNoticesCard(),
    backupReminder(),
    pushHint,
    h('div', { class: 'dash-grid' },
      sharedHomeCard(),
      todayChoresCard(),
      h('section', { class: 'card' },
        sectionHead('clock', '期限が近い予定'),
        events.some((e) => e.daysLeft >= 0) ? timelineChart(events) : null,
        eventList(events)),
      h('section', { class: 'card' },
        sectionHead('link', 'ショートカット', null, ['口座・カードの台帳の「関連リンク」も表示します。その他は設定画面で変更できます。']),
        h('div', { class: 'shortcuts' }, shortcuts.map(shortcutTile)))));

  if (push.pushSupported() && state.settings.vapid_public_key) {
    push.deviceStatus(state.settings.vapid_public_key, me().id).then((st) => {
      if (st.status === 'ok') return;
      pushHint.replaceChildren(h('section', { class: `card notice${st.status === 'broken' ? ' alert-card' : ''}` },
        h('p', { class: 'with-icon' }, icon('bell'), st.status === 'broken'
          ? 'この端末の通知の登録が切れています。登録し直してください。'
          : 'この端末ではまだ通知を受け取る設定をしていません。'),
        h('a', { href: '#/settings/account', class: 'button' }, st.status === 'broken' ? '通知を登録し直す' : '通知を設定する')));
    }).catch((e) => console.error(`push status check failed: ${e.message}`));
  }
}

// ---------------------------------------------------------------- money flow

const MAX_FLOW_ACCOUNTS = 8; // categorical palette slots; the rest is folded into "その他"

// The account chosen as the shared account (settings, admin only); null when not set or deleted.
// Account name with the details that tell accounts apart (branch, kind, last 4 digits only).
function accountLabel(a) {
  const details = [a.branch, a.kind, a.last4 && `下4桁 ${a.last4}`].filter(Boolean);
  return details.length ? `${a.name}（${details.join('・')}）` : a.name;
}

function sharedAccountId() {
  const id = state.settings.shared_account_id;
  return typeof id === 'string' && find('accounts', id) ? id : null;
}

// ---- contracts paid from a personal account (共通の費用) -> recurring rules kept by the app

function deductionContext() {
  return { accounts: state.data.accounts, cards: state.data.cards, sharedAccountId: sharedAccountId() };
}

function deductionText(contract) {
  const { target, reason } = contractDeduction(contract, deductionContext());
  if (!target) return reason;
  return `→ ${memberNick(target.member_id)}の定例の立替として、${target.month_of_year ? `毎年${target.month_of_year}月に` : '毎月'} ${yen(-target.amount)}を家計費の支払済に入れます。`;
}

async function applyRulePlan(plan) {
  for (const e of plan.end) await db.updateRow('shared_rules', e.id, { end_ym: e.end_ym });
  for (const u of plan.update) await db.updateRow('shared_rules', u.id, { label: u.label });
  for (const id of plan.remove) await db.deleteWhere('shared_rules', 'id', id);
  if (plan.create.length) await db.insertRows('shared_rules', plan.create);
  return plan.end.length + plan.update.length + plan.remove.length + plan.create.length;
}

// Keep the rule of one contract in line with it from this month on (adoptRuleId: an existing
// manual rule that becomes this contract's rule, so that its history is kept).
async function syncContractRules(contract, adoptRuleId = null, fromYm = thisYM()) {
  if (adoptRuleId) {
    await db.updateRow('shared_rules', adoptRuleId, { contract_id: contract.id });
    await reloadShared();
  }
  const { target } = contract.deleted ? { target: null } : contractDeduction(contract, deductionContext());
  const changed = await applyRulePlan(planRuleSync(contract.id, target, state.sharedRules, fromYm));
  if (changed) await reloadShared();
}

// After accounts, cards or the shared account change, every contract may deduct differently.
async function syncAllContractRules() {
  const linked = new Set(state.sharedRules.filter((r) => r.contract_id).map((r) => r.contract_id));
  let changed = 0;
  for (const c of state.data.contracts) {
    if (!c.shared_cost && !linked.has(c.id)) continue;
    const { target } = contractDeduction(c, deductionContext());
    changed += await applyRulePlan(planRuleSync(c.id, target, state.sharedRules, thisYM()));
  }
  if (changed) await reloadShared();
}

// Manual rules that an existing contract can take over (offsets that are still running).
function adoptableRules() {
  const current = thisYM();
  return state.sharedRules.filter((r) => !r.contract_id && r.amount < 0 && (!r.end_ym || r.end_ym >= current));
}

// [(people ->) accounts -> cards -> contracts] for one month ('YYYY-MM') or one year ('YYYY').
// Month: the contract amount of that month (price history; yearly contracts / 12) and each member's
// 当月分. Year: the amounts paid in that year (monthly: each month, yearly: the payment month) and the
// sum of 当月分. Closed contracts are left out (the closing date is not kept).
function flowModel(period = thisYM()) {
  const isYear = period.length === 4;
  const months = isYear ? Array.from({ length: 12 }, (_, i) => `${period}-${String(i + 1).padStart(2, '0')}`) : [period];
  const amountOf = (c) => {
    if (c.status === 'closed') return 0;
    if (!isYear) {
      const v = Number(priceAt(c, period));
      return Number.isFinite(v) && v > 0 ? (c.cycle === 'yearly' ? v / 12 : v) : 0;
    }
    if (c.cycle === 'yearly' && !c.renewal_date) return Math.max(0, Number(priceAt(c, months[11])) || 0);
    return months.reduce((n, m) => n + plannedInMonth(c, m), 0);
  };
  const monthlyCost = amountOf; // the amount used throughout this model
  const ym = period;
  const contracts = state.data.contracts.filter((c) => amountOf(c) > 0);
  const cardOf = (id) => (id ? find('cards', id) : null);
  const source = (c) => {
    const card = cardOf(c.pay_card_id);
    if (card) return card.debit_account_id && find('accounts', card.debit_account_id) ? card.debit_account_id : 'none';
    return c.pay_account_id && find('accounts', c.pay_account_id) ? c.pay_account_id : 'none';
  };
  const sharedId = sharedAccountId();
  const inflows = sharedId
    ? sharedMembers().map((m) => ({
      m,
      value: isYear
        ? history(state.sharedRules, allEntries(), m.id, months[11]).filter((r) => r.ym.startsWith(`${period}-`)).reduce((n, r) => n + r.charges, 0)
        : statement(state.sharedRules, allEntries(), m.id, ym).charges,
    })).filter((x) => x.value > 0)
    : [];
  const totals = new Map();
  for (const c of contracts) totals.set(source(c), (totals.get(source(c)) || 0) + monthlyCost(c));
  const ranked = [...totals.entries()].filter(([k]) => k !== 'none' && k !== sharedId).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  if (sharedId && (inflows.length || totals.has(sharedId))) ranked.unshift(sharedId);
  const kept = new Set(ranked.slice(0, ranked.length > MAX_FLOW_ACCOUNTS ? MAX_FLOW_ACCOUNTS - 1 : MAX_FLOW_ACCOUNTS));
  const group = (acc) => (acc === 'none' ? 'none' : kept.has(acc) ? acc : 'other');
  const color = new Map([...kept].map((k, i) => [k, `var(--series-${i + 1})`]));
  color.set('other', 'var(--series-other)');
  color.set('none', 'var(--series-none)');

  const accNodes = new Map();
  const accNode = (g) => {
    if (!accNodes.has(g)) {
      accNodes.set(g, {
        id: `a:${g}`,
        label: g === 'none' ? '口座が未設定' : g === 'other' ? 'その他の口座' : find('accounts', g).name + (g === sharedId ? '（共用）' : ''),
        value: 0,
        out: 0,
        in: 0,
        color: color.get(g),
        href: g === 'none' || g === 'other' ? null : `#/view/accounts/${g}`,
      });
    }
    return accNodes.get(g);
  };
  const cardNodes = new Map();
  const leaves = [];
  const links = new Map();
  const addLink = (from, to, value, col) => {
    const key = `${from}>${to}`;
    const l = links.get(key) || { from, to, value: 0, color: col };
    l.value += value;
    links.set(key, l);
  };
  for (const c of contracts) {
    const g = group(source(c));
    const v = monthlyCost(c);
    const acc = accNode(g);
    acc.out += v;
    const card = cardOf(c.pay_card_id);
    leaves.push({ id: `k:${c.id}`, label: c.name, value: v, color: color.get(g), href: `#/view/contracts/${c.id}`, sub: c.cycle === 'yearly' && !isYear ? '※' : '', group: g, via: card ? card.id : '' });
    if (card) {
      const cn = cardNodes.get(card.id) || { id: `c:${card.id}`, label: card.name, value: 0, color: color.get(g), href: `#/view/cards/${card.id}`, group: g };
      cn.value += v;
      cardNodes.set(card.id, cn);
      addLink(acc.id, cn.id, v, color.get(g));
      addLink(cn.id, `k:${c.id}`, v, color.get(g));
    } else {
      addLink(acc.id, `k:${c.id}`, v, color.get(g));
    }
  }
  const people = inflows.map(({ m, value }) => {
    const acc = accNode(sharedId);
    acc.in += value;
    addLink(`p:${m.id}`, acc.id, value, color.get(sharedId));
    return { id: `p:${m.id}`, label: nick(m), value, color: color.get(sharedId), href: `#/flow/member/${period}` };
  });
  for (const n of accNodes.values()) {
    n.value = Math.max(n.in, n.out);
    if (n.in > 0) n.sub = `入 ${yen(n.in)} / 出 ${yen(n.out)}`;
    else n.sub = `${isYear ? '年' : '月'} ${yen(n.out)}`;
  }
  const order = ['none', 'other'];
  const groupRank = (g) => (order.includes(g) ? 100 + order.indexOf(g) : [...kept].indexOf(g));
  const left = [...accNodes.entries()].sort((a, b) => groupRank(a[0]) - groupRank(b[0])).map(([, n]) => n);
  const mid = [...cardNodes.values()].sort((a, b) => groupRank(a.group) - groupRank(b.group) || b.value - a.value);
  const right = leaves.sort((a, b) => groupRank(a.group) - groupRank(b.group) || (a.via ? 0 : 1) - (b.via ? 0 : 1)
    || a.via.localeCompare(b.via) || b.value - a.value);
  const columns = people.length ? [people, left, mid, right] : [left, mid, right];
  const sharedIn = people.reduce((n, p) => n + p.value, 0);
  const sharedOut = sharedId ? contracts.filter((c) => source(c) === sharedId).reduce((n, c) => n + monthlyCost(c), 0) : 0;
  return { columns, links: [...links.values()], accounts: left, sharedId, sharedIn, sharedOut };
}

// The flow as one box per account / card and one box for everything outside, joined by arrows of the
// same width that say what the money is for and how much (charts.js flowGraph).
const FLOW_ITEMS_SHOW = 3;

function flowGraphModel(flow) {
  const nodes = new Map(flow.columns.flat().map((n) => [n.id, n]));
  const kind = (id) => id.slice(0, 1); // p person, a account, c card, k contract
  const sharedNodeId = flow.sharedId ? `a:${flow.sharedId}` : null;
  // a person is drawn as their own account (one box), or as themselves when they have none
  const personAccount = (memberId) => state.data.accounts.find((a) => a.holder_id === memberId && a.id !== flow.sharedId && a.status !== 'closed');
  const boxIdOf = (id) => {
    if (kind(id) === 'k') return 'x:outside';
    if (kind(id) === 'p') {
      const acc = personAccount(id.slice(2));
      return acc ? `a:${acc.id}` : id;
    }
    return id;
  };
  const out = new Map();
  const addBox = (id, base) => {
    if (out.has(id)) return;
    const k = kind(id);
    if (id === 'x:outside') {
      out.set(id, { id, label: '外部（支払先）', tier: 3, kind: 'outside', icon: icon('out'), href: '#/list/contracts' });
      return;
    }
    if (k === 'a') {
      const accId = id.slice(2);
      const acc = find('accounts', accId);
      const owner = acc && acc.holder_id ? state.members.find((m) => m.id === acc.holder_id) : null;
      const isShared = id === sharedNodeId;
      const name = !acc ? (base ? base.label : id)
        : isShared ? `${acc.name}（共用）`
          : owner && !acc.name.includes(nick(owner)) ? `${acc.name}（${nick(owner)}）` : acc.name;
      const color = !isShared && owner ? personColor(owner.id) : null;
      out.set(id, { id, label: name, tier: isShared ? 1 : 0, kind: isShared ? 'shared' : 'account', icon: icon('bank'), href: acc ? `#/view/accounts/${accId}` : null, color: color || (base ? base.color : null) });
      return;
    }
    if (k === 'c') {
      out.set(id, { id, label: base.label, tier: 2, kind: 'card', icon: icon('card'), href: base.href, color: base.color });
      return;
    }
    out.set(id, { id, label: base.label, tier: 0, kind: 'person', icon: icon('user'), href: base.href, color: personColor(id.slice(2)) || base.color });
  };
  // arrows: one per pair of boxes, listing what goes through it
  const arrows = new Map();
  for (const l of flow.links) {
    const from = boxIdOf(l.from);
    const to = boxIdOf(l.to);
    addBox(from, nodes.get(l.from));
    addBox(to, nodes.get(l.to));
    const key = `${from}>${to}`;
    if (!arrows.has(key)) arrows.set(key, { from, to, items: [] });
    const target = nodes.get(l.to);
    const what = kind(l.from) === 'p' ? '当月分' : kind(l.to) === 'c' ? 'カードの引き落とし' : target ? target.label : '支払い';
    arrows.get(key).items.push({ what, value: l.value });
  }
  const edges = [...arrows.values()].map((a) => {
    const items = a.items.sort((x, y) => y.value - x.value);
    const shown = items.length > FLOW_ITEMS_SHOW + 1 ? items.slice(0, FLOW_ITEMS_SHOW) : items;
    const rest = items.slice(shown.length);
    const lines = shown.map((i) => `${i.what} ${yen(Math.round(i.value))}`);
    if (rest.length) lines.push(`ほか${rest.length}件 ${yen(Math.round(rest.reduce((n, i) => n + i.value, 0)))}`);
    return { from: a.from, to: a.to, lines };
  });
  // the signed-in person's account first
  const mine = me();
  const ownerOf = (n) => (kind(n.id) === 'p' ? n.id.slice(2) : kind(n.id) === 'a' ? (find('accounts', n.id.slice(2)) || {}).holder_id : null);
  const ordered = [...out.values()].sort((a, b) => (mine ? (ownerOf(b) === mine.id) - (ownerOf(a) === mine.id) : 0));
  return { nodes: ordered, edges };
}

function flowTree(flow, { unit = '月額' } = {}) {
  return flowGraph(flowGraphModel(flow), { ariaLabel: `お金の流れ（${unit}）` });
}

function flowLegend(flow) {
  return h('div', { class: 'legend' }, flow.accounts.map((n) => {
    const sw = h('span', { class: 'swatch' });
    sw.style.background = n.color;
    return h('span', {}, sw, n.label);
  }));
}

// ---------------------------------------------------------------- shared account statement (MoneyForward ME)

// The account a contract is paid from (card -> its debit account). null if not set.
function contractSourceAccountId(c) {
  const card = c.pay_card_id ? find('cards', c.pay_card_id) : null;
  const id = card ? card.debit_account_id : c.pay_account_id;
  return id && find('accounts', id) ? id : null;
}

function txMonthRange(ym) {
  return `date=gte.${ym}-01&date=lt.${ymAdd(ym, 1)}-01`;
}

// Statement lines of one month, loaded on demand (cached until something is imported or changed).
function monthTransactions(ym) {
  if (state.tx.has(ym)) return state.tx.get(ym);
  state.tx.set(ym, null);
  db.selectWhere('transactions', `${txMonthRange(ym)}&order=date.desc`)
    .then((rows) => {
      state.tx.set(ym, rows);
      const { page } = route();
      if (page === 'flow' || page === 'shared' || page === 'report') render();
    })
    .catch((e) => {
      state.tx.delete(ym);
      handleError(e);
    });
  return null;
}

async function fetchAllPaged(table, query) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await db.selectWhere(table, `${query}&limit=1000&offset=${offset}`);
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

// The same box is reused while the page redraws (e.g. when the month's lines arrive), so a file being
// read and its preview are not lost.
function mfImportBox() {
  if (state.mfBox) return state.mfBox;
  const status = h('div', { class: 'import-status', role: 'status' });
  const input = h('input', { type: 'file', accept: '.csv,text/csv', 'aria-label': 'マネーフォワードの CSV ファイル' });
  input.addEventListener('change', () => busy(input, async () => {
    status.replaceChildren();
    const file = input.files[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      status.replaceChildren(h('p', { class: 'error' }, 'ファイルが大きすぎます（5MBまで）。期間を分けて書き出してください。'));
      return;
    }
    const { items, errors } = parseMfRows(parseCSV(decodeCSVBytes(new Uint8Array(await file.arrayBuffer()))));
    if (errors.length) {
      status.replaceChildren(h('p', { class: 'error' }, 'エラーがあるため取り込みませんでした。'),
        h('ul', { class: 'error small' }, errors.slice(0, 10).map((m) => h('li', {}, m))));
      return;
    }
    const sharedId = sharedAccountId();
    if (!sharedId) {
      status.replaceChildren(h('p', { class: 'error' }, '先に共用口座を設定してください（このページの「共用口座の収支」または設定画面）。'));
      return;
    }
    const { inScope, skipped, manual, unknown } = classifyMf(items, { accounts: state.data.accounts, cards: state.data.cards, sharedAccountId: sharedId });
    const hint = [
      manual ? h('p', { class: 'meta' }, `手入力の記録 ${manual}件は対象外`) : null,
      unknown.length
        ? h('p', { class: 'meta' }, `対象外の金融機関: ${unknown.join('、')}`, helpButton('対象外の金融機関', '共用口座や、共用口座から引き落とされるカードなら、口座・カードの台帳で「マネーフォワードでの名前」にこの名前を入れてください。'))
        : null,
    ].filter(Boolean);
    if (inScope.length === 0) {
      status.replaceChildren(h('p', { class: 'error' }, '共用口座の明細が見つかりませんでした。'), ...hint);
      return;
    }
    const dates = inScope.map((t) => t.date).sort();
    const existing = await fetchAllPaged('transactions', `date=gte.${dates[0]}&date=lte.${dates[dates.length - 1]}&select=mf_id,contract_id,deposit_entry_id,deposit_ignored`);
    const known = new Map(existing.map((t) => [t.mf_id, t.contract_id]));
    const prior = new Map(existing.map((t) => [t.mf_id, t]));
    const contracts = state.data.contracts;
    const rows = inScope.map((t) => ({ ...t, contract_id: known.has(t.mf_id) ? known.get(t.mf_id) : matchContract(t.description, contracts) }));
    const added = rows.filter((t) => !known.has(t.mf_id)).length;
    const linked = rows.filter((t) => !known.has(t.mf_id) && t.contract_id).length;
    // deposits by members (振込名義), recorded in the shared account ledger after saving
    const deposits = depositCandidates(rows.map((t) => ({ ...t, ...(prior.has(t.mf_id) ? { deposit_entry_id: prior.get(t.mf_id).deposit_entry_id, deposit_ignored: prior.get(t.mf_id).deposit_ignored } : {}) })), state.members);
    const countText = (list) => [...new Set(list.map((d) => d.member_id))].map((id) => `${memberNick(id)} ${list.filter((d) => d.member_id === id).length}件`).join('・');
    const ins = deposits.filter((d) => d.tx.amount > 0);
    const outs = deposits.filter((d) => d.tx.amount < 0);
    const depositText = [
      ins.length ? `入金として記録: ${ins.length}件（${countText(ins)}）` : null,
      outs.length ? `共用口座からの受け取りとして記録: ${outs.length}件（${countText(outs)}）` : null,
    ].filter(Boolean).join('　') || null;
    const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
      const saved = [];
      for (let i = 0; i < rows.length; i += 500) saved.push(...await db.upsertRows('transactions', rows.slice(i, i + 500), 'mf_id'));
      state.newestTxAt = new Date().toISOString();
      await saveImportTime('mf_imported_at');
      const recorded = await recordDeposits(depositCandidates(saved, state.members));
      clearTxCache();
      await loadAdjustments();
      toast(`取り込みました（追加 ${added}件、更新 ${rows.length - added}件${recorded ? `、個人との入出金の記録 ${recorded}件` : ''}）。`);
      input.value = '';
      state.mfBox = null;
      render();
    }) }, '取り込む');
    status.replaceChildren(...[
      h('p', {}, `${dates[0]}〜${dates[dates.length - 1]}：追加 ${added}件（うち契約に自動でひも付け ${linked}件）、更新 ${rows.length - added}件、対象外 ${skipped + manual}件`),
      depositText ? h('p', {}, depositText) : null,
      ...hint,
      h('div', { class: 'actions' }, save)].filter(Boolean));
  }));
  state.mfBox = h('div', { class: 'mf-import' },
    h('div', { class: 'button-row' }, h('label', { class: 'button' }, 'マネーフォワードの CSV を選ぶ', input),
      helpButton('マネーフォワードの取り込み',
        'マネーフォワード ME の入出金（家計簿データ）の CSV を選びます。共用口座と、共用口座から引き落とされるカードの明細だけを保存します。同じ期間を取り込み直しても重複しません。',
        `${ymLabel(DEPOSIT_AUTO_FROM)}以降の明細から、ユーザーの「振込名義」で個人との入出金を見分けて記録します（入金 → その人の入金、個人への出金 → その人の「共用口座からの受け取り」）。依頼人名の部分は見ません。`,
        '手入力の立替の記録（保有金融機関が「なし」）は取り込みません。')),
    status);
  return state.mfBox;
}

function txRow(t) {
  return h('a', { class: 'list-item', href: `#/tx/${t.id}` },
    h('div', { class: 'list-body' },
      h('div', { class: 'list-title' }, t.description || '（内容なし）',
        t.personal_member_id ? h('span', { class: 'tag tag-personal' }, `${memberNick(t.personal_member_id)}の負担${t.settled_entry_id ? '・精算済み' : ''}`) : null,
        t.needs_review ? h('span', { class: 'tag tag-review' }, '確認中') : null,
        t.deposit_entry_id ? h('span', { class: 'tag tag-deposit' }, t.amount < 0 ? '受け取りとして記録済み' : '入金として記録済み') : null),
      h('div', { class: 'muted small' }, [t.date.slice(5).replace('-', '/'), t.institution, t.category && `${t.category}${t.subcategory ? `・${t.subcategory}` : ''}`].filter(Boolean).join('　'))),
    h('span', { class: 'num' }, signedYen(t.amount)),
    icon('chevron', 'ic ic-sm list-chevron'));
}

// Plan (contracts) vs actual (imported statement) for the shared account in one month.
// ---- balances of the shared account (bank statement CSV) and alerts

function sharedBalances() {
  const id = sharedAccountId();
  return id ? state.balances.filter((b) => b.account_id === id) : [];
}

function lowBalanceThreshold() {
  const v = Number(state.settings.low_balance_threshold);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_LOW_BALANCE;
}

// Alerts for the top of ホーム / お金: imports not done this month (for the person who imports and
// administrators). A low balance is in お知らせ.
function alertCards() {
  const out = [];
  const mine = me();
  const remindTo = state.settings.import_reminder_member;
  if (sharedAccountId() && (isAdmin() || (mine && mine.id === remindTo))) {
    const shared = sharedAccountId();
    const newestBalance = state.balances.filter((b) => b.account_id === shared).map((b) => b.created_at).sort().pop() || null;
    const missing = missingImports(todayJST(), lastImports(state.settings, { mf: state.newestTxAt, bank: newestBalance }));
    if (missing.length) {
      out.push(alertCard(importAlert(missing, todayJST()), 'alert-card', h('a', { class: 'button small', href: `#/flow/ext/${thisYM()}` }, '取り込む')));
    }
  }
  // a low balance is an お知らせ from the app (made when the bank statement is imported)
  return out;
}

// Same wording as the push notification: fixed title, details in the body.
function alertCard({ title, body }, cls, action) {
  return h('section', { class: `card notice ${cls}` },
    h('div', { class: 'alert-text' },
      h('p', { class: 'with-icon alert-title' }, icon('alert'), title),
      h('p', { class: 'alert-body' }, body)),
    action || null);
}

function bankImportBox() {
  const status = h('div', { class: 'import-status', role: 'status' });
  const input = h('input', { type: 'file', accept: '.csv,text/csv', 'aria-label': '銀行の取引明細の CSV ファイル' });
  input.addEventListener('change', () => busy(input, async () => {
    status.replaceChildren();
    const file = input.files[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      status.replaceChildren(h('p', { class: 'error' }, 'ファイルが大きすぎます（5MBまで）。'));
      return;
    }
    const { balances, errors } = parseBankRows(parseCSV(decodeCSVBytes(new Uint8Array(await file.arrayBuffer()))));
    if (errors.length || balances.length === 0) {
      status.replaceChildren(h('p', { class: 'error' }, errors.length ? '読めない行があるため取り込みませんでした。' : '残高の行がありません。'),
        h('ul', { class: 'error small' }, errors.slice(0, 10).map((m) => h('li', {}, m))));
      return;
    }
    const accountId = sharedAccountId();
    const last = balances[balances.length - 1];
    const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
      for (let i = 0; i < balances.length; i += 500) {
        await db.upsertRows('account_balances', balances.slice(i, i + 500).map((b) => ({ account_id: accountId, date: b.date, balance: b.balance })), 'account_id,date');
      }
      await saveImportTime('bank_imported_at');
      state.balances = await db.selectAll('account_balances', 'date.asc');
      await recordLowBalance();
      toast(`残高を取り込みました（${balances.length}日分）。`);
      input.value = '';
      render();
    }) }, '取り込む');
    status.replaceChildren(h('p', {}, `${dateText(balances[0].date)}〜${dateText(last.date)}：${balances.length}日分の残高（最新 ${yen(last.balance)}）`),
      h('div', { class: 'actions' }, save));
  }));
  return h('div', { class: 'mf-import bank-import' },
    h('div', { class: 'button-row' }, h('label', { class: 'button' }, '銀行の取引明細 CSV を選ぶ', input),
      helpButton('銀行の残高の取り込み', '楽天銀行の取引明細の CSV（取引日・入出金・取引後残高・入出金内容）を選びます。', '日ごとの残高だけを保存します（明細はマネーフォワードのものを使うので二重になりません）。同じ期間を取り込み直しても重複しません。')),
    status);
}

// A low balance after an import becomes an お知らせ for everyone at once (the same key as the
// notification job uses, so there is one per balance date). Devices get it at each person's hour.
async function recordLowBalance() {
  const last = latestBalance(sharedBalances());
  if (!last || last.balance >= lowBalanceThreshold()) return;
  const text = lowBalanceAlert(last, lowBalanceThreshold(), todayJST());
  await db.insertIgnore('notices', [{ kind: 'system', key: `lowbal:${last.date}`, to_members: [], title: text.title, body: text.body, url: '#/flow/ext', delivered_at: new Date().toISOString() }], 'key');
  await reloadNotices();
}

// Balance of the shared account (as of the last imported day) and its month-end history.
function balanceCard(ym) {
  if (!sharedAccountId()) return null;
  const list = sharedBalances();
  const asOf = list.filter((b) => b.date.slice(0, 7) <= ym);
  const last = latestBalance(asOf);
  const ends = monthEndBalances(list).filter((m) => m.ym <= (ym > thisYM() ? ym : thisYM()));
  const low = last && last.balance < lowBalanceThreshold();
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('bank'), '残高', helpButton('残高', '銀行の取引明細 CSV から取り込んだ、その日の終わりの残高です。', `残高が ${yen(lowBalanceThreshold())} を下回ると、全員に通知します（基準は設定 → その他で変えられます）。`)),
    last
      ? h('div', { class: 'kpis kpis-2' },
        kpi(`${dateText(last.date)}時点`, yen(last.balance).replace('円', ''), '円', low ? 'kpi-alert' : 'kpi-main'),
        kpi('基準（これを下回ると通知）', yen(lowBalanceThreshold()).replace('円', ''), '円'))
      : h('p', { class: 'muted' }, 'まだ残高を取り込んでいません。'),
    ends.length >= 2 ? lineChart([{ label: '残高', color: 'var(--accent)', points: ends.map((m) => ({ x: m.ym, y: m.balance })) }], '共用口座の月末残高の推移') : null,
    isAdmin() ? bankImportBox() : null);
}

// 入金・出金の内訳 (people in their colors)
function flowBreakdown(f) {
  const people = (map, label) => [...map].filter(([, v]) => v > 0).sort((a, b) => meFirst({ id: a[0] }, { id: b[0] }))
    .map(([id, v]) => h('tr', {}, h('td', { class: 'indent' }, id ? personChip(id) : '（名義不明）', ` ${label}`), h('td', { class: 'num' }, yen(v))));
  const row = (label, v) => (v > 0 ? h('tr', {}, h('td', { class: 'indent' }, label), h('td', { class: 'num' }, yen(v))) : null);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table flow-breakdown' },
    h('tbody', {},
      h('tr', { class: 'group' }, h('th', {}, '入金'), h('th', { class: 'num' }, yen(f.inTotal))),
      people(f.inMember, 'から'),
      row('その他', f.inOther),
      h('tr', { class: 'group' }, h('th', {}, '出金'), h('th', { class: 'num' }, yen(f.outTotal))),
      row('固定費', f.outContract),
      row('変動費', f.outUnlinked),
      people(f.outMember, 'へ'),
      people(f.outPersonal, '負担（精算待ち・済み）'))));
}

function actualCard(ym) {
  const sharedId = sharedAccountId();
  const head = h('h2', { class: 'with-icon' }, icon('database'), `共用口座の明細（実績）`, helpButton('共用口座の入出金',
    '共用口座から見た実際の入出金です。はる・しんの口座との入出金や、○○負担の明細も入金・出金に含めます。',
    '振替（カードの引き落としなど二重になるもの）と「対象外」にした明細は数えません。'));
  if (!sharedId) return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, '共用口座を設定すると、マネーフォワードの明細を取り込めます。'));
  const txs = monthTransactions(ym);
  if (txs === null) return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, '読み込み中…'), mfImportBox());
  const sum = summarizeMonth(txs, state.members);
  const flows = accountFlows(sum, state.members);
  const planned = state.data.contracts.filter((c) => contractSourceAccountId(c) === sharedId && plannedInMonth(c, ym) > 0);
  const ids = new Set([...planned.map((c) => c.id), ...sum.byContract.keys()]);
  const rows = [...ids].map((id) => find('contracts', id)).filter(Boolean)
    .map((c) => ({ c, plan: plannedInMonth(c, ym), actual: sum.byContract.get(c.id) || 0 }))
    .sort((a, b) => b.plan - a.plan || b.actual - a.actual);
  const planTotal = planned.reduce((n, c) => n + plannedInMonth(c, ym), 0);
  const state1 = (r) => (r.actual === 0 ? (txs.length ? '未確認' : '—') : r.plan === 0 ? '予定外' : r.actual === r.plan ? '一致' : `差 ${signedYen(r.actual - r.plan)}`);
  return h('section', { class: 'card' }, head,
    txs.length === 0 ? h('p', { class: 'muted' }, 'この月の明細はまだ取り込まれていません。') : [
      h('div', { class: 'kpis kpis-3' },
        kpi('入金', yen(flows.inTotal).replace('円', ''), '円'),
        kpi('出金', yen(flows.outTotal).replace('円', ''), '円'),
        kpi('固定費（予定）', yen(planTotal).replace('円', ''), '円')),
      flowBreakdown(flows),
      rows.length ? [h('h3', {}, '固定費の予定と実績'),
        h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, '契約'), h('th', { class: 'num' }, '予定'), h('th', { class: 'num' }, '実績'), h('th', {}, '状態'))),
          h('tbody', {}, rows.map((r) => h('tr', {},
            h('td', {}, h('a', { href: `#/view/contracts/${r.c.id}` }, r.c.name)),
            h('td', { class: 'num' }, r.plan ? yen(r.plan) : '—'),
            h('td', { class: 'num' }, r.actual ? yen(r.actual) : '—'),
            h('td', { class: r.actual === 0 && r.plan > 0 ? 'warn-text' : '' }, state1(r)))))))] : null,
      sum.byCategory.size ? [h('h3', {}, '変動費（大項目別）'), barChart([...sum.byCategory.entries()], '変動費の大項目別の金額')] : null,
      sum.unlinked.length ? [h('h3', { class: 'with-icon' }, `変動費の明細（${sum.unlinked.length}件）`, helpButton('固定費と変動費', '契約にひも付いた明細が固定費、ひも付いていない明細が変動費です。', '固定費なのに変動費に入っている明細は、開いて契約にひも付けると、次から自動で照合します。')),
        h('div', { class: 'list' }, sum.unlinked.map(txRow))] : null,
      txs.filter((t) => t.contract_id && t.counted && !t.transfer).length ? h('details', {}, h('summary', {}, '固定費の明細'),
        h('div', { class: 'list' }, txs.filter((t) => t.contract_id && t.counted && !t.transfer).map(txRow))) : null,
      sum.memberFlows.length ? [h('h3', {}, `個人との入出金（${sum.memberFlows.length}件）`), h('div', { class: 'list' }, sum.memberFlows.map(txRow))] : null,
      sum.personal.length ? [h('h3', {}, `個人負担（${sum.personal.length}件）`), h('div', { class: 'list' }, sum.personal.map(txRow))] : null,
      sum.excluded.length ? h('details', {}, h('summary', {}, `振替・対象外（${sum.excluded.length}件。数えないもの）`),
        h('div', { class: 'list' }, sum.excluded.map(txRow))) : null,
    ],
    mfImportBox());
}

// Record deposits found in the statement and link each line to its record (no double records).
async function recordDeposits(candidates) {
  for (const c of candidates) {
    const [entry] = await db.insertRows('shared_entries', [depositEntryFor(c)]);
    await db.updateRow('transactions', c.tx.id, { deposit_entry_id: entry.id });
  }
  if (candidates.length) await reloadShared();
  return candidates.length;
}

function personalLines() {
  if (state.personal) return state.personal;
  if (state.personal === undefined) return null; // loading
  state.personal = undefined;
  Promise.all([
    fetchAllPaged('transactions', 'personal_member_id=not.is.null&settled_entry_id=is.null&order=date.asc'),
    fetchAllPaged('transactions', 'needs_review=eq.true&order=date.asc'),
  ]).then(([pending, review]) => {
    state.personal = { pending, review };
    const { page } = route();
    if (page === 'flow' || page === 'shared' || page === 'report') render();
  }).catch((e) => {
    state.personal = null;
    handleError(e);
  });
  return null;
}

// Settle one person's lines: one 臨時の費目 (plus = they put that much more into the shared account).
async function settlePersonal(memberId, lines) {
  const total = personalTotal(lines);
  if (total <= 0) {
    toast('精算する金額がありません。', 'error');
    return;
  }
  const label = `個人負担の精算（${lines.length}件）`;
  if (!window.confirm(`${memberNick(memberId)}の個人負担 ${lines.length}件・${yen(total)}を、${ymLabel(thisYM())}の臨時の費目として追加します。よろしいですか？`)) return;
  const [entry] = await db.insertRows('shared_entries', [{ member_id: memberId, ym: thisYM(), kind: 'charge', label, amount: total, memo: settlementMemo(lines) }]);
  for (const t of lines) await db.updateRow('transactions', t.id, { settled_entry_id: entry.id });
  await reloadShared();
  clearTxCache();
  state.personal = null;
  toast(`${label}を追加しました。`);
  render();
}

// 「負担」 of a statement line: 共通 / 確認中 / ○○負担 / 対象外. The same explanations are shown as
// tooltips on the buttons and in the ? window.
const BURDEN_HELP = {
  common: '家の支出として数えます。',
  review: '誰の負担かまだ決まっていない明細です。決まるまでは家の支出として数えます。',
  person: '共用口座で払ったが、本当はその人の個人の支出だったもの。家の支出から外れ、「精算する」でその人が共用口座へ戻します。',
  exclude: 'この明細自体をなかったことにします。家の支出にも、誰の負担にも入れません（例: 二重に取り込まれた明細、すぐ返金されたもの）。',
};
const BURDEN_HELP_LINES = [`共通: ${BURDEN_HELP.common}`, `確認中: ${BURDEN_HELP.review}`, `○○負担: ${BURDEN_HELP.person}`, `対象外（数えない）: ${BURDEN_HELP.exclude}`];

function burdenOf(t) {
  if (!t.counted && !t.transfer) return 'exclude';
  return t.personal_member_id || (t.needs_review ? 'review' : '');
}

function burdenValues(choice) {
  if (choice === 'exclude') return { counted: false, needs_review: false, personal_member_id: null };
  return { counted: true, needs_review: choice === 'review', personal_member_id: choice && choice !== 'review' ? choice : null };
}

// people who can carry a cost: the shared account's members (signed-in person first)
function burdenMembers(extraId) {
  const ids = new Set(sharedMembers().map((m) => m.id));
  return state.members.filter((m) => (m.active && ids.has(m.id)) || m.id === extraId).sort(meFirst);
}

async function setBurden(t, choice) {
  await db.updateRow('transactions', t.id, burdenValues(choice));
  state.personal = null;
  clearTxCache();
  render();
}

function personalCard() {
  if (!sharedAccountId()) return null;
  const data = personalLines();
  const head = h('h2', { class: 'with-icon' }, icon('user'), '誰の負担かの確認と精算', helpButton('誰の負担かの確認と精算',
    ...BURDEN_HELP_LINES,
    '「精算する」を押すと、その人の精算待ちの合計を今月の当月分に加えます（その人が共用口座へ追加で入れる額）。その記録を削除すると精算待ちに戻ります。'));
  if (!data) return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, '読み込み中…'));
  if (data.pending.length === 0 && data.review.length === 0) {
    return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, '確認中・精算待ちの明細はありません。'));
  }
  const byMember = new Map();
  for (const t of data.pending) {
    if (!byMember.has(t.personal_member_id)) byMember.set(t.personal_member_id, []);
    byMember.get(t.personal_member_id).push(t);
  }
  const choices = (t) => h('div', { class: 'burden-choices', role: 'group', 'aria-label': '誰の負担か' },
    h('button', { type: 'button', class: 'small', title: BURDEN_HELP.common, onclick: (ev) => busy(ev.currentTarget, () => setBurden(t, '')) }, '共通'),
    burdenMembers().map((m) => h('button', { type: 'button', class: `small person-btn ${personClass(m.id)}`, title: `${nick(m)}負担: ${BURDEN_HELP.person}`,
      onclick: (ev) => busy(ev.currentTarget, () => setBurden(t, m.id)) }, `${nick(m)}負担`)),
    h('button', { type: 'button', class: 'small', title: BURDEN_HELP.exclude, onclick: (ev) => busy(ev.currentTarget, () => setBurden(t, 'exclude')) }, '対象外（数えない）'));
  return h('section', { class: 'card' }, head,
    data.review.length ? [h('h3', {}, `確認中（${data.review.length}件）`),
      h('div', { class: 'list' }, data.review.map((t) => h('div', { class: 'review-item' }, txRow(t), choices(t))))] : null,
    [...byMember].map(([memberId, lines]) => h('div', { class: `personal-group ${personClass(memberId)}` },
      h('div', { class: 'title-row' },
        h('h3', {}, personChip(memberId), ` 精算待ち ${lines.length}件・${yen(personalTotal(lines))}`),
        isAdmin() || (me() && me().id === memberId)
          ? h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, () => settlePersonal(memberId, lines)) }, '精算する')
          : null),
      h('div', { class: 'list' }, lines.map(txRow)))));
}

async function relinkUnlinked() {
  const rows = await fetchAllPaged('transactions', 'contract_id=is.null&select=id,description&order=date.asc');
  let n = 0;
  for (const t of rows) {
    const id = matchContract(t.description, state.data.contracts);
    if (id) {
      await db.updateRow('transactions', t.id, { contract_id: id });
      n += 1;
    }
  }
  clearTxCache();
  return n;
}

function renderTx(id) {
  const back = (title) => pageHead({ title, icon: 'flow', back: { href: '#/flow/ext', text: 'お金へ' } });
  setView('明細', back('明細'), h('p', { class: 'muted' }, '読み込み中…'));
  db.selectWhere('transactions', `id=eq.${encodeURIComponent(id)}`).then((rows) => {
    const t = rows[0];
    if (!t) {
      setView('見つかりません', back('明細'), h('p', {}, 'この明細は見つかりませんでした。'));
      return;
    }
    const contracts = [...state.data.contracts].sort(byName);
    const select = h('select', { id: 'f-contract' }, h('option', { value: '' }, '（ひも付けない）'),
      contracts.map((c) => h('option', { value: c.id, selected: c.id === t.contract_id }, c.name + (c.status === 'closed' ? '（解約済み）' : ''))));
    const remember = h('input', { type: 'checkbox', id: 'f-remember', checked: !t.contract_id });
    const keyword = h('input', { type: 'text', id: 'f-keyword', maxlength: 50, value: t.description.replace(/[\s　]+/g, ' ').trim().slice(0, 20), placeholder: '例: 中部電力（毎回変わる部分は消す）' });
    const burdenNow = burdenOf(t);
    const burden = h('select', { id: 'f-burden', disabled: Boolean(t.settled_entry_id) || t.transfer },
      h('option', { value: '', selected: burdenNow === '' }, '共通'),
      h('option', { value: 'review', selected: burdenNow === 'review' }, '確認中'),
      burdenMembers(t.personal_member_id).map((m) => h('option', { value: m.id, selected: burdenNow === m.id }, `${nick(m)}負担`)),
      h('option', { value: 'exclude', selected: burdenNow === 'exclude' }, '対象外（数えない）'));
    const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
      const contractId = select.value || null;
      const chosen = t.settled_entry_id || t.transfer ? {} : burdenValues(burden.value);
      await db.updateRow('transactions', t.id, { contract_id: contractId, ...chosen });
      state.personal = null;
      let relinked = 0;
      if (contractId && remember.checked && isAdmin()) { // the keyword is kept in the contract (administrators)
        const word = keyword.value.trim();
        if (normalizeText(word).length < 2) {
          toast('キーワードは2文字以上にしてください。', 'error');
          return;
        }
        const c = find('contracts', contractId);
        const list = String(c.match_keywords || '').split(/[,、，\n]+/).map((k) => k.trim()).filter(Boolean);
        if (!list.some((k) => normalizeText(k) === normalizeText(word))) {
          const joined = [...list, word].join('、');
          if (joined.length > 500) {
            toast('キーワードが多すぎます。契約の画面で整理してください。', 'error');
            return;
          }
          await db.updateRow('contracts', c.id, { match_keywords: joined });
          await reloadLedger('contracts');
        }
        relinked = await relinkUnlinked();
      }
      clearTxCache();
      toast(relinked ? `保存しました（ほかに ${relinked}件をひも付けました）。` : '保存しました。');
      location.hash = `#/flow/ext/${t.date.slice(0, 7)}`;
    }) }, '保存');
    setView('明細', back(t.description || '明細'),
      h('section', { class: 'card' },
        h('dl', { class: 'shared-figures' },
          h('dt', {}, '日付'), h('dd', {}, t.date),
          h('dt', {}, '金額'), h('dd', { class: 'num' }, signedYen(t.amount)),
          h('dt', {}, '金融機関'), h('dd', {}, t.institution || ''),
          h('dt', {}, '分類'), h('dd', {}, [t.category, t.subcategory].filter(Boolean).join('・')),
          t.memo ? [h('dt', {}, 'メモ'), h('dd', {}, t.memo)] : null),
        t.transfer ? h('p', {}, h('span', { class: 'tag' }, '振替'), helpButton('振替', 'マネーフォワードで「振替」の明細です（カードの引き落としなど）。二重に数えないよう集計に含めません。')) : null),
      h('section', { class: 'card form' },
        h('div', { class: 'field' }, h('label', { for: 'f-contract' }, '契約にひも付ける'), select),
        isAdmin() ? [h('div', { class: 'field checkbox' }, remember, h('label', { for: 'f-remember' }, 'キーワードとして覚え、ほかの明細も照合する')),
          h('div', { class: 'field' }, h('label', { for: 'f-keyword' }, 'キーワード（明細の内容に含まれる語）'), keyword)] : null,
        h('div', { class: 'field' }, h('div', { class: 'label-row' }, h('label', { for: 'f-burden' }, '負担'), helpButton('負担',
          ...BURDEN_HELP_LINES,
          '精算済みの明細を変えるときは、精算の記録を先に削除してください。')), burden,
          t.settled_entry_id ? h('span', { class: 'tag' }, '精算済み') : null),
        h('div', { class: 'actions' }, h('a', { class: 'button', href: `#/flow/ext/${t.date.slice(0, 7)}` }, 'キャンセル'), save)));
  }).catch(handleError);
}

// ---------------------------------------------------------------- shared account (共用口座)

function thisYM() {
  return todayJST().slice(0, 7);
}

// Participants in a stable order: whoever was recorded first comes first (as in the former sheet).
function sharedMembers() {
  const ids = participantIds(state.sharedRules, state.sharedEntries);
  const first = (id) => [...state.sharedRules, ...state.sharedEntries].filter((r) => r.member_id === id)
    .map((r) => String(r.created_at || '')).sort()[0] || '';
  return ids.map((id) => memberById(id) || { id, name: '（削除済み）' })
    .sort((a, b) => meFirst(a, b) || first(a.id).localeCompare(first(b.id)) || byName(a, b));
}

// Lists of people put the signed-in person first.
function meFirst(a, b) {
  const mine = me();
  const id = mine ? mine.id : null;
  return (b.id === id) - (a.id === id);
}

function signedYen(n) {
  return n < 0 ? `−${yen(-n)}` : yen(n);
}

function sharedHomeCard() {
  const mine = me();
  if (!mine || !participantIds(state.sharedRules, state.sharedEntries).includes(mine.id)) return null;
  const st = statement(state.sharedRules, allEntries(), mine.id, thisYM());
  return h('section', { class: 'card' },
    sectionHead('bank', `家計費（${Number(thisYM().slice(5))}月）`, { href: `#/flow/member/${thisYM()}`, text: '詳しく' }),
    h('div', { class: 'kpis kpis-3' },
      kpi('今月分', yen(contribution(st).burden).replace('円', ''), '円'),
      kpi('支払済', yen(contribution(st).done).replace('円', ''), '円'),
      kpi('残り', signedYen(st.balance).replace('円', ''), '円', st.balance > 0 ? 'kpi-alert' : '')),
    advanceButton(mine.id, thisYM()));
}

function sharedAccountPicker() {
  if (!isAdmin()) return h('p', { class: 'muted' }, 'どの口座が共用口座かは、管理者が設定します。');
  const select = h('select', { 'aria-label': '共用口座にする口座' }, h('option', { value: '' }, '（選んでください）'),
    [...state.data.accounts].sort(byName).map((a) => h('option', { value: a.id, selected: a.id === sharedAccountId() }, accountLabel(a) + (a.status === 'closed' ? '（解約済み）' : ''))));
  const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    if (!select.value) {
      toast('口座を選んでください。', 'error');
      return;
    }
    await saveSetting('shared_account_id', select.value);
    await syncAllContractRules();
    toast('共用口座を設定しました。');
    render();
  }) }, '共用口座にする');
  return h('div', { class: 'inline-form' }, select, save);
}

// Money page: the overall diagram (people -> shared account -> cards -> payees, this month) and the
// balance of the shared account, then two tabs, each with its own month or year:
//   ext    共用口座の入出金      the shared account's money in and out (people's accounts included)
//   member 個人の入金・立替      what each member puts in (当月分, deposits, 立替, balance)
const MONEY_TABS = { member: '個人の入金・立替', ext: '共用口座の入出金', person: '個人間の支払い', budget: '予算と負担率', flow: '流れ図' }; // 予算と負担率 has sub tabs

// 'YYYY-MM' (a month) or 'YYYY' (a year); anything else -> null.
function moneyPeriod(v) {
  if (YM_RE.test(v || '')) return v;
  if (/^\d{4}$/.test(v || '') && Number(v) >= 2000 && Number(v) <= 2100) return v;
  return null;
}

// The 予算と負担率 tab has two sub tabs: 予算 (#/flow/budget/…) and 負担率 (#/flow/ratio/YYYY, by year only).
const BUDGET_SUBTABS = { budget: '予算', ratio: '負担率' };

function renderMoney(tabParam, periodParam) {
  const current = thisYM();
  const tab = MONEY_TABS[tabParam] || tabParam === 'ratio' ? tabParam : state.money.tab;
  state.money.tab = tab;
  if (tab === 'budget' || tab === 'ratio') state.money.budgetSub = tab;
  const hrefOf = (key) => `#/flow/${key}`;
  const mainTab = tab === 'ratio' ? 'budget' : tab;
  const tabs = Object.entries(MONEY_TABS).map(([key, label]) => ({ key, label, href: key === 'budget' ? hrefOf(state.money.budgetSub || 'budget') : hrefOf(key) }));
  const boxes = moneyBoxes(tab);
  // a period in the address (a link such as 「11月」 in a year table) sets every box of the tab once
  const given = moneyPeriod(periodParam);
  if (given && state.money.appliedHash !== location.hash) {
    for (const b of boxes) if (b.key) state.boxPeriods[`${tab}:${b.key}`] = coercePeriod(given, b.mode);
  }
  state.money.appliedHash = location.hash;
  const sub = mainTab === 'budget'
    ? segmented(Object.entries(BUDGET_SUBTABS).map(([key, label]) => ({ label, href: hrefOf(key), active: key === tab })), '予算・負担率')
    : null;
  const content = boxes.map((b) => (b.key ? periodBox(tab, b) : b.build(current)));
  setView('お金', pageHead({ title: 'お金', icon: 'flow', tabs, tab: mainTab, sub, action: h('a', { class: 'button small', href: `#/report/${ymAdd(current, -1)}` }, 'レポート') }), alertCards(), ...[content].flat(Infinity).filter(Boolean));
}

// A period that a box can show: mode 'both' (a month or a year), 'month' or 'year'.
function coercePeriod(period, mode) {
  const current = thisYM();
  if (mode === 'year') return period.slice(0, 4);
  if (mode === 'month' && period.length === 4) return period === current.slice(0, 4) ? current : `${period}-01`;
  return period;
}

// The boxes of each tab: { key, mode, build(period) -> nodes }; without key, a box that has no period.
// Each box keeps its own period (state.boxPeriods), so a box low on the page can change without the page
// moving (setView keeps the scroll position when the address stays the same).
function moneyBoxes(tab) {
  const pick = (nodes, i) => [nodes].flat()[i] || null;
  if (tab === 'ext') {
    return [
      { key: 'balance', mode: 'month', title: '残高', build: (p) => balanceCard(p) },
      { key: 'actual', mode: 'both', title: '入出金', build: (p) => (p.length === 4 ? extYearView(p) : actualCard(p)) },
    ];
  }
  if (tab === 'flow') {
    return [
      { key: 'flow', mode: 'both', title: '流れ図', build: (p) => pick(flowView(p), 0) },
      { key: 'balance', mode: 'both', title: '共用口座の残高', build: (p) => pick(flowView(p), 1) },
      { key: 'accounts', mode: 'both', title: '口座ごとの引き落とし', build: (p) => pick(flowView(p), 2) },
    ];
  }
  if (tab === 'budget') {
    return [
      { key: 'summary', mode: 'both', title: '予算と実績', build: (p) => pick(p.length === 4 ? budgetYearView(p) : budgetMonthView(p), 0) },
      { key: 'categories', mode: 'both', title: '費目ごと', build: (p) => (p.length === 4 ? pick(budgetYearView(p), 2) : pick(budgetMonthView(p), 1)) },
      { key: 'cumulative', mode: 'year', title: '支出の累計', build: (p) => pick(budgetYearView(p), 1) },
    ];
  }
  if (tab === 'person') {
    return [{ key: 'list', mode: 'both', title: '個人間の支払い', build: (p) => personPaymentsView(p) }];
  }
  if (tab === 'ratio') {
    return [
      { key: 'year', mode: 'year', title: '負担率と各人の負担額', build: (p) => pick(ratioYearView(p), 0) },
      { build: () => ratioHistoryCard(thisYM().slice(0, 4)) },
    ];
  }
  // member
  if (sharedMembers().length === 0) return [{ build: () => [memberIntroCard(), personalCard()] }];
  const month = (p) => [memberMonthView(p)].flat();
  return [
    { key: 'status', mode: 'both', title: '家計費', build: (p) => (p.length === 4 ? memberYearView(p) : month(p)[0]) },
    { key: 'detail', mode: 'month', title: '内訳', build: (p) => month(p)[1] || null },
    { key: 'reports', mode: 'month', title: '入金の報告', build: (p) => month(p)[2] || null },
    { build: () => personalCard() },
    { build: () => month(thisYM())[4] || null },
  ];
}

// A box with its own ◀ period ▶ and 月ごと・年間; the cards it shows follow below its bar.
function periodBox(tab, box) {
  const current = thisYM();
  const id = `${tab}:${box.key}`;
  const period = coercePeriod(state.boxPeriods[id] || (box.mode === 'year' ? current.slice(0, 4) : current), box.mode);
  state.boxPeriods[id] = period;
  const isYear = period.length === 4;
  const set = (p) => (ev) => {
    ev.preventDefault();
    state.boxPeriods[id] = coercePeriod(p, box.mode);
    render();
  };
  const year = period.slice(0, 4);
  const now = isYear ? year === current.slice(0, 4) : period === current;
  const step = (n) => (isYear ? String(Number(year) + n) : ymAdd(period, n));
  const btn = (label, p, cls = 'button small', aria) => h('a', { class: cls, href: '#', role: 'button', 'aria-label': aria || null, onclick: set(p) }, label);
  const bar = h('div', { class: 'box-period', role: 'group', 'aria-label': `${box.title}の年月` },
    btn('◀', step(-1), 'button small', isYear ? '前の年' : '前の月'),
    h('span', { class: 'box-period-label' }, isYear ? `${Number(year)}年` : ymLabel(period)),
    btn('▶', step(1), 'button small', isYear ? '次の年' : '次の月'),
    now ? h('span', { class: 'badge badge-now' }, isYear ? '今年' : '今月') : btn(isYear ? '今年へ' : '今月へ', isYear ? current.slice(0, 4) : current, 'badge badge-jump'),
    box.mode === 'both' ? h('div', { class: 'segmented small', role: 'group', 'aria-label': '月ごと・年間' },
      h('a', { class: isYear ? '' : 'active', href: '#', onclick: set(isYear ? (year === current.slice(0, 4) ? current : `${year}-01`) : period) }, '月ごと'),
      h('a', { class: isYear ? 'active' : '', href: '#', onclick: set(year) }, '年間')) : null);
  const content = [box.build(period)].flat(Infinity).filter(Boolean);
  return h('div', { class: 'period-box', 'data-box': id }, bar,
    content.length ? content : h('section', { class: 'card' }, h('p', { class: 'muted' }, 'この期間に表示するものはありません。')));
}

// ---------------------------------------------------------------- レポート (2026-11-19)
//
// A month's or a year's report on one page, made of the same numbers as the お金 tabs: a summary (income,
// spending, savings, against the budget and the month before / the year before), the budget per 大項目,
// the shared account, and what each person was to pay and paid. Prints without the app's bars.

// Whether the period's statements are all in: an import after the end of the period brings all of it.
function reportDataState(period) {
  const isYear = period.length === 4;
  const last = isYear ? `${period}-12` : period;
  const current = thisYM();
  if (last >= current) return { done: false, text: isYear ? 'この年はまだ終わっていません（今月までの数字です）。' : 'この月はまだ終わっていません（途中の数字です）。' };
  const after = `${ymAdd(last, 1)}-01`;
  const newestBalance = sharedBalances().map((b) => b.created_at).sort().pop() || null;
  const li = lastImports(state.settings, { mf: state.newestTxAt, bank: newestBalance });
  const jst = (iso) => (iso ? new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10) : '');
  const missing = [jst(li.mf) >= after ? null : 'マネーフォワードの明細', jst(li.bank) >= after ? null : '銀行の残高'].filter(Boolean);
  return missing.length
    ? { done: false, text: `${missing.join('・')}を、${isYear ? 'この年' : 'この月'}が終わったあとにまだ取り込んでいないので、数字は途中です。` }
    : { done: true, text: '明細と残高は取り込み済みです。' };
}

// income, spending and savings of a month (null while loading); comparisons use the same counting
function reportMonthNumbers(ym) {
  const txs = sharedAccountId() ? monthTransactions(ym) : [];
  if (txs === null) return null;
  const a = budgetActual(txs, ym);
  return { income: a.income, spending: a.spendingTotal, savings: a.income - a.spendingTotal };
}

function reportYearNumbers(year) {
  const txs = sharedAccountId() ? yearTransactions(year) : [];
  if (txs === null) return null;
  const current = thisYM();
  const last = year < current.slice(0, 4) ? 12 : year > current.slice(0, 4) ? 0 : Number(current.slice(5));
  const t = { income: 0, spending: 0, months: last };
  for (let m = 1; m <= last; m += 1) {
    const ym = `${year}-${String(m).padStart(2, '0')}`;
    const a = budgetActual(txs.filter((x) => x.date.startsWith(ym)), ym);
    t.income += a.income;
    t.spending += a.spendingTotal;
  }
  return { ...t, savings: t.income - t.spending };
}

function reportSummaryCard(period) {
  const isYear = period.length === 4;
  const now = isYear ? reportYearNumbers(period) : reportMonthNumbers(period);
  if (!now) return h('section', { class: 'card' }, h('p', { class: 'muted' }, '読み込み中…'));
  const b = budgetOf(period.slice(0, 4));
  const plan = b.has ? proposal(b.rows, b.year, budgetMemberIds()) : null;
  const months = isYear ? now.months : 1;
  const planOf = (k) => (plan ? (k === 'income' ? plan.total : plan[k]) * months : null);
  const prev = isYear ? reportYearNumbers(String(Number(period) - 1)) : reportMonthNumbers(ymAdd(period, -1));
  const lastYear = isYear ? null : reportMonthNumbers(ymAdd(period, -12));
  // a period with nothing recorded (before the app was used) is not compared with
  const empty = (x) => !x || (x.income === 0 && x.spending === 0);
  const keys = ['income', 'spending', 'savings'];
  const line = (label, f) => h('tr', {}, h('th', { scope: 'row' }, label), keys.map((k) => h('td', { class: 'num' }, f(k))));
  return h('section', { class: 'card report-summary' },
    cardHead('yen', 'まとめ', { help: ['収入は二人がその期間に払うべき額（各人の今月分）の合計、支出は共用口座の明細と立替の合計、貯蓄 ＝ 収入 − 支出です（お金 → 予算と負担率 と同じ数え方）。',
      isYear ? '予算との差は、今月までの月数分の予算と比べています。' : '前月・前年同月との差は、同じ数え方でのその月との差です。記録のない期間とは比べません（—）。'] }),
    h('div', { class: 'kpis' },
      kpi('収入', yen(now.income).replace('円', ''), '円'),
      kpi('支出', yen(now.spending).replace('円', ''), '円', 'kpi-main'),
      kpi('貯蓄', signedYen(now.savings).replace('円', ''), '円')),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table report-compare' },
      h('thead', {}, h('tr', {}, h('th', {}), h('th', { class: 'num' }, '収入'), h('th', { class: 'num' }, '支出'), h('th', { class: 'num' }, '貯蓄'))),
      h('tbody', {},
        line('予算との差', (k) => (planOf(k) === null ? '—' : signedYen(now[k] - planOf(k)))),
        line(isYear ? '前年との差' : '前月との差', (k) => (prev === null ? '…' : empty(prev) ? '—' : signedYen(now[k] - prev[k]))),
        isYear ? null : line('前年同月との差', (k) => (lastYear === null ? '…' : empty(lastYear) ? '—' : signedYen(now[k] - lastYear[k])))))),
    plan ? null : h('p', { class: 'muted small' }, `${Number(period.slice(0, 4))}年の予算がないので、予算との差は出ません。`));
}

// the shared account: balance at the start and the end, money in and out (its own lines)
function reportAccountCard(period) {
  const id = sharedAccountId();
  if (!id) return h('section', { class: 'card' }, h('h2', { class: 'with-icon' }, icon('bank'), '共用口座'), h('p', { class: 'muted' }, '共用口座がまだ設定されていません。'));
  const isYear = period.length === 4;
  const first = isYear ? `${period}-01` : period;
  const last = isYear ? `${period}-12` : period;
  const list = sharedBalances();
  const before = latestBalance(list.filter((b) => b.date < `${first}-01`));
  const end = latestBalance(list.filter((b) => b.date.slice(0, 7) <= last));
  const txs = isYear ? yearTransactions(period) : monthTransactions(period);
  if (txs === null) return h('section', { class: 'card' }, h('p', { class: 'muted' }, '読み込み中…'));
  const own = txs.filter((t) => t.account_id === id);
  const inSum = own.filter((t) => t.amount > 0).reduce((n, t) => n + t.amount, 0);
  const outSum = -own.filter((t) => t.amount < 0).reduce((n, t) => n + t.amount, 0);
  const ends = isYear ? monthEndBalances(list).filter((m) => m.ym.startsWith(`${period}-`)) : [];
  return h('section', { class: 'card' },
    cardHead('bank', '共用口座', { help: ['残高は銀行の取引明細 CSV から取り込んだ、その日の終わりの残高です。',
      '入った額・出た額は、マネーフォワードの共用口座の明細（入金・引き落とし・振替を含む）の合計です。カードの明細は、引き落とされた日に口座の出た額に入ります。'] }),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', {},
      h('tr', {}, h('th', { scope: 'row' }, `${isYear ? '年' : '月'}の初めの残高`), h('td', { class: 'num' }, before ? `${yen(before.balance)}（${dateText(before.date)}）` : '—')),
      h('tr', {}, h('th', { scope: 'row' }, '入った額'), h('td', { class: 'num' }, yen(inSum))),
      h('tr', {}, h('th', { scope: 'row' }, '出た額'), h('td', { class: 'num' }, yen(outSum))),
      h('tr', { class: 'total' }, h('th', { scope: 'row' }, `${isYear ? '年' : '月'}の終わりの残高`), h('td', { class: 'num' }, end ? `${yen(end.balance)}（${dateText(end.date)}）` : '—'))))),
    ends.length >= 2 ? lineChart([{ label: '残高', color: 'var(--accent)', points: ends.map((m) => ({ x: m.ym, y: m.balance })) }], '共用口座の月末残高') : null,
    ends.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, '月'), h('th', { class: 'num' }, '月末の残高'))),
      h('tbody', {}, ends.map((m) => h('tr', {}, h('td', {}, `${Number(m.ym.slice(5))}月`), h('td', { class: 'num' }, yen(m.balance))))))) : null);
}

function renderReport(param) {
  const current = thisYM();
  const period = moneyPeriod(param) || ymAdd(current, -1);
  const isYear = period.length === 4;
  const year = period.slice(0, 4);
  const go = (p) => `#/report/${p}`;
  const step = (n) => (isYear ? String(Number(year) + n) : ymAdd(period, n));
  const label = isYear ? `${Number(year)}年` : ymLabel(period);
  const st = reportDataState(period);
  const bar = h('div', { class: 'box-period report-period', role: 'group', 'aria-label': 'レポートの期間' },
    h('a', { class: 'button small', href: go(step(-1)), 'aria-label': isYear ? '前の年' : '前の月' }, '◀'),
    h('span', { class: 'box-period-label' }, label),
    h('a', { class: 'button small', href: go(step(1)), 'aria-label': isYear ? '次の年' : '次の月' }, '▶'),
    h('div', { class: 'segmented small', role: 'group', 'aria-label': '月間・年間' },
      h('a', { class: isYear ? '' : 'active', href: go(isYear ? (year === current.slice(0, 4) ? ymAdd(current, -1) : `${year}-12`) : period) }, '月間'),
      h('a', { class: isYear ? 'active' : '', href: go(year) }, '年間')),
    h('button', { type: 'button', class: 'small', onclick: () => window.print() }, '印刷・PDF'));
  const pick = (nodes, i) => [nodes].flat()[i] || null;
  const sections = isYear
    ? [reportSummaryCard(period), budgetYearView(year), reportAccountCard(period), memberYearView(year)]
    : [reportSummaryCard(period), budgetMonthView(period), reportAccountCard(period), pick(memberMonthView(period), 0), pick(memberMonthView(period), 1)];
  setView(`${isYear ? '年間' : '月間'}レポート`, pageHead({ title: `${isYear ? '年間' : '月間'}レポート`, icon: 'flow', back: { href: '#/flow', text: 'お金へ' } }),
    h('div', { class: 'report' },
      h('h2', { class: 'report-title' }, `HouseHub ${label}のレポート`),
      bar,
      h('p', { class: st.done ? 'muted small' : 'notice-text small' }, st.text),
      ...[sections].flat(Infinity).filter(Boolean)));
}

// ---------------------------------------------------------------- tab: 予算 (予実管理, 2026-11-03)
//
// Budget per 大項目 for the year, actual = shared account (by 大項目) + 立替 (by the 大項目 chosen for the
// label). The proposal of 今月分 = (spending budget + savings target) x share; the base amount changes
// only when an administrator presses the button (from the month chosen; past months stay).

// The budget of a year and the year's row (which also holds the ratio: a year can have its ratio before
// its budget). has: there is a budget (費目 or the total of the two).
function budgetOf(year) {
  const rows = state.budgets.filter((r) => r.year === Number(year));
  const y = state.budgetYears.find((x) => x.year === Number(year)) || null;
  return { rows, year: y, has: rows.length > 0 || Boolean(y && y.income_monthly !== null && y.income_monthly !== undefined) };
}

function budgetMapping() {
  const m = state.settings.budget_category_of;
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

function budgetMemberIds() {
  const ids = sharedMembers().map((m) => m.id);
  // before anything is recorded: the active members who sign in
  return ids.length ? ids : state.members.filter((m) => m.active && m.email).sort(meFirst).map((m) => m.id);
}

function budgetActual(txs, ym) {
  return monthActual({
    txs, shared: { rules: state.sharedRules, entries: allEntries() }, members: state.members, memberIds: budgetMemberIds(),
    mapping: budgetMapping(), contracts: state.data.contracts, ym,
  });
}

function noBudgetCard(year) {
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('yen'), `${Number(year)}年の予算`),
    h('p', { class: 'muted' }, `${Number(year)}年の予算はまだありません。`),
    isAdmin() ? h('a', { class: 'button primary', href: `#/budget/${year}` }, '予算を作る') : h('p', { class: 'muted small' }, '予算は管理者が作ります。'));
}

// 予算・実績・差 of income, spending and savings.
// A month: that month's budget, actual and the difference. yearMonths (the months passed in the year):
// the whole year's budget, the actual so far, and what is left of the budget.
function budgetSummaryTable(b, actual, yearMonths = 0) {
  const p = proposal(b.rows, b.year, budgetMemberIds());
  const months = yearMonths ? 12 : 1;
  const n = (v) => signedYen(v).replace('円', '');
  const line = ([label, plan, act, costLike]) => {
    if (yearMonths) {
      const left = plan - act; // spending: negative = over the year's budget
      return h('tr', {}, h('th', { scope: 'row' }, label), h('td', { class: 'num' }, n(plan)), h('td', { class: 'num' }, n(act)),
        h('td', { class: `num${costLike && left < 0 ? ' over' : ''}` }, n(left)));
    }
    const diff = act - plan;
    const bad = costLike ? diff > 0 : diff < 0;
    return h('tr', {}, h('th', { scope: 'row' }, label), h('td', { class: 'num' }, n(plan)), h('td', { class: 'num' }, n(act)),
      h('td', { class: `num${bad ? ' over' : ''}` }, diff > 0 ? `+${n(diff)}` : n(diff)));
  };
  // the breakdown of the income (both people together): what came in + what has not come in yet
  // (when earlier months were paid late, what came in includes them and they are taken off)
  const unpaid = actual.income - actual.paid;
  const sub = (label, v, cls = '') => h('tr', { class: 'sub' }, h('th', { scope: 'row' }, label), h('td', {}), h('td', { class: `num${cls}` }, n(v)), h('td', {}));
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table budget-summary' },
    h('thead', {}, h('tr', {}, h('th', {}, '（円）'),
      h('th', { class: 'num' }, yearMonths ? '年間の予算' : '予算'),
      h('th', { class: 'num' }, yearMonths ? (yearMonths < 12 ? `実績（1〜${yearMonths}月）` : '実績') : '実績'),
      h('th', { class: 'num' }, yearMonths ? '予算の残り' : '差'))),
    h('tbody', {},
      line(['収入（二人の負担額）', p.total * months, actual.income, false]),
      sub('└ 入った額（入金＋立替）', actual.paid),
      unpaid >= 0 ? sub('└ まだ入っていない額', unpaid, unpaid > 0 ? ' due' : '') : sub('└ 前の月の分の入金', unpaid),
      line(['支出', p.spending * months, actual.spendingTotal, true]),
      line(['貯蓄', p.savings * months, actual.income - actual.spendingTotal, false]))));
}

// One row per 大項目 with a bar of how much of its budget was used (orange beyond 100%).
function budgetCategoryList(rows) {
  if (rows.length === 0) return h('p', { class: 'muted' }, '予算も実績もありません。');
  return h('div', { class: 'budget-list' }, rows.map((r) => {
    const pct = r.budget > 0 ? Math.round((r.actual / r.budget) * 100) : r.actual > 0 ? null : 0;
    const fill = h('span', { class: 'progress-fill' });
    fill.style.width = `${pct === null ? 100 : Math.max(0, Math.min(100, pct))}%`;
    const over = r.diff > 0;
    return h('div', { class: `budget-row${over ? ' is-over' : ''}` },
      h('div', { class: 'budget-row-head' },
        h('span', { class: 'budget-cat' }, r.category),
        h('span', { class: 'num' }, `${yen(r.actual)} / ${r.budget ? yen(r.budget) : '予算なし'}`)),
      h('div', { class: 'progress', role: 'meter', 'aria-label': `${r.category} ${pct === null ? '予算なし' : `${pct}%`}`, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct === null ? 100 : Math.min(100, Math.max(0, pct)) }, fill),
      h('div', { class: 'budget-row-foot muted small' },
        h('span', {}, r.memo || ''),
        h('span', { class: over ? 'over' : '' }, r.budget ? (over ? `${yen(r.diff)} 超過` : `残り ${yen(-r.diff)}`) : '')));
  }));
}

// 今月分 of each person from the budget: income x ratio. Applied to the base amounts when the budget is
// saved (from next month on, within the year).
function proposalTable(b, ym) {
  const ids = budgetMemberIds();
  if (ids.length === 0) return null;
  const p = proposal(b.rows, b.year, ids);
  const pc = percents(b.year && b.year.ratio, ids);
  const rows = ids.map((id) => {
    const base = baseRule(state.sharedRules, id, ym);
    return h('tr', {},
      h('th', { scope: 'row', class: `person-name ${personClass(id)}` }, memberNick(id)),
      h('td', { class: 'num' }, `${pc.get(id)}%`),
      h('td', { class: 'num' }, yen(p.perMember.get(id))),
      h('td', { class: 'num' }, base ? yen(base.amount) : '—'));
  });
  return [
    h('p', { class: 'muted small' }, `二人の負担額の合計 月 ${yen(p.total)}（予算の編集で決めます）。基本の額は年の途中では変わりません。来年の負担率・予算を保存すると、その年の1月から「基本」に自動で入ります。`),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', { class: 'num' }, '負担率'), h('th', { class: 'num' }, '負担額（月）'), h('th', { class: 'num' }, `${Number(ym.slice(5))}月の基本`))),
      h('tbody', {}, rows)))];
}

// Puts each person's 今月分 of the budget into the base rules from `from` on (past months stay).
async function applyBudgetToBase(rows, yearRow, from) {
  const ids = budgetMemberIds();
  const p = proposal(rows, yearRow, ids);
  let changed = 0;
  for (const id of ids) {
    const plan = planBaseChange(state.sharedRules, id, from, p.perMember.get(id), ymAdd(from, -1));
    if (plan.end) await db.updateRow('shared_rules', plan.end.id, { end_ym: plan.end.end_ym });
    if (plan.update) await db.updateRow('shared_rules', plan.update.id, { amount: plan.update.amount });
    if (plan.create) await db.insertRows('shared_rules', [plan.create]);
    if (plan.end || plan.update || plan.create) changed += 1;
  }
  if (changed) state.sharedRules = await db.selectAll('shared_rules', 'start_ym.asc');
  return changed;
}

function budgetMonthView(ym) {
  const year = ym.slice(0, 4);
  const b = budgetOf(year);
  const editLink = isAdmin() ? h('a', { class: 'button small', href: `#/budget/${year}` }, '予算を編集') : null;
  if (!b.has) return [noBudgetCard(year)];
  const txs = sharedAccountId() ? monthTransactions(ym) : [];
  if (txs === null) return [h('section', { class: 'card' }, h('p', { class: 'muted' }, '読み込み中…'))];
  const actual = budgetActual(txs, ym);
  const rows = compareRows(b.rows, actual.spending);
  const unmapped = actual.advances.filter((a) => a.category === '未分類');
  return [
    h('section', { class: 'card' },
      cardHead('yen', `${ymLabel(ym)}の予算と実績`, {
        help: ['実績は、共用口座の明細（マネーフォワードの大項目別。振替・対象外・二人との入出金・○○負担は除く）と、二人の立替（定例・臨時）の合計です。',
          '収入は、二人がその月に払うべき額（各人の今月分）の合計です。入金が遅れても、その月の収入として数えます。貯蓄 ＝ 収入 − 支出。',
          '収入の内訳：入った額は、その期間の負担額のうち二人から実際に入った額（入金＋立替）。まだ入っていない額は、その期間の負担額のうちまだ入っていない額（収入 − 入った額）です。前の期間の分は含みません。',
          '前の月の分がこの月にまとめて入ったときは「前の月の分の入金」として差し引きます。',
          txs.length === 0 ? 'この月の明細はまだ取り込まれていません（立替だけの集計です）。' : ''].filter(Boolean),
        action: editLink,
      }),
      txs.length === 0 ? h('p', { class: 'notice-text small' }, 'この月の明細はまだ取り込まれていません。') : null,
      budgetSummaryTable(b, actual)),
    h('section', { class: 'card' },
      h('h2', { class: 'with-icon' }, '費目ごと', helpButton('費目ごと', 'バーは予算を使った割合です。予算を超えるとオレンジになります。', '立替は、設定 → その他 → 費目 で決めた大項目に入ります（契約からの立替は契約の画面で決めます）。')),
      budgetCategoryList(rows),
      unmapped.length ? h('p', { class: 'warn-text small' }, `大項目が決まっていない立替があります（${[...new Set(unmapped.map((a) => a.label))].join('・')}）。`,
        isAdmin() ? h('a', { href: '#/settings/other' }, '設定 → その他 → 費目で選ぶ') : null) : null),
  ];
}

// サブタブ 負担率: the year's ratio and each person's 負担額, the history of all years, 費目ごとの負担率.
function ratioYearView(year) {
  const b = budgetOf(year);
  const r = ratioOf(year);
  const edit = isAdmin() ? h('a', { class: 'button small', href: `#/ratio/${year}` }, '負担率を編集') : null;
  return [
    h('section', { class: 'card' },
      cardHead('user', `${Number(year)}年の負担率と各人の負担額`, { help: [...RATIO_FORMULA_HELP], action: edit }),
      r ? null : h('p', { class: 'muted' }, `${Number(year)}年の負担率はまだありません。`),
      r && b.year && b.year.income_monthly !== null && b.year.income_monthly !== undefined ? proposalTable(b, `${year}-${year === thisYM().slice(0, 4) ? thisYM().slice(5) : '12'}`)
        : r ? h('p', { class: 'muted small' }, `負担率 ${r.text}（${Number(year)}年の二人の負担額の合計がまだないので、各人の負担額は予算を入れると出ます）`) : null),
    ratioHistoryCard(year),
  ];
}

function budgetYearView(year) {
  const b = budgetOf(year);
  if (!b.has) return [noBudgetCard(year)];
  const txs = sharedAccountId() ? yearTransactions(year) : [];
  if (txs === null) return [h('section', { class: 'card' }, h('p', { class: 'muted' }, '読み込み中…'))];
  const current = thisYM();
  const last = year < current.slice(0, 4) ? 12 : year > current.slice(0, 4) ? 0 : Number(current.slice(5));
  const months = Array.from({ length: last }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const perMonth = months.map((ym) => ({ ym, a: budgetActual(txs.filter((t) => t.date.startsWith(ym)), ym) }));
  const total = { spending: new Map(), income: 0, paid: 0, spendingTotal: 0,
    carry: perMonth.length ? perMonth[0].a.carry : 0, remaining: perMonth.length ? perMonth[perMonth.length - 1].a.remaining : new Map() };
  for (const { a } of perMonth) {
    total.income += a.income;
    total.paid += a.paid;
    total.spendingTotal += a.spendingTotal;
    for (const [k, v] of a.spending) total.spending.set(k, (total.spending.get(k) || 0) + v);
  }
  const plan = proposal(b.rows, b.year, budgetMemberIds());
  let cumPlan = 0;
  let cumAct = 0;
  const series = [
    { label: '予算（累計）', color: 'var(--muted)', points: months.map((ym) => ({ x: ym, y: (cumPlan += plan.spending) })) },
    { label: '実績（累計）', color: 'var(--accent)', points: perMonth.map(({ ym, a }) => ({ x: ym, y: (cumAct += a.spendingTotal) })) },
  ];
  const legend = h('div', { class: 'legend' }, series.map((s) => {
    const sw = h('span', { class: 'swatch' });
    sw.style.background = s.color;
    return h('span', {}, sw, s.label);
  }));
  return [
    h('section', { class: 'card' },
      cardHead('yen', `${Number(year)}年の予算と実績${last && last < 12 ? `（1〜${last}月）` : ''}`, {
        help: ['予算は1年分（月の額 × 12）、実績は今月までの合計です。予算の残り ＝ 年間の予算 − 実績（支出がマイナスなら年間の予算を超えています）。', '実績の数え方は「月ごと」と同じです（収入は払うべき額で数えるので、入金の遅れに左右されません）。',
          '年末の貯蓄の見込み ＝ 今月までの貯蓄の実績 ＋ 残りの月の貯蓄の予算。今月の支出は、明細を取り込むまで少なめに出ます。'],
        action: isAdmin() ? h('a', { class: 'button small', href: `#/budget/${year}` }, '予算を編集') : null,
      }),
      last === 0 ? h('p', { class: 'muted' }, 'まだこの年になっていません。') : budgetSummaryTable(b, total, last),
      last > 0 && last < 12 ? h('p', { class: 'savings-forecast' }, `年末の貯蓄の見込み ${signedYen(total.income - total.spendingTotal + plan.savings * (12 - last))}`,
        h('span', { class: 'muted small' }, `（1〜${last}月の実績 ${signedYen(total.income - total.spendingTotal)} ＋ 残り${12 - last}か月の予算 ${signedYen(plan.savings * (12 - last))}）`)) : null),
    last ? h('section', { class: 'card' },
      h('h2', {}, '支出の累計'),
      lineChart(series, '支出の予算と実績の累計'),
      legend,
      h('div', { class: 'table-wrap' }, h('table', { class: 'table year-table budget-months' },
        h('thead', {}, h('tr', {}, h('th', {}, '月'), h('th', { class: 'num' }, '支出'), h('th', { class: 'num' }, '予算との差'), h('th', { class: 'num' }, '貯蓄'))),
        h('tbody', {}, perMonth.map(({ ym, a }) => h('tr', {},
          h('th', { scope: 'row' }, h('a', { href: `#/flow/budget/${ym}` }, `${Number(ym.slice(5))}月`)),
          h('td', { class: 'num' }, yen(a.spendingTotal)),
          h('td', { class: `num${a.spendingTotal > plan.spending ? ' over' : ''}` }, signedYen(a.spendingTotal - plan.spending)),
          h('td', { class: 'num' }, signedYen(a.income - a.spendingTotal)))))))) : null,
    last ? h('section', { class: 'card' }, h('h2', {}, '費目ごと（累計）'), budgetCategoryList(compareRows(b.rows, total.spending, last))) : null,
  ];
}

// Evidence of the year's ratio (PDF or image of the statistics), kept in the private bucket "evidence".
const EVIDENCE_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;

function evidenceOf(year) {
  return state.budgetAttachments.filter((a) => a.year === Number(year));
}

async function openEvidence(a) {
  const win = window.open('', '_blank'); // opened now, so that it is not blocked as a pop-up
  try {
    const url = URL.createObjectURL(await db.downloadEvidence(a.path));
    if (win) win.location.href = url;
    else {
      const link = h('a', { href: url, download: a.name });
      link.click();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) {
    if (win) win.close();
    throw e;
  }
}

function evidenceLinks(year) {
  return evidenceOf(year).map((a) => h('button', { type: 'button', class: 'linklike small', onclick: (ev) => busy(ev.currentTarget, () => openEvidence(a)) }, `📎${a.name}`));
}

function evidenceBox(year) {
  const list = h('ul', { class: 'evidence-list' });
  const draw = () => list.replaceChildren(...evidenceOf(year).map((a) => h('li', {},
    h('button', { type: 'button', class: 'linklike', onclick: (ev) => busy(ev.currentTarget, () => openEvidence(a)) }, a.name),
    h('span', { class: 'muted small' }, formatBytes(a.bytes)),
    isAdmin() ? h('button', { type: 'button', class: 'small danger', 'aria-label': `${a.name}を削除`, onclick: (ev) => busy(ev.currentTarget, async () => {
      if (!confirm(`${a.name} を削除します。よろしいですか？`)) return;
      await db.removeEvidence([a.path]);
      await db.deleteWhere('budget_attachments', 'id', a.id);
      state.budgetAttachments = state.budgetAttachments.filter((x) => x.id !== a.id);
      draw();
      toast('証跡を削除しました。');
    }) }, '削除') : null)));
  const input = h('input', { type: 'file', accept: 'application/pdf,image/jpeg,image/png', multiple: true, 'aria-label': '証跡のファイル' });
  input.addEventListener('change', () => busy(input, async () => {
    const files = [...input.files];
    input.value = '';
    for (const f of files) {
      const ext = EVIDENCE_TYPES[f.type];
      if (!ext) {
        toast(`${f.name} は PDF・JPEG・PNG ではないため追加できません。`, 'error');
        continue;
      }
      if (f.size > MAX_EVIDENCE_BYTES) {
        toast(`${f.name} は5MBを超えるため追加できません。`, 'error');
        continue;
      }
      const path = `budget/${year}/${crypto.randomUUID()}.${ext}`;
      await db.uploadEvidence(path, f, f.type);
      const [row] = await db.insertRows('budget_attachments', [{ year: Number(year), path, name: f.name.slice(0, 200), content_type: f.type, bytes: f.size }]);
      state.budgetAttachments.push(row);
    }
    draw();
    if (files.length) toast('証跡を保存しました。');
  }));
  draw();
  return h('div', { class: 'evidence-box' },
    h('div', { class: 'label-row' }, h('strong', {}, '証跡'), helpButton('証跡', '負担率の根拠にした統計のPDFや画像です（PDF・JPEG・PNG、1ファイル5MBまで）。', 'アプリの非公開の保管場所に保存し、家族だけが開けます。')),
    list,
    isAdmin() ? h('label', { class: 'button small' }, '＋ PDF・画像を添付', input) : null);
}

// The ratio from the wage statistics: what to look up for each person, and where.
function wageBox(year, ids) {
  const survey = surveyYearFor(year);
  const people = ids.map((id) => state.members.find((m) => m.id === id)).filter(Boolean);
  const { items, problems } = lookups(people, year);
  return h('div', { class: 'wage-box notice-text' },
    h('div', { class: 'label-row' }, h('strong', {}, '賃金統計から決める'),
      helpButton('賃金統計の負担率', `${year}年の予算には、${reiwa(survey)}（${survey}年）の賃金構造基本統計調査を使います（2年前の結果）。`,
        '「結果の概況」の第6-1表「雇用形態、性、年齢階級別賃金」の正社員・正職員の欄で、二人それぞれの性別と年齢階級の賃金（千円）を見て入れます。年齢はユーザーマスターの生まれ年から求めます。',
        '毎年12月1日に、管理者へ確認の通知が届きます。')),
    items.length ? [h('p', { class: 'small' }, `見る値（${reiwa(survey)}・第6-1表 雇用形態、性、年齢階級別賃金の正社員・正職員）：`),
      h('ul', { class: 'small' }, items.map((it) => h('li', {}, `${memberNick(it.member_id)}：${lookupText(survey, it).replace(`${reiwa(survey)} `, '')}`)))] : null,
    problems.length ? h('p', { class: 'warn-text small' }, `${problems.join('')}設定 → ユーザー で入れてください。`) : null,
    h('p', { class: 'small' },
      h('a', { href: overviewUrl(survey), target: '_blank', rel: 'noopener noreferrer' }, `${reiwa(survey)}の結果の概況（厚生労働省）`)),
    h('p', { class: 'small' }, '見た値（千円）を、下のそれぞれの「賃金（千円）」に入れてください。'));
}

// How the ratio and each person's 負担額 are calculated (shown in the help of the screens about them).
const RATIO_FORMULA_HELP = [
  '負担率 ＝ 本人の賃金 ÷（二人の賃金の合計）。計算には端数を切らない値を使います。',
  '画面の％表示は整数です。各人の値を小数点以下切り捨てにし、合計が100％に足りない分は、切り捨てた小数部分が大きい人から1％ずつ足します（最大剰余法）。',
  '負担額 ＝ 二人の負担額の合計 × 負担率（端数を切らない値）を、100円単位に四捨五入します。四捨五入で合計とずれた分（数十円）は、負担率の大きい人に足します。',
  '例（2026年）：しん 359.5 ÷（359.5 ＋ 299.6）＝ 0.54544…（55％）、はる 0.45455…（45％）。170,210円 × 0.45455… ＝ 77,370.5円 → 77,400円、しん 92,839.5円 → 92,800円、合計との差10円をしんに足して 92,810円。',
];

// ---- budget editor (administrators)

function parseYen(v, { min = 0, max = MAX_BUDGET } = {}) {
  const t = String(v ?? '').replace(/[,，円\s]/g, '');
  if (t === '') return 0;
  if (!/^-?\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

// The editors of a year: mode 'budget' (費目ごとの額と二人の負担額の合計) or 'ratio' (賃金の値・証跡・メモ・
// 費目ごとの負担率). Both are kept in the same row of budget_years; each saves only its own fields.
function renderBudget(yearParam, mode = 'budget') {
  const year = /^\d{4}$/.test(yearParam || '') && Number(yearParam) >= 2000 && Number(yearParam) <= 2100 ? Number(yearParam) : Number(thisYM().slice(0, 4));
  const isRatio = mode === 'ratio';
  const what = isRatio ? '負担率' : '予算';
  const back = isRatio ? `#/flow/ratio/${year}` : `#/flow/budget/${year === Number(thisYM().slice(0, 4)) ? thisYM() : `${year}-01`}`;
  if (!isAdmin()) {
    setView(what, pageHead({ title: what, icon: 'flow', back }), h('section', { class: 'card' }, h('p', {}, `${what}は管理者が設定します。`)));
    return;
  }
  const cur = budgetOf(year);
  const prev = budgetOf(year - 1);
  const ids = budgetMemberIds();
  const src = cur.has ? cur : null;
  const draw = (base) => {
    const byCat = new Map(base.rows.map((r) => [r.category, r]));
    const cats = [...MF_CATEGORIES.filter((c) => c !== '未分類'), ...base.rows.map((r) => r.category).filter((c) => !MF_CATEGORIES.includes(c))];
    const catInputs = isRatio ? [] : cats.map((c) => {
      const r = byCat.get(c);
      const amount = h('input', { type: 'text', inputmode: 'numeric', value: r && r.monthly ? String(r.monthly) : '', 'aria-label': `${c}の月の予算（円）`, class: 'num' });
      const memo = h('input', { type: 'text', maxlength: 1000, value: (r && r.memo) || '', 'aria-label': `${c}の備考`, placeholder: '備考' });
      return { c, amount, memo, el: h('div', { class: 'budget-edit-row' }, h('span', { class: 'budget-cat' }, c), amount, memo) };
    });
    const sumOut = h('p', { class: 'meta', role: 'status' });
    const savedIncome = cur.year && cur.year.income_monthly !== null && cur.year.income_monthly !== undefined ? Number(cur.year.income_monthly) : null;
    const income = isRatio ? null : h('input', { type: 'text', inputmode: 'numeric', id: 'budget-income', value: String(incomeOf(base.rows, base.year)) });
    const savedRatio = (cur.year && cur.year.ratio) || {};
    const weights = isRatio ? ids.map((id) => ({ id, input: h('input', { type: 'text', inputmode: 'decimal', id: `ratio-${id}`, value: base.year && base.year.ratio && base.year.ratio[id] !== undefined ? String(base.year.ratio[id]) : '' }) })) : [];
    const pctOut = h('p', { class: 'ratio-big', role: 'status' });
    const shareOut = h('div', { class: 'share-out', role: 'status' });
    const note = isRatio ? h('textarea', { id: 'ratio-note', maxlength: 1000, rows: 2 }, (base.year && base.year.ratio_note) || '') : null;
    const readWeights = () => (isRatio
      ? Object.fromEntries(weights.map((w) => [w.id, Number(w.input.value.replace(/[,，\s]/g, ''))]).filter(([, v]) => Number.isFinite(v) && v > 0))
      : savedRatio);
    const update = () => {
      const total = catInputs.reduce((n, x) => n + (parseYen(x.amount.value) || 0), 0);
      const inc = isRatio ? (savedIncome || 0) : (parseYen(income.value) || 0);
      if (!isRatio) sumOut.textContent = `支出の予算 年 ${yen(total * 12)}（月 ${yen(total)}）／ 貯蓄 ＝ 二人の負担額の合計 − 支出 ＝ 年 ${signedYen((inc - total) * 12)}（月 ${signedYen(inc - total)}）`;
      const pc = percents(readWeights(), ids);
      pctOut.textContent = Object.keys(readWeights()).length ? `負担率 ${ids.map((id) => `${memberNick(id)} ${pc.get(id)}%`).join(' ： ')}` : (isRatio ? '負担率：賃金を入れると計算します' : '負担率：まだありません（負担率の編集で入れます）');
      // each person's 負担額 (the same rounding as when it is applied)
      const p = proposal([{ monthly: total }], { income_monthly: inc, ratio: readWeights() }, ids);
      shareOut.replaceChildren(isRatio && savedIncome === null ? h('p', { class: 'muted small' }, `${year}年の二人の負担額の合計がまだないので、各人の負担額は予算の編集で合計を入れると出ます。`) : h('table', { class: 'table share-table' },
        h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', { class: 'num' }, '負担率'), h('th', { class: 'num' }, '負担額（月）'))),
        h('tbody', {},
          ids.map((id) => h('tr', {}, h('th', { scope: 'row', class: `person-name ${personClass(id)}` }, memberNick(id)), h('td', { class: 'num' }, `${pc.get(id)}%`), h('td', { class: 'num' }, yen(p.perMember.get(id))))),
          h('tr', { class: 'total' }, h('th', { scope: 'row' }, '合計'), h('td', { class: 'num' }, '100%'), h('td', { class: 'num' }, yen(inc))))));
    };
    for (const x of [...catInputs.map((c) => c.amount), income, ...weights.map((w) => w.input)].filter(Boolean)) x.addEventListener('input', update);
    update();
    const catRatios = isRatio ? categoryRatiosBox(year, ids, (base.year && base.year.category_ratios) || []) : null;

    const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
      const bad = [];
      const rows = [];
      let yearRow;
      if (isRatio) {
        if (weights.some((x) => x.input.value.trim() && !(Number(x.input.value.replace(/[,，\s]/g, '')) > 0))) bad.push('賃金');
        if (bad.length) {
          toast('賃金は数字で入れてください。', 'error');
          return;
        }
        const categoryRatios = catRatios.read();
        const crError = categoryRatiosError(categoryRatios, ids);
        if (crError) {
          toast(crError, 'error');
          return;
        }
        yearRow = { year, ratio: readWeights(), ratio_note: note.value.trim() || null, category_ratios: categoryRatios };
      } else {
        for (const x of catInputs) {
          const v = parseYen(x.amount.value);
          if (v === null) bad.push(x.c);
          else if (v > 0 || x.memo.value.trim()) rows.push({ year, category: x.c, monthly: v, memo: x.memo.value.trim() || null });
        }
        const inc = parseYen(income.value);
        if (inc === null) bad.push('二人の負担額の合計');
        if (bad.length) {
          toast(`${bad.join('・')}は数字で入れてください（金額は1億円まで）。`, 'error');
          return;
        }
        if (rows.length) await db.upsertRows('budgets', rows, 'year,category');
        const keep = new Set(rows.map((r) => r.category));
        for (const r of state.budgets.filter((x) => x.year === year && !keep.has(x.category))) await db.deleteWhere('budgets', 'id', r.id);
        const spending = rows.reduce((n, r) => n + r.monthly, 0);
        yearRow = { year, income_monthly: inc, savings_monthly: Math.max(-MAX_BUDGET, Math.min(MAX_BUDGET, inc - spending)) };
      }
      await db.upsertRows('budget_years', [yearRow], 'year');
      [state.budgets, state.budgetYears] = await Promise.all([db.selectAll('budgets', 'year.asc'), db.selectAll('budget_years', 'year.asc')]);
      await loadAdjustments();
      // each person's base amount follows the year's total and ratio from a coming year's January (never
      // mid-year); only once the year has its total
      const saved = budgetOf(year);
      const hasTotal = saved.year && saved.year.income_monthly !== null && saved.year.income_monthly !== undefined;
      const noBase = budgetMemberIds().every((id) => !state.sharedRules.some((r) => r.member_id === id && !r.contract_id && r.amount > 0));
      const from = hasTotal ? (applyFrom(year, thisYM()) || (noBase && year === Number(thisYM().slice(0, 4)) ? thisYM() : null)) : null;
      const changed = from ? await applyBudgetToBase(saved.rows, saved.year, from) : 0;
      await reloadNotices(); // the change becomes an お知らせ for everyone (made by the database)
      toast(`${year}年の${what}を保存しました。${changed ? `${ymLabel(from)}から各人の今月分（基本）を合わせました。` : ''}`);
      location.hash = back;
    }) }, '保存');

    if (isRatio) {
      return [
        h('section', { class: 'card' },
          h('h2', {}, '負担率'),
          wageBox(year, ids),
          weights.map((w) => h('div', { class: 'field' },
            h('div', { class: 'label-row' }, h('label', { for: `ratio-${w.id}` }, `${memberNick(w.id)}の賃金（千円）`),
              helpButton('賃金（千円）', '統計で見た値をそのまま入れます（例：294.6）。負担率は二人の値の比で、その場で計算します。', '比率（57 と 43）を入れることもできます（合計が100のときは比率として扱います）。', ...RATIO_FORMULA_HELP)),
            w.input)),
          pctOut,
          shareOut,
          evidenceBox(year),
          h('div', { class: 'field' }, h('label', { for: 'ratio-note' }, '負担率のメモ（任意）'), note)),
        catRatios.el,
        h('div', { class: 'actions sticky-actions' }, save),
      ];
    }
    return [
      !src && prev.has ? h('section', { class: 'card notice' },
        h('p', {}, `${year - 1}年の予算があります。`),
        h('button', { type: 'button', onclick: () => setBody(draw({ rows: prev.rows, year: { ...prev.year } })) }, `${year - 1}年の予算をコピーする`)) : null,
      h('section', { class: 'card' },
        h('h2', { class: 'with-icon' }, '費目ごとの予算', helpButton('費目ごとの予算', '費目はマネーフォワードの大項目です。月の額で入れます（年の額は12倍）。年に一度の支出（更新料など）は、12で割った額を入れます。', '空欄は予算なし（0円）です。')),
        h('div', { class: 'budget-edit' }, catInputs.map((x) => x.el)),
        sumOut),
      h('section', { class: 'card' },
        h('h2', {}, '二人の負担額の合計'),
        h('div', { class: 'field' }, h('div', { class: 'label-row' }, h('label', { for: 'budget-income' }, '二人の負担額の合計（月・円）'),
          helpButton('二人の負担額の合計', '二人が家計に出す月の合計です（入金と立替の合計。共用口座から見ると収入）。', '各人の負担額 ＝ 合計 × 負担率（負担率は「負担率」のタブで決めます）。貯蓄 ＝ 合計 − 支出の予算。')), income),
        pctOut,
        shareOut),
      h('div', { class: 'actions sticky-actions' }, save),
    ];
  };
  const body = h('div', {});
  const setBody = (nodes) => body.replaceChildren(...nodes.flat().filter(Boolean));
  setBody(draw(src || { rows: [], year: cur.year ? { ...cur.year, income_monthly: isRatio ? cur.year.income_monthly : null } : null }));
  setView(`${year}年の${what}`, pageHead({ title: `${year}年の${what}`, icon: 'flow', back }), body);
}

// 費目ごとの負担率 in the budget editor. Rows that already apply (from an earlier month) cannot be
// changed, so that past months stay as they were; new rows apply from the month the budget would.
// Returns { el, read: () => rows }.
function categoryRatiosBox(year, ids, initial) {
  const current = thisYM();
  const startOf = () => applyFrom(year, current) || (year === Number(current.slice(0, 4)) ? current : null);
  const fixed = initial.filter((r) => r.from && r.from < current);
  const list = h('div', { class: 'cat-ratio-list' });
  const editable = [];
  const subOptions = h('datalist', { id: 'cat-ratio-subs' }, ['電気代', 'ガス代', '水道代'].map((v) => h('option', { value: v })));
  const addRow = (r = {}) => {
    const n = editable.length;
    const cat = h('select', { 'aria-label': '大項目', id: `cat-ratio-cat-${n}` }, h('option', { value: '' }, '（大項目）'),
      MF_CATEGORIES.filter((c) => c !== '未分類').map((c) => h('option', { value: c, selected: c === r.category }, c)));
    const sub = h('input', { type: 'text', maxlength: 50, value: r.subcategory || '', placeholder: '小項目（任意）', 'aria-label': '小項目', id: `cat-ratio-sub-${n}`, list: 'cat-ratio-subs' });
    const pcts = ids.map((id) => ({ id, input: h('input', { type: 'text', inputmode: 'numeric', class: 'num', value: r.ratio && r.ratio[id] !== undefined ? String(r.ratio[id]) : '', 'aria-label': `${memberNick(id)}の率（％）`, id: `cat-ratio-${n}-${id}` }) }));
    const item = { cat, sub, pcts, from: r.from || null, el: null };
    item.el = h('div', { class: 'cat-ratio-row' }, cat, sub,
      pcts.map((p) => h('label', { class: 'cat-ratio-pct' }, h('span', { class: `person-name ${personClass(p.id)}` }, memberNick(p.id)), p.input, '%')),
      h('button', { type: 'button', class: 'link', onclick: () => { item.removed = true; item.el.remove(); } }, '削除'));
    editable.push(item);
    list.append(item.el);
  };
  for (const r of initial.filter((x) => !fixed.includes(x))) addRow(r);
  const start = startOf();
  const add = start ? h('button', { type: 'button', id: 'cat-ratio-add', onclick: () => addRow() }, '＋ 費目を足す') : null;
  const el = h('section', { class: 'card' },
    h('h2', {}, '費目ごとの負担率', helpButton('費目ごとの負担率', 'ある費目だけ負担率を変えたいとき（電気代は一人が多く使う、など）に設定します。', '共用口座からはいつもどおり払い、各人の今月分を「その月のその費目の額 ×（費目の率 − その年の負担率）」だけ増減します。二人の増減の合計は0です。',
      '小項目を入れるとその小項目だけ、空欄なら大項目全体が対象です。両方あるときは小項目を優先します。', '始まった設定は変えられません（過去の月を変えないため）。変えるときは翌年の予算で設定します。')),
    fixed.length ? h('ul', { class: 'plain small' }, fixed.map((r) => h('li', {}, `${categoryRatioName(r)}：${ids.map((id) => `${memberNick(id)} ${r.ratio[id]}%`).join('・')}（${ymLabel(r.from)}から）`))) : null,
    list, subOptions,
    add || h('p', { class: 'meta' }, '過去の年には新しく設定できません。'),
    start ? h('p', { class: 'meta' }, `新しく足した設定は${ymLabel(start)}から使います。`) : null);
  const read = () => [
    ...fixed,
    ...editable.filter((x) => !x.removed && (x.cat.value || x.sub.value.trim() || x.pcts.some((p) => p.input.value.trim()))).map((x) => ({
      category: x.cat.value,
      subcategory: x.sub.value.trim() || null,
      ratio: Object.fromEntries(x.pcts.map((p) => [p.id, p.input.value.trim() === '' ? NaN : Number(p.input.value.trim())])),
      from: x.from && x.from >= current ? x.from : start,
    })),
  ];
  return { el, read };
}

// ---- tab 3: 流れ図 (people -> shared account -> cards -> payees), the balance of the shared account

function flowView(period) {
  const isYear = period.length === 4;
  const unit = isYear ? '年額' : '月額';
  const flow = flowModel(period);
  const lastCol = flow.columns[flow.columns.length - 1];
  const hasFlow = lastCol.length > 0 || flow.columns.length === 4;
  const sharedAcc = flow.sharedId ? find('accounts', flow.sharedId) : null;
  const flowCard = h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, flow.columns.length === 4 ? `${flow.columns[0].map((p) => p.label).join('・')} → 口座 → カード → 支払先（${unit}）` : `口座 → カード → 支払先（${unit}）`,
      helpButton('お金の流れ図', isYear
        ? '左端はその年に共用口座へ入れる当月分の合計、右側は契約のその年の額（月払いは各月の額の合計、年払いは支払月の額）です。'
        : '左端は共用口座へ入れる当月分、右側はその月の契約の額です（※ 年払いは12で割った額）。',
      '帯の太さは金額です。カードの利用額（変動分）は含みません。名前を押すと詳細を開きます。')),
    hasFlow
      ? flowTree(flow, { unit, isYear })
      : h('p', { class: 'muted' }, '支払方法と金額が入った契約を登録すると、口座からの流れを表示します。'));
  const diff = flow.sharedIn - flow.sharedOut;
  const balanceCard = h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('bank'), sharedAcc ? `共用口座の収支（${sharedAcc.name}・${unit}）` : '共用口座の収支',
      helpButton('共用口座の収支', '入る額は全員の当月分の合計です。', '出る額は、共用口座から直接、またはこの口座から引き落とされるカードで払う契約の額です（契約の登録が少ないと実際より小さくなります）。')),
    sharedAcc
      ? [h('div', { class: 'kpis kpis-3' },
        kpi('入る額', yen(flow.sharedIn).replace('円', ''), '円'),
        kpi('出る額', yen(flow.sharedOut).replace('円', ''), '円'),
        kpi(diff < 0 ? '差（不足）' : '差（余裕）', signedYen(diff).replace('円', ''), '円', diff < 0 ? 'kpi-alert' : '')),
      diff < 0 ? h('p', { class: 'error with-icon' }, icon('alert'), '共用口座から出る固定費が、入る額より多くなっています。') : null]
      : [h('p', {}, '共用口座にする口座を選ぶと、入る額と出る額を比べられます。'), sharedAccountPicker()]);
  return [flowCard, balanceCard, accountTotalsCard(flow, unit)];
}

// ◀ period ▶ and the month / year switch of one tab.

// ---- tab 2: 共用口座の入出金

function extMonthView(ym) {
  return [balanceCard(ym), actualCard(ym)];
}

// Statement lines of one year (loaded on demand, cached like the months).
function yearTransactions(year) {
  if (state.txYear.has(year)) return state.txYear.get(year);
  state.txYear.set(year, null);
  fetchAllPaged('transactions', `date=gte.${year}-01-01&date=lt.${Number(year) + 1}-01-01&order=date.asc`)
    .then((rows) => {
      state.txYear.set(year, rows);
      const { page } = route();
      if (page === 'flow' || page === 'shared' || page === 'report') render();
    })
    .catch((e) => {
      state.txYear.delete(year);
      handleError(e);
    });
  return null;
}

function clearTxCache() {
  state.tx.clear();
  state.txYear.clear();
}

function extYearView(year) {
  const sharedId = sharedAccountId();
  const head = h('h2', { class: 'with-icon' }, icon('database'), `共用口座の明細（${Number(year)}年）`,
    helpButton('年間の明細', '共用口座から見た実際の入出金です（はる・しんとの入出金や○○負担の明細も含みます。振替と対象外は数えません）。', '月を押すとその月の詳細を開きます。'));
  if (!sharedId) return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, '共用口座を設定すると、マネーフォワードの明細を取り込めます。'));
  const txs = yearTransactions(year);
  if (txs === null) return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, '読み込み中…'));
  const contracts = state.data.contracts.filter((c) => contractSourceAccountId(c) === sharedId);
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const rows = months.map((ym) => {
    const lines = txs.filter((t) => t.date.startsWith(ym));
    const f = accountFlows(summarizeMonth(lines, state.members), state.members);
    return { ym, has: lines.length > 0, inflow: f.inTotal, outflow: f.outTotal, planned: contracts.reduce((n, c) => n + plannedInMonth(c, ym), 0) };
  });
  const year1 = summarizeMonth(txs, state.members);
  const yearFlows = accountFlows(year1, state.members);
  const total = (k) => rows.reduce((n, r) => n + r[k], 0);
  const planByContract = new Map(contracts.map((c) => [c.id, months.reduce((n, ym) => n + plannedInMonth(c, ym), 0)]));
  const ids = new Set([...[...planByContract].filter(([, v]) => v > 0).map(([id]) => id), ...year1.byContract.keys()]);
  const contractRows = [...ids].map((id) => find('contracts', id)).filter(Boolean)
    .map((c) => ({ c, plan: planByContract.get(c.id) || 0, actual: year1.byContract.get(c.id) || 0 }))
    .sort((a, b) => b.plan - a.plan || b.actual - a.actual);
  const numCell = (v, has) => h('td', { class: 'num' }, has ? yen(v) : '—');
  return [
    h('section', { class: 'card' }, head,
      txs.length === 0 ? h('p', { class: 'muted' }, 'この年の明細はまだ取り込まれていません。') : null,
      h('div', { class: 'kpis kpis-3' },
        kpi('入金', yen(yearFlows.inTotal).replace('円', ''), '円'),
        kpi('出金', yen(yearFlows.outTotal).replace('円', ''), '円'),
        kpi('固定費（予定）', yen(total('planned')).replace('円', ''), '円')),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table year-table' },
        h('thead', {}, h('tr', {}, h('th', {}, '月'), h('th', { class: 'num' }, '入金'), h('th', { class: 'num' }, '出金'), h('th', { class: 'num' }, '固定費（予定）'))),
        h('tbody', {},
          rows.map((r) => h('tr', {},
            h('th', { scope: 'row' }, h('a', { href: `#/flow/ext/${r.ym}` }, `${Number(r.ym.slice(5))}月`)),
            numCell(r.inflow, r.has), numCell(r.outflow, r.has), h('td', { class: 'num' }, r.planned ? yen(r.planned) : '—'))),
          h('tr', { class: 'total' }, h('th', { scope: 'row' }, '合計'), numCell(total('inflow'), true), numCell(total('outflow'), true), numCell(total('planned'), true))))),
),
    contractRows.length ? h('section', { class: 'card' },
      h('h2', {}, '固定費の予定と実績（年間）'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, h('th', {}, '契約'), h('th', { class: 'num' }, '予定'), h('th', { class: 'num' }, '実績'), h('th', { class: 'num' }, '差'))),
        h('tbody', {}, contractRows.map((r) => h('tr', {},
          h('td', {}, h('a', { href: `#/view/contracts/${r.c.id}` }, r.c.name)),
          h('td', { class: 'num' }, r.plan ? yen(r.plan) : '—'),
          h('td', { class: 'num' }, r.actual ? yen(r.actual) : '—'),
          h('td', { class: 'num' }, r.plan && r.actual ? signedYen(r.actual - r.plan) : '—'))))))) : null,
    year1.byCategory.size ? h('section', { class: 'card' },
      h('h2', {}, '変動費（大項目別・年間）'),
      barChart([...year1.byCategory.entries()].sort((a, b) => b[1] - a[1]), '変動費の大項目別の年間の金額')) : null,
  ];
}

// ---- tab 1: 個人の入金・立替

function memberIntroCard() {
  return h('section', { class: 'card' },
    h('h2', {}, '共用口座への入金'),
    h('p', {}, '共用口座への入金を、人ごとに管理します。各人の負担額は予算（二人の負担額の合計 × 負担率）から決まります。まず今年の予算を作ってください。'),
    isAdmin() ? h('a', { class: 'button primary', href: `#/budget/${thisYM().slice(0, 4)}` }, '予算を作る') : null);
}

// 「立替を記録」: on one's own card (administrators: on every card).
function advanceButton(memberId, ym) {
  const mine = me();
  if (!isAdmin() && !(mine && mine.id === memberId)) return null;
  return h('div', { class: 'button-row equal' },
    h('a', { class: 'button primary', href: `#/shared-entry/new/advance:${memberId}:${ym}` }, '立替を記録'),
    h('a', { class: 'button', href: `#/deposit-report/new/${memberId}` }, '入金を報告'));
}

// A bar of how much of what is due (先月の残り + 今月分) has been paid by 入金 and 立替.
function progressBar(done, due, cls) {
  const pct = due > 0 ? Math.max(0, Math.min(100, Math.round((done / due) * 100))) : 100;
  const fill = h('span', { class: 'progress-fill' });
  fill.style.width = `${pct}%`;
  return h('div', { class: 'progress-wrap' },
    h('div', { class: `progress ${cls || ''}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct, 'aria-label': `支払済 ${pct}%` }, fill),
    h('div', { class: 'progress-caption muted small' }, `払った額 ${yen(done)}／払う額 ${yen(Math.max(0, due))}（${pct}%）`));
}

function memberMonthView(ym) {
  const current = thisYM();
  const members = sharedMembers();
  const { sharedRules: rules, sharedEntries: entries } = state;
  const all = allEntries(); // with the per-category corrections
  if (members.length === 0) return [memberIntroCard(), personalCard()];
  const sts = members.map((m) => ({ m, st: statement(rules, all, m.id, ym) }));
  const cs = sts.map(({ m, st }) => ({ m, st, c: contribution(st) }));

  // per-member cards: 計画 (先月の残り + 今月分 = 払う額), 実績 (入金 + 立替 = 払った額), 残り = 払う額 − 払った額
  const plus = (n) => (n < 0 ? `−${yen(-n)}` : `＋${yen(n)}`);
  const band = (text) => [h('dt', { class: 'band' }, text), h('dd', { class: 'band' })];
  const cards = h('div', { class: 'shared-cards' }, cs.map(({ m, c }) => h('section', { class: `card shared-card ${personClass(m.id)}` },
    h('h3', { class: 'with-icon' }, icon('user'), nick(m)),
    h('dl', { class: 'shared-figures' },
      band('計画（払う額）'),
      h('dt', {}, '先月の残り'), h('dd', { class: 'num' }, signedYen(c.carry)),
      h('dt', {}, '今月分'), h('dd', { class: 'num' }, plus(c.burden)),
      h('dt', { class: 'subtotal' }, '＝ 払う額'), h('dd', { class: 'num subtotal' }, signedYen(c.carry + c.burden)),
      band('実績（払った額）'),
      h('dt', {}, '入金'), h('dd', { class: 'num' }, yen(c.deposit)),
      h('dt', {}, '立替'), h('dd', { class: 'num' }, yen(c.advance)),
      h('dt', { class: 'subtotal' }, '＝ 払った額'), h('dd', { class: 'num subtotal' }, yen(c.done)),
      h('dt', { class: 'total' }, '残り（来月へ）'), h('dd', { class: `num big total${c.remaining > 0 ? ' due' : ''}` }, signedYen(c.remaining))),
    progressBar(c.done, c.carry + c.burden, personClass(m.id)),
    advanceButton(m.id, ym))));

  // 内訳: 先月の残り, 今月分, 合計, 支払い (入金 / 立替（定例）/ 立替（臨時）), 残り
  const labelsOf = (pick) => {
    const out = [];
    for (const { c } of cs) for (const i of pick(c)) if (!out.includes(i.label)) out.push(i.label);
    return out;
  };
  const amountCell = (list, label, sign) => {
    const hits = list.filter((i) => i.label === label);
    return h('td', { class: 'num' }, hits.length ? yen(sign * hits.reduce((n, i) => n + i.amount, 0)) : '—');
  };
  const row = (label, f, cls) => h('tr', { class: cls }, h('th', { scope: 'row' }, label), cs.map((x) => f(x.c)));
  const groupRow = (title) => h('tr', { class: 'group' }, h('th', { scope: 'rowgroup', colspan: String(cs.length + 1) }, title));
  const burdenLabels = labelsOf((c) => c.burdenItems);
  const regularLabels = labelsOf((c) => c.regular);
  const tempLabels = labelsOf((c) => c.temp);
  const table = h('div', { class: 'table-wrap' }, h('table', { class: 'table shared-table' },
    h('thead', {}, h('tr', {}, h('th', {}, ''), cs.map(({ m }) => h('th', { class: `num person-name ${personClass(m.id)}` }, nick(m))))),
    h('tbody', {},
      groupRow('計画（払う額）'),
      row('先月の残り', (c) => h('td', { class: 'num' }, signedYen(c.carry)), 'item'),
      burdenLabels.map((l) => row(`今月分: ${l}`, (c) => amountCell(c.burdenItems, l, 1), 'item')),
      row('＝ 払う額', (c) => h('td', { class: 'num' }, signedYen(c.carry + c.burden)), 'subtotal'),
      groupRow('実績（払った額）'),
      row('入金', (c) => h('td', { class: 'num' }, c.deposit ? yen(c.deposit) : '—'), 'item'),
      regularLabels.map((l) => row(`立替（定例）: ${l}`, (c) => amountCell(c.regular, l, -1), 'item')),
      tempLabels.map((l) => row(`立替（臨時）: ${l}`, (c) => amountCell(c.temp, l, -1), 'item')),
      row('＝ 払った額', (c) => h('td', { class: 'num' }, yen(c.done)), 'subtotal'),
      row('残り（来月へ）', (c) => h('td', { class: 'num' }, signedYen(c.remaining)), 'total'))));

  const monthEntries = entries.filter((e) => e.ym === ym)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'charge' ? -1 : 1) || String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const entryList = monthEntries.length === 0
    ? h('p', { class: 'muted' }, 'この月の立替・入金の記録はありません（定例だけです）。')
    : h('div', { class: 'list' }, monthEntries.map((e) => h('a', { class: 'list-item', href: `#/shared-entry/${e.id}` },
      h('div', { class: 'list-body' },
        h('div', { class: 'list-title' }, personChip(e.member_id), ` ${e.kind === 'deposit' ? '入金' : e.kind === 'adjust' ? `調整：${e.label}` : e.label}`,
          attachmentsOf('entry', e.id).length ? h('span', { class: 'tag tag-attach' }, '添付あり') : null),
        [e.paid_on ? dateText(e.paid_on) : null, e.memo].filter(Boolean).length
          ? h('div', { class: 'muted small' }, [e.paid_on ? dateText(e.paid_on) : null, e.memo].filter(Boolean).join('　')) : null),
      h('span', { class: 'num' }, e.kind === 'deposit' ? yen(e.amount) : signedYen(e.amount)),
      icon('chevron', 'ic ic-sm list-chevron'))));

  // balance over time
  const start = firstYM(rules, entries);
  const end = ym > current ? ym : current;
  const series = members.map((m, i) => {
    const byYM = new Map(history(rules, all, m.id, end).map((r) => [r.ym, r.balance]));
    const points = [];
    for (let x = start; x <= end; x = ymAdd(x, 1)) points.push({ x, y: byYM.get(x) ?? 0 });
    return { label: nick(m), color: personColor(m.id) || `var(--series-${i + 1})`, points };
  });
  const legend = h('div', { class: 'legend' }, series.map((s) => {
    const sw = h('span', { class: 'swatch' });
    sw.style.background = s.color;
    return h('span', {}, sw, `${s.label} ${signedYen(s.points[s.points.length - 1].y)}`);
  }));

  return [
    h('section', { class: 'month-panel', 'aria-label': `${ymLabel(ym)}の入金状況` },
      h('h2', { class: 'with-icon' }, '家計費', helpButton('家計費',
        '「今月分」は、各人がその月に家計に出す額です。共用口座への「入金」か、共通の支払いを自分のお金で払う「立替」で支払います。',
        '立替（定例）は、個人の口座から払っている家賃などの契約から自動で入ります。立替（臨時）は「立替を記録」から入れます。',
        '入金はマネーフォワードの明細から自動で記録します（取り込みは管理者）。振り込んだら「入金を報告」で報告できます。',
        '計画（払う額）＝ 先月の残り ＋ 今月分。実績（払った額）＝ 入金 ＋ 立替。',
        '残り（来月へ）＝ 払う額 − 払った額。マイナスは多く払っている分で、来月に回ります。')),
      cards),
    h('section', { class: 'card' },
      h('h2', { class: 'with-icon' }, `${ymLabel(ym)}の内訳`, helpButton('内訳',
        '今月分は基本の額と、その月の追加分（個人負担の精算・共用口座からの受け取りなど）です。',
        '実績は入金と立替（定例・臨時）です。残り ＝ 払う額 − 払った額。')),
      table,
      h('h3', {}, 'この月の立替・入金など'),
      entryList,
      isAdmin() ? h('div', { class: 'button-row equal' },
        h('a', { class: 'button', href: `#/shared-entry/new/deposit::${ym}` }, '＋ 入金（管理者）'),
        h('a', { class: 'button', href: `#/shared-entry/new/charge::${ym}` }, '＋ 臨時の費目（管理者）')) : null),
    depositReportsCard(ym, sts),
    personalCard(),
    h('section', { class: 'card' },
      h('h2', {}, '残りの推移'),
      lineChart(series, '人ごとの残りの推移'),
      legend),
  ];
}

function memberYearView(year) {
  const members = sharedMembers();
  const rules = state.sharedRules;
  const entries = allEntries(); // with the per-category corrections
  if (members.length === 0) return [memberIntroCard()];
  const cards = members.map((m) => {
    const last12 = year === thisYM().slice(0, 4) ? thisYM() : `${year}-12`; // future months are not shown
    const months = history(rules, entries, m.id, last12).filter((r) => r.ym.startsWith(`${year}-`)).map((r) => r.ym);
    const head = h('h2', { class: `with-icon person-name ${personClass(m.id)}` }, icon('user'), `${nick(m)}（${Number(year)}年）`);
    if (months.length === 0) return h('section', { class: 'card' }, head, h('p', { class: 'muted' }, 'この年の記録はありません。'));
    const rows = months.map((ym) => ({ ym, c: contribution(statement(rules, entries, m.id, ym)) }));
    const total = (k) => rows.reduce((n, r) => n + r.c[k], 0);
    const last = rows[rows.length - 1];
    return h('section', { class: 'card member-year' }, head,
      h('div', { class: 'kpis kpis-3' },
        kpi('家計費の合計', yen(total('burden')).replace('円', ''), '円'),
        kpi('支払済（入金＋立替）', yen(total('done')).replace('円', ''), '円'),
        kpi(last.ym.endsWith('-12') ? '年末の残り' : `${Number(last.ym.slice(5))}月末の残り`, signedYen(last.c.remaining).replace('円', ''), '円', last.c.remaining > 0 ? 'kpi-alert' : '')),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table year-table' },
        h('thead', {}, h('tr', {}, h('th', {}, '月'), h('th', { class: 'num' }, '今月分'), h('th', { class: 'num' }, '入金'), h('th', { class: 'num' }, '立替'), h('th', { class: 'num' }, '残り'))),
        h('tbody', {},
          rows.map(({ ym, c }) => h('tr', {},
            h('th', { scope: 'row' }, h('a', { href: `#/flow/member/${ym}` }, `${Number(ym.slice(5))}月`)),
            h('td', { class: 'num' }, yen(c.burden)),
            h('td', { class: 'num' }, c.deposit ? yen(c.deposit) : '—'),
            h('td', { class: 'num' }, c.advance ? yen(c.advance) : '—'),
            h('td', { class: `num${c.remaining > 0 ? ' due' : ''}` }, signedYen(c.remaining)))),
          h('tr', { class: 'total' }, h('th', { scope: 'row' }, '合計'), h('td', { class: 'num' }, yen(total('burden'))), h('td', { class: 'num' }, yen(total('deposit'))),
            h('td', { class: 'num' }, yen(total('advance'))), h('td', { class: 'num' }, signedYen(last.c.remaining)))))),
      h('p', { class: 'meta' }, `前年からの残り ${signedYen(rows[0].c.carry)}`));
  });
  return cards;
}

// The ratio of the people in a year and its basis: the source of the statistics and the values seen.
// Values that add up to 100 were typed in as a ratio (no statistics yet).
function ratioOf(year) {
  const y = state.budgetYears.find((x) => x.year === Number(year));
  if (!y) return null;
  const ids = budgetMemberIds();
  const pc = percents(y.ratio, ids);
  const survey = surveyYearFor(year);
  const people = ids.map((id) => state.members.find((m) => m.id === id)).filter(Boolean);
  const { items } = lookups(people, year);
  const w = (id) => Number(y.ratio && y.ratio[id]);
  const entered = ids.every((id) => w(id) > 0);
  const fromStats = entered && Math.abs(ids.reduce((n, id) => n + w(id), 0) - 100) > 1e-9;
  const area = (id) => {
    const it = items.find((x) => x.member_id === id);
    return it ? lookupText(survey, it).replace(`${reiwa(survey)} `, '') : '（性別・生まれ年が未設定）';
  };
  const source = `厚生労働省「${reiwa(survey)}賃金構造基本統計調査 結果の概況」第6-1表 雇用形態、性、年齢階級別賃金（正社員・正職員、千円）`;
  const basis = fromStats
    ? [`出典：${source}`, `見た値：${ids.map((id) => `${memberNick(id)} ${area(id)} ${w(id)}千円`).join('・')}`]
    : [`統計の値は未入力です${entered ? `（比率 ${ids.map((id) => w(id)).join(':')} を直接入力）` : ''}。`, `見る値：${source}の ${ids.map((id) => `${memberNick(id)} ${area(id)}`).join('・')}`];
  if (y.ratio_note) basis.push(`メモ：${y.ratio_note}`);
  return {
    text: ids.map((id) => `${memberNick(id)} ${pc.get(id)}%`).join('・'), pc, basis, fromStats,
    // for the table: the source in short, and per person what was looked up and its value
    sourceShort: `${reiwa(survey)}賃金構造基本統計調査 第6-1表（正社員・正職員）`,
    seen: new Map(ids.map((id) => [id, { area: area(id), value: fromStats ? `${w(id)}千円` : '' }])),
    direct: entered && !fromStats ? ids.map((id) => w(id)).join(':') : null,
    note: y.ratio_note || '',
  };
}

function ratioHistoryCard(year) {
  const ids = budgetMemberIds();
  const baseYears = state.sharedRules.filter((r) => !r.contract_id && r.amount > 0 && !r.month_of_year).map((r) => Number(r.start_ym.slice(0, 4)));
  const years = [...new Set([...state.budgetYears.map((y) => y.year), ...baseYears])].sort((a, b) => b - a);
  if (years.length === 0) return null;
  const amountOf = (id, y) => {
    const r = baseRule(state.sharedRules, id, `${y}-12`);
    return r ? r.amount : null;
  };
  // The amounts were not worked out from the ratio when their whole-number ratio differs from it.
  const offRatio = (y, r) => {
    const amounts = Object.fromEntries(ids.map((id) => [id, amountOf(id, y)]));
    if (!r || ids.some((id) => !(amounts[id] > 0))) return false;
    const pc = percents(amounts, ids);
    return ids.some((id) => pc.get(id) !== r.pc.get(id));
  };
  let anyOff = false;
  const personHead = (id, text) => h('th', { class: `num person-name ${personClass(id)}` }, `${memberNick(id)}${text}`);
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, '負担率と負担額の推移', helpButton('負担率と負担額', '各年の負担率と、各人の月の負担額（その年に使った額）です。',
      'Y年の負担率は、Y−2年の賃金構造基本統計調査（結果の概況 第6-1表、正社員・正職員）で、二人それぞれの性別とY年の年齢階級の賃金の比です。', ...RATIO_FORMULA_HELP, '値は負担率の編集画面で入れます。')),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table ratio-table' },
      h('thead', {}, h('tr', {},
        h('th', {}, '年'),
        ids.map((id) => personHead(id, 'の負担額')),
        ids.map((id) => personHead(id, 'の負担率')),
        ids.map((id) => h('th', { class: `person-name ${personClass(id)}` }, `${memberNick(id)}の見た値`)),
        h('th', {}, '出典'),
        h('th', {}, '証跡'))),
      h('tbody', {}, years.map((y) => {
        const r = ratioOf(y);
        const links = evidenceLinks(y);
        const off = offRatio(y, r);
        if (off) anyOff = true;
        return h('tr', { class: String(y) === String(year) ? 'is-current' : '' },
          h('th', { scope: 'row' }, isAdmin() ? h('a', { href: `#/ratio/${y}` }, `${y}年`) : `${y}年`),
          ids.map((id) => {
            const a = amountOf(id, y);
            return h('td', { class: `num${off ? ' warn-text' : ''}` }, a === null ? '—' : `${yen(a)}${off ? ' ※' : ''}`);
          }),
          ids.map((id) => h('td', { class: 'num' }, r ? `${r.pc.get(id)}%` : '—')),
          ids.map((id) => h('td', { class: 'nowrap' }, r ? `${r.seen.get(id).area}${r.seen.get(id).value ? ` ${r.seen.get(id).value}` : ''}` : '—')),
          h('td', { class: `small${r && r.fromStats ? '' : ' warn-text'}` }, !r ? '負担率が未登録' : r.fromStats ? r.sourceShort : r.direct ? `統計の値は未入力（比率 ${r.direct}）` : '統計の値は未入力'),
          h('td', { class: 'small' }, links.length ? links : '—'));
      })))),
    anyOff ? h('p', { class: 'meta warn-text' }, '※ 実際の額（率から計算した額ではない）') : null, // the rows above are built first
    categoryRatioLines(years, ids));
}

// 費目ごとの負担率 of each year, under the table of the ratios.
function categoryRatioLines(years, ids) {
  const lines = [];
  for (const y of years) {
    const row = state.budgetYears.find((x) => x.year === y);
    for (const r of (row && Array.isArray(row.category_ratios) ? row.category_ratios : [])) {
      lines.push(`${y}年 ${categoryRatioName(r)}：${ids.map((id) => `${memberNick(id)} ${r.ratio[id]}%`).join('・')}${r.from ? `（${ymLabel(r.from)}から）` : ''}`);
    }
  }
  if (lines.length === 0) return null;
  return h('div', {}, h('h3', { class: 'small' }, '費目ごとの負担率'), h('ul', { class: 'plain small' }, lines.map((t) => h('li', {}, t))));
}

function accountTotalsCard(flow, unit = '月額') {
  const rows = flow.accounts.filter((n) => n.out > 0);
  if (rows.length === 0) return null;
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('bank'), `口座ごとの引き落とし（${unit}）`),
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, '口座'), h('th', { class: 'num' }, unit))),
      h('tbody', {}, rows.map((n) => {
        const sw = h('span', { class: 'swatch' });
        sw.style.background = n.color;
        return h('tr', {}, h('td', {}, sw, n.href ? h('a', { href: n.href }, n.label) : n.label), h('td', { class: 'num' }, yen(n.out)));
      }))));
}

function sharedMemberSelect(id, value) {
  const ids = new Set(participantIds(state.sharedRules, state.sharedEntries));
  const choices = state.members.filter((m) => m.active || ids.has(m.id) || m.id === value).sort(byName);
  return h('select', { id }, choices.map((m) => h('option', { value: m.id, selected: m.id === value }, nick(m) + (m.active ? '' : '（無効）'))));
}

// 費目 of one-off items: a list kept in the settings (administrators edit it); 「その他」 = free text.
const DEFAULT_EXPENSE_LABELS = ['立替（日用品）', '立替（家電・家具）', '立替（食費）', '管理費', '家賃更新料', '光熱費', '家財保険', '車関係（税金など）'];
const OTHER_LABEL = '__other';

function expenseLabels() {
  const v = state.settings.expense_labels;
  return Array.isArray(v) && v.length ? v : DEFAULT_EXPENSE_LABELS;
}

function labelPicker(field, value) {
  const list = expenseLabels();
  const known = list.includes(value);
  const select = h('select', { id: 'f-label-pick', 'aria-label': field.label },
    value ? null : h('option', { value: '', selected: true }, '（選んでください）'),
    list.map((l) => h('option', { value: l, selected: l === value }, l)),
    h('option', { value: OTHER_LABEL, selected: Boolean(value) && !known }, 'その他（自由入力）'));
  const other = h('input', { type: 'text', id: 'f-label', maxlength: field.max, value: known ? '' : (value || ''), placeholder: '費目を入力', hidden: !(value && !known) });
  select.addEventListener('change', () => {
    other.hidden = select.value !== OTHER_LABEL;
    if (!other.hidden) other.focus();
  });
  const el = h('div', { class: 'field', 'data-key': field.key },
    h('label', { for: 'f-label-pick' }, field.label, field.required ? h('span', { class: 'req' }, ' *') : null),
    select, other, h('p', { class: 'error small field-error' }));
  return { field, el, get: () => (select.value === OTHER_LABEL ? other.value : select.value) };
}

function alertSettingsSection() {
  if (!isAdmin()) return null;
  const who = h('select', { id: 'remind-member' }, h('option', { value: '' }, '（送らない）'),
    state.members.filter((m) => m.active).sort(meFirst).map((m) => h('option', { value: m.id, selected: m.id === state.settings.import_reminder_member }, nick(m))));
  const limit = h('input', { type: 'text', id: 'low-balance', inputmode: 'numeric', value: String(lowBalanceThreshold()) });
  const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    const v = Number(limit.value.replace(/[,，円\s]/g, ''));
    if (!Number.isInteger(v) || v < 0 || v > 100000000) {
      toast('基準額は0円以上の整数で入れてください。', 'error');
      return;
    }
    await saveSetting('low_balance_threshold', v);
    await saveSetting('import_reminder_member', who.value);
    toast('アラートの設定を保存しました。');
    render();
  }) }, '保存');
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, 'アラート', helpButton('アラート', `毎月${5}日から、その月にマネーフォワードの明細または銀行の残高を取り込んでいなければ、取り込む人に毎日通知します。`, '共用口座の残高が基準額を下回ったら、全員に通知します（同じ残高では1回）。')),
    h('div', { class: 'field' }, h('label', { for: 'remind-member' }, '取り込み忘れの通知先'), who),
    h('div', { class: 'field' }, h('label', { for: 'low-balance' }, '残高不足の基準額（円）'), limit),
    h('div', { class: 'actions' }, save));
}

// 大項目 that the 立替 from a contract (paid from a personal account) counts as, in the budget.
function contractCategoryCard(c) {
  const key = `contract:${c.id}`;
  const current = budgetMapping()[key] || '';
  const auto = advanceCategory({ label: c.name, rule: { contract_id: c.id } }, { ...budgetMapping(), [key]: undefined }, state.data.contracts);
  const sel = h('select', { id: 'contract-category', disabled: !isAdmin() }, h('option', { value: '' }, `自動（${auto}）`),
    MF_CATEGORIES.filter((x) => x !== '未分類').map((x) => h('option', { value: x, selected: current === x }, x)));
  const save = isAdmin() ? h('button', { type: 'button', class: 'small', onclick: (ev) => busy(ev.currentTarget, async () => {
    const next = { ...budgetMapping() };
    if (sel.value) next[key] = sel.value;
    else delete next[key];
    await saveSetting('budget_category_of', next);
    toast('大項目を保存しました。');
    render();
  }) }, '保存') : null;
  return h('section', { class: 'card' },
    h('div', { class: 'label-row' }, h('label', { for: 'contract-category' }, '予算での大項目'),
      helpButton('予算での大項目', 'この契約を個人の口座から払った分（立替）を、予算と実績でどの大項目に数えるかです。', '「自動」は契約の種類から決めます。')),
    h('div', { class: 'inline-form' }, sel, save));
}

function expenseLabelsSection() {
  if (!isAdmin()) return null;
  let items = [...expenseLabels()];
  const list = h('ul', { class: 'label-list' });
  const cats = { ...budgetMapping() };
  const catSelect = (l) => {
    const sel = h('select', { 'aria-label': `${l}の大項目`, class: 'label-cat' }, h('option', { value: '' }, '大項目：未設定'),
      MF_CATEGORIES.filter((c) => c !== '未分類').map((c) => h('option', { value: c, selected: cats[l] === c }, c)));
    sel.addEventListener('change', () => {
      if (sel.value) cats[l] = sel.value;
      else delete cats[l];
    });
    return sel;
  };
  const draw = () => list.replaceChildren(...items.map((l, i) => h('li', {},
    h('span', {}, l), catSelect(l),
    h('button', { type: 'button', class: 'small', 'aria-label': `${l}を上へ`, disabled: i === 0, onclick: () => { [items[i - 1], items[i]] = [items[i], items[i - 1]]; draw(); } }, '↑'),
    h('button', { type: 'button', class: 'small', 'aria-label': `${l}を下へ`, disabled: i === items.length - 1, onclick: () => { [items[i + 1], items[i]] = [items[i], items[i + 1]]; draw(); } }, '↓'),
    h('button', { type: 'button', class: 'small danger', 'aria-label': `${l}を削除`, onclick: () => { items.splice(i, 1); draw(); } }, '削除'))));
  const input = h('input', { type: 'text', maxlength: 50, placeholder: '新しい費目', 'aria-label': '新しい費目' });
  const add = h('button', { type: 'button', class: 'small', onclick: () => {
    const v = input.value.trim();
    if (!v || items.includes(v)) return;
    items.push(v);
    input.value = '';
    draw();
  } }, '追加');
  const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    if (items.length === 0) {
      toast('費目を1つ以上入れてください。', 'error');
      return;
    }
    await saveSetting('expense_labels', items);
    await saveSetting('budget_category_of', cats);
    toast('費目を保存しました。');
  }) }, '保存');
  draw();
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, '費目', helpButton('費目', '立替や臨時の費目で選ぶ費目の一覧です。一覧にないものは「その他（自由入力）」で入れられます。',
      '大項目は、予算と実績で立替をどこに数えるかです（明細のマネーフォワードの大項目と同じ分け方）。', '一覧を変えても、これまでの記録の費目名は変わりません。')),
    list, h('div', { class: 'inline-form' }, input, add), h('div', { class: 'actions' }, save));
}

function labelSuggestions(listId) {
  const labels = [...new Set([...state.sharedRules.map((r) => r.label), ...state.sharedEntries.filter((e) => e.kind === 'charge').map((e) => e.label)])].sort();
  return h('datalist', { id: listId }, labels.map((l) => h('option', { value: l })));
}

const SHARED_ENTRY_FIELDS = {
  ym: { key: 'ym', label: '月', type: 'month', required: true, help: '' },
  label: { key: 'label', label: '費目', type: 'text', required: true, max: 50 },
  amount: { key: 'amount', label: '金額（円）', type: 'yen', required: true, max: 100000000, help: 'プラス＝共用口座へ入れる額、マイナス＝個人で払った共通の費用（例: -2662）' },
  deposit: { key: 'amount', label: '入金額（円）', type: 'yen', required: true, min: 1, max: 100000000 },
  memo: { key: 'memo', label: 'メモ', type: 'textarea', max: 2000 },
};

async function reloadShared() {
  [state.sharedRules, state.sharedEntries, state.depositReports, state.attachments] = await Promise.all([
    db.selectAll('shared_rules', 'start_ym.asc'), db.selectAll('shared_entries', 'ym.asc'),
    db.selectAll('deposit_reports', 'paid_on.asc'), db.selectAll('shared_attachments', 'created_at.asc')]);
}

function sharedForm({ title, back, fields, extra, onSave, onDelete }) {
  const summary = h('div', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, '保存');
  const form = h('form', { class: 'card form', novalidate: true, onsubmit: (ev) => {
    ev.preventDefault();
    busy(submit, async () => {
      for (const p of form.querySelectorAll('.field-error')) p.textContent = '';
      summary.textContent = '';
      const errors = [];
      const values = {};
      for (const i of fields) {
        const res = parseField(i.field, i.get());
        if (res.error) errors.push({ key: i.field.key, message: res.error });
        else if (res.value === null && i.field.type === 'month' && i.field.required) errors.push({ key: i.field.key, message: `${i.field.label}を入力してください。` });
        else values[i.field.key] = res.value;
      }
      const more = extra.validate ? extra.validate(values) : [];
      errors.push(...more);
      if (errors.length) {
        for (const e of errors) {
          const box = form.querySelector(`[data-key="${e.key}"] .field-error`);
          if (box) box.textContent = e.message;
        }
        summary.textContent = `入力内容を確認してください（${errors.length}件）。`;
        return;
      }
      await onSave({ ...values, ...extra.values() });
    });
  } },
  summary, extra.before || null, fields.map((i) => i.el), extra.after || null,
  h('div', { class: 'actions' }, h('a', { class: 'button', href: back }, 'キャンセル'), submit));
  const del = onDelete ? h('button', { type: 'button', class: 'danger', onclick: (ev) => busy(ev.currentTarget, onDelete) }, '削除') : null;
  setView(title, pageHead({ title, icon: 'flow', back: { href: back, text: '戻る' } }), form, del ? h('div', { class: 'actions' }, del) : null);
}

// Who may change a record of the shared account ledger (the database enforces the same rule):
// administrators everything; a member only their own one-off items (立替 etc.). Deposits come from the
// statement import.
function canWriteEntry(e) {
  const mine = me();
  return isAdmin() || Boolean(mine && e.kind === 'charge' && e.member_id === mine.id);
}

const ADVANCE_FIELD = { key: 'amount', label: '立て替えた額（円）', type: 'yen', required: true, min: 1, max: 100000000, help: 'プラスで入力します。日付の月の当月分から差し引きます。' };
const PAID_ON_FIELD = { key: 'paid_on', label: '日付', type: 'date', required: true };
const MAX_ATTACHMENTS = 3;
const NOTIFY_DEFAULT_HOUR = 8;

function dateText(d) {
  const [y, m, day] = String(d).split('-').map(Number);
  return `${y}/${m}/${day}`;
}

// kind: 'entry' (one-off item) | 'report' (deposit report) | 'request' (a workflow request, e.g. a payment)
function attachmentsOf(kind, id) {
  if (kind === 'request') return state.wfAttachments.filter((a) => a.request_id === id);
  return state.attachments.filter((a) => (kind === 'entry' ? a.entry_id : a.report_id) === id);
}

// Thumbnails of saved attachments (tap to enlarge); with onRemove, each has a delete button.
function attachmentThumbs(list, onRemove) {
  return h('div', { class: 'photos' }, list.map((p) => {
    const img = h('img', { alt: '添付画像', loading: 'lazy' });
    photoUrl(p.thumb_path).then((url) => { img.src = url; }).catch((e) => console.error(e.detail || e));
    return h('figure', { class: 'photo' },
      h('button', { type: 'button', class: 'photo-open', onclick: () => openPhoto(p), 'aria-label': '画像を拡大' }, img),
      onRemove ? h('button', { type: 'button', class: 'small danger', onclick: (ev) => busy(ev.currentTarget, () => onRemove(p)) }, '削除') : null);
  }));
}

// Picker for up to MAX_ATTACHMENTS images: saved ones (removable at once) + new ones (uploaded on save).
// Returns { el, files: () => [File], firstImage: () => File | saved row | null }.
function attachmentBox(kind, parentId, title, onRead = null) {
  const pending = [];
  const box = h('div', { class: 'field attach-box' });
  const status = h('p', { class: 'muted small', role: 'status' });
  const inputId = `attach-${kind}${parentId ? `-${parentId}` : ''}`;
  const input = h('input', { type: 'file', accept: 'image/*', multiple: true, id: inputId, class: 'visually-hidden' });
  const saved = () => (parentId ? attachmentsOf(kind, parentId) : []);
  const draw = () => {
    const previews = pending.map((file, i) => {
      const url = URL.createObjectURL(file);
      const img = h('img', { alt: '追加する画像', src: url });
      return h('figure', { class: 'photo' }, img,
        h('button', { type: 'button', class: 'small', onclick: () => { pending.splice(i, 1); URL.revokeObjectURL(url); draw(); } }, '外す'));
    });
    box.replaceChildren(...[
      h('div', { class: 'label-row' }, h('span', { class: 'label' }, `${title}（${saved().length + pending.length}/${MAX_ATTACHMENTS}）`),
        helpButton(title, `${MAX_ATTACHMENTS}枚まで。縮小してから保存します。`, 'カード番号の全桁などが写っていないか確認してください。', onRead ? '「画像から読む」で金額・日付などの候補を入れます。保存前に確認してください。' : null)),
      saved().length ? attachmentThumbs(saved(), async (p) => {
        if (!window.confirm('この画像を削除しますか？')) return;
        await removeAttachments([p]);
        draw();
      }) : null,
      previews.length ? h('div', { class: 'photos' }, previews) : null,
      h('div', { class: 'button-row' },
        saved().length + pending.length < MAX_ATTACHMENTS ? h('label', { for: inputId, class: 'button' }, '画像を追加（撮影・選択）') : null,
        onRead && (pending.length || saved().length) ? h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, () => readFirstImage()) }, '画像から読む（OCR）') : null),
      input,
      status].filter(Boolean));
  };
  // OCR of the first image (the one just added, or the first saved one); onRead gets the parsed values
  const readFirstImage = async () => {
    const first = pending[0] || saved()[0];
    if (!first) return;
    status.textContent = '読み取りの準備をしています（初回は数MBを読み込みます）…';
    try {
      const image = first instanceof Blob ? first : await db.downloadPhoto(first.path);
      const text = await recognizeImage(image, (p, label) => { status.textContent = `${label}…${Math.round(p * 100)}%`; });
      status.textContent = onRead(parseOcrText(text, kind === 'entry' ? 'receipt' : 'transfer'));
    } catch (e) {
      console.error(`ocr failed: ${e && e.message}`);
      status.textContent = '画像を読み取れませんでした。手で入力してください。';
    }
  };
  input.addEventListener('change', () => {
    const files = [...input.files];
    input.value = '';
    const room = MAX_ATTACHMENTS - saved().length - pending.length;
    if (files.length > room) toast(`画像は${MAX_ATTACHMENTS}枚までです。`, 'error');
    pending.push(...files.slice(0, Math.max(0, room)));
    draw();
  });
  draw();
  return { el: box, files: () => [...pending], firstImage: () => pending[0] || saved()[0] || null, status };
}

// Put OCR suggestions into the form (the user checks them before saving). Returns the message to show.
function fillFromOcr(form, result, { memo = false } = {}) {
  const set = (id, value) => {
    const el = form.querySelector(`#${id}`);
    if (!el || value === null || value === undefined || value === '') return false;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  };
  const got = [];
  if (set('f-amount', result.amount)) got.push(`金額 ${yen(result.amount)}`);
  if (set('f-paid_on', result.date)) got.push(`日付 ${dateText(result.date)}`);
  if (memo) {
    const text = receiptMemo(result);
    const el = form.querySelector('#f-memo');
    if (text && el) {
      el.value = el.value.trim() ? `${el.value.trim()}\n${text}` : text;
      got.push('店名・品目（メモ）');
    }
  }
  return got.length ? `読み取った値を入れました（${got.join('、')}）。保存する前に確認・修正してください。` : '金額や日付を読み取れませんでした。手で入力してください。';
}

// Compress and upload images for a record; returns how many were saved.
async function uploadAttachments(kind, parentId, files, status) {
  let done = 0;
  for (const file of files) {
    if (status) status.textContent = `画像を保存しています（${done + 1}/${files.length}）…`;
    let compressed;
    try {
      compressed = await compressImage(file);
    } catch (e) {
      console.error(e.message);
      toast(`「${file.name}」は画像として読み込めませんでした（JPEG・PNG などを選んでください。30MB まで）。`, 'error');
      continue;
    }
    const id = crypto.randomUUID();
    const dir = kind === 'entry' ? 'receipts' : kind === 'request' ? 'requests' : 'deposit-reports';
    const path = `${dir}/${parentId}/${id}.jpg`;
    const thumbPath = `${dir}/${parentId}/${id}_thumb.jpg`;
    try {
      await db.uploadPhoto(path, compressed.photo);
      await db.uploadPhoto(thumbPath, compressed.thumb);
      const row = { id, path, thumb_path: thumbPath, bytes: compressed.photo.size + compressed.thumb.size };
      if (kind === 'request') {
        const [saved] = await db.insertRows('workflow_attachments', [{ ...row, request_id: parentId }]);
        state.wfAttachments.push(saved || { ...row, request_id: parentId });
      } else {
        await db.insertRows('shared_attachments', [{ ...row, [kind === 'entry' ? 'entry_id' : 'report_id']: parentId }]);
      }
      done += 1;
    } catch (e) {
      handleError(e);
      db.removePhotos([path, thumbPath]).catch((err) => console.error(err.detail || err));
    }
  }
  return done;
}

async function removeAttachments(list) {
  if (list.length === 0) return;
  for (const p of list) await db.deleteWhere(p.request_id ? 'workflow_attachments' : 'shared_attachments', 'id', p.id);
  await db.removePhotos(list.flatMap((p) => [p.path, p.thumb_path])).catch((e) => console.error(e.detail || e));
  const ids = new Set(list.map((p) => p.id));
  state.attachments = state.attachments.filter((p) => !ids.has(p.id));
  state.wfAttachments = state.wfAttachments.filter((p) => !ids.has(p.id));
}

// preset: "kind:memberId:ym" (kind = advance | charge | deposit).
function renderSharedEntry(id, preset) {
  const isNew = id === 'new';
  const mine = me();
  let e = isNew ? null : state.sharedEntries.find((x) => x.id === id);
  if (!isNew && !e) {
    setView('見つかりません', h('p', {}, 'この記録は見つかりませんでした。'), h('a', { href: '#/flow/member' }, 'お金へ戻る'));
    return;
  }
  let advance;
  if (isNew) {
    const [kind, memberId, ym] = String(preset || '').split(':');
    // members record only their own 立替
    const k = isAdmin() && ['deposit', 'charge'].includes(kind) ? kind : 'advance';
    advance = k === 'advance';
    e = {
      kind: k === 'deposit' ? 'deposit' : 'charge',
      member_id: isAdmin() && memberId ? memberId : mine.id,
      ym: ym && YM_RE.test(ym) ? ym : thisYM(),
      paid_on: advance ? todayJST() : null,
      label: k === 'deposit' ? '入金' : '',
    };
  } else {
    advance = e.kind === 'charge' && (e.amount < 0 || Boolean(e.paid_on)) && !(isAdmin() && !e.paid_on);
  }
  const back = `#/flow/member/${e.ym}`;
  const deposit = e.kind === 'deposit';
  const name = deposit ? '入金' : advance ? '立替' : '臨時の費目';
  const files = deposit ? [] : attachmentsOf('entry', e.id);
  if (!isNew && !canWriteEntry(e)) {
    setView(name, pageHead({ title: `${memberNick(e.member_id)}の${name}`, icon: 'flow', back: { href: back, text: 'お金へ' } }),
      h('section', { class: 'card' },
        h('dl', { class: 'shared-figures' },
          h('dt', {}, '人'), h('dd', {}, memberNick(e.member_id)),
          e.paid_on ? [h('dt', {}, '日付'), h('dd', {}, dateText(e.paid_on))] : [h('dt', {}, '月'), h('dd', {}, ymLabel(e.ym))],
          h('dt', {}, '費目'), h('dd', {}, e.label),
          h('dt', {}, '金額'), h('dd', { class: 'num' }, deposit ? yen(e.amount) : signedYen(e.amount)),
          e.memo ? [h('dt', {}, 'メモ'), h('dd', {}, e.memo)] : null),
        files.length ? attachmentThumbs(files) : null,
        h('p', { class: 'meta with-icon' }, deposit ? '明細から自動で記録' : '本人と管理者だけが変更できます',
          helpButton('変更できる人', deposit ? '入金はマネーフォワードの明細から自動で記録しています。直すときは管理者に連絡してください。' : '自分の記録だけ変更できます。直すときは本人か管理者に連絡してください。'))));
    return;
  }
  const fixedMember = !isAdmin();
  const member = fixedMember ? null : sharedMemberSelect('f-member', e.member_id);
  const memberField = fixedMember
    ? h('p', { class: 'muted' }, `人: ${memberNick(e.member_id)}`)
    : h('div', { class: 'field', 'data-key': 'member_id' }, h('label', { for: 'f-member' }, '人'), member, h('p', { class: 'error small field-error' }));
  const f = SHARED_ENTRY_FIELDS;
  const shown = advance ? { ...e, amount: isNew ? null : -e.amount } : e;
  // 立替 by date; older items (moved from the spreadsheet) keep their month
  const byDate = advance && (isNew || Boolean(e.paid_on));
  const when = byDate ? PAID_ON_FIELD : f.ym;
  const defs = deposit ? [f.ym, f.deposit, f.memo] : [when, f.label, advance ? ADVANCE_FIELD : f.amount, f.memo];
  const fields = defs.map((field) => (field === f.label ? labelPicker(field, shown.label) : { ...fieldInput(field, shown), field }));
  const attach = deposit ? null : attachmentBox('entry', isNew ? null : e.id, '領収書などの画像',
    advance ? (result) => fillFromOcr(view(), result, { memo: true }) : null);
  sharedForm({
    title: isNew ? `${name}を記録` : `${name}を編集`,
    back,
    fields,
    extra: {
      before: memberField,
      after: deposit ? null : attach.el,
      values: () => ({ member_id: fixedMember ? e.member_id : member.value, kind: e.kind, ...(deposit ? { label: '入金' } : {}) }),
    },
    onSave: async (values) => {
      const row = advance ? { ...values, amount: -values.amount } : { ...values };
      if (byDate) row.ym = row.paid_on.slice(0, 7);
      const saved = isNew ? (await db.insertRows('shared_entries', [row]))[0] : await db.updateRow('shared_entries', id, row);
      if (attach && attach.files().length) await uploadAttachments('entry', saved.id, attach.files(), attach.status);
      await reloadShared();
      toast('保存しました。');
      location.hash = `#/flow/member/${row.ym}`;
    },
    onDelete: isNew ? null : async () => {
      if (!window.confirm(`この${name}を削除します。添付した画像も消えます。元に戻せません。よろしいですか？`)) return;
      const fromStatement = await db.selectWhere('transactions', `deposit_entry_id=eq.${encodeURIComponent(id)}&select=id`);
      for (const t of fromStatement) await db.updateRow('transactions', t.id, { deposit_ignored: true });
      await removeAttachments(attachmentsOf('entry', id));
      await db.deleteWhere('shared_entries', 'id', id);
      clearTxCache();
      state.personal = null;
      await reloadShared();
      toast('削除しました。');
      location.hash = back;
    },
  });
}

// ---- deposit reports (入金報告): reference only, the deposit records come from the statement

const REPORT_FIELDS = [
  { key: 'paid_on', label: '振込日', type: 'date', required: true },
  { key: 'amount', label: '入金した額（円）', type: 'yen', required: true, min: 1, max: 100000000 },
  { key: 'memo', label: 'メモ', type: 'textarea', max: 2000 },
];

function canWriteReport(r) {
  const mine = me();
  return isAdmin() || Boolean(mine && r.member_id === mine.id);
}

// #/deposit-report/new/<memberId> or #/deposit-report/<id>
function renderDepositReport(id, memberParam) {
  const isNew = id === 'new';
  const mine = me();
  const r = isNew
    ? { member_id: isAdmin() && memberParam ? memberParam : mine.id, paid_on: todayJST() }
    : state.depositReports.find((x) => x.id === id);
  if (!r) {
    setView('見つかりません', h('p', {}, 'この入金報告は見つかりませんでした。'), h('a', { href: '#/flow/member' }, 'お金へ戻る'));
    return;
  }
  const back = `#/flow/member/${String(r.paid_on).slice(0, 7)}`;
  if (!isNew && !canWriteReport(r)) {
    setView('入金報告', pageHead({ title: `${memberNick(r.member_id)}の入金報告`, icon: 'flow', back: { href: back, text: 'お金へ' } }),
      h('section', { class: 'card' },
        h('dl', { class: 'shared-figures' },
          h('dt', {}, '振込日'), h('dd', {}, dateText(r.paid_on)),
          h('dt', {}, '金額'), h('dd', { class: 'num' }, yen(r.amount)),
          r.memo ? [h('dt', {}, 'メモ'), h('dd', {}, r.memo)] : null),
        attachmentsOf('report', r.id).length ? attachmentThumbs(attachmentsOf('report', r.id)) : null,
        h('p', { class: 'meta' }, '本人と管理者だけが変更できます')));
    return;
  }
  const fixedMember = !isAdmin();
  const member = fixedMember ? null : sharedMemberSelect('f-member', r.member_id);
  const memberField = fixedMember
    ? h('p', { class: 'muted' }, `人: ${memberNick(r.member_id)}`)
    : h('div', { class: 'field', 'data-key': 'member_id' }, h('label', { for: 'f-member' }, '人'), member, h('p', { class: 'error small field-error' }));
  const fields = REPORT_FIELDS.map((field) => ({ ...fieldInput(field, r), field }));
  const attach = attachmentBox('report', isNew ? null : r.id, '振込完了画面などの画像', (result) => fillFromOcr(view(), result));
  sharedForm({
    title: isNew ? '入金を報告' : '入金報告を編集',
    back,
    fields,
    extra: {
      before: memberField,
      after: attach.el,
      values: () => ({ member_id: fixedMember ? r.member_id : member.value }),
    },
    onSave: async (values) => {
      const saved = isNew ? (await db.insertRows('deposit_reports', [values]))[0] : await db.updateRow('deposit_reports', id, values);
      if (attach.files().length) await uploadAttachments('report', saved.id, attach.files(), attach.status);
      await reloadShared();
      await reloadNotices(); // the report becomes an お知らせ for everyone to confirm (made by the database)
      toast(isNew ? '入金を報告しました。全員に確認のお知らせが届きます。' : '保存しました。');
      location.hash = `#/flow/member/${values.paid_on.slice(0, 7)}`;
    },
    onDelete: isNew ? null : async () => {
      if (!window.confirm('この入金報告を削除します。添付した画像も消えます。よろしいですか？')) return;
      await removeAttachments(attachmentsOf('report', id));
      await db.deleteWhere('deposit_reports', 'id', id);
      await reloadShared();
      toast('削除しました。');
      location.hash = back;
    },
  });
}

// Reports of one month next to the deposits recorded from the statement (per member).
function depositReportsCard(ym, sts) {
  const reports = state.depositReports.filter((r) => String(r.paid_on).startsWith(ym));
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, `入金報告（${ymLabel(ym)}）`, helpButton('入金報告',
      '報告は記録として残すだけで、計算には使いません（入金の実績はマネーフォワードの明細から自動で記録します）。',
      '報告は振込日の月で数えます。明細の取り込みが遅れると差が出ます。')),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, '人'), h('th', { class: 'num' }, '報告の合計'), h('th', { class: 'num' }, '明細からの入金'), h('th', { class: 'num' }, '差'))),
      h('tbody', {}, sts.map(({ m, st }) => {
        const reported = reports.filter((r) => r.member_id === m.id).reduce((n, r) => n + r.amount, 0);
        return h('tr', {},
          h('td', {}, personChip(m.id, nick(m))),
          h('td', { class: 'num' }, reported ? yen(reported) : '—'),
          h('td', { class: 'num' }, st.deposit ? yen(st.deposit) : '—'),
          h('td', { class: 'num' }, reported || st.deposit ? signedYen(st.deposit - reported) : '—'));
      })))),
    reports.length ? h('div', { class: 'list' }, reports.map((r) => h('a', { class: 'list-item', href: `#/deposit-report/${r.id}` },
      h('div', { class: 'list-body' },
        h('div', { class: 'list-title' }, personChip(r.member_id), ` ${dateText(r.paid_on)}`,
          attachmentsOf('report', r.id).length ? h('span', { class: 'tag tag-attach' }, '添付あり') : null),
        r.memo ? h('div', { class: 'muted small' }, r.memo) : null),
      h('span', { class: 'num' }, yen(r.amount)),
      icon('chevron', 'ic ic-sm list-chevron')))) : h('p', { class: 'muted' }, 'この月の入金報告はありません。'),
  );
}

function transactionsCSV(rows) {
  const head = ['ID', 'マネーフォワードID', '日付', '内容', '金額（円）', '保有金融機関', '大項目', '中項目', 'メモ', '集計対象', '振替', '契約'];
  return toCSV([head, ...rows.map((t) => [t.id, t.mf_id, t.date, t.description, t.amount, t.institution || '', t.category || '', t.subcategory || '', t.memo || '',
    t.counted ? '1' : '0', t.transfer ? '1' : '0', t.contract_id ? (find('contracts', t.contract_id) || { name: '（削除済み）' }).name : ''])]);
}

function sharedRulesCSV() {
  const head = ['ID', '人', '費目', '金額（円/月）', '開始月', '終了月', '年1回の月', '元の契約', 'メモ'];
  const rows = state.sharedRules.map((r) => [r.id, memberNick(r.member_id), r.label, r.amount, r.start_ym, r.end_ym || '',
    r.month_of_year || '', r.contract_id ? (find('contracts', r.contract_id) || { name: '（削除済み）' }).name : '', r.memo || '']);
  return toCSV([head, ...rows]);
}

function sharedEntriesCSV() {
  const head = ['ID', '月', '日付', '人', '種類', '費目', '金額（円）', 'メモ', '添付'];
  const rows = state.sharedEntries.map((e) => [e.id, e.ym, e.paid_on || '', memberNick(e.member_id), e.kind === 'deposit' ? '入金' : e.kind === 'adjust' ? '調整' : '臨時', e.label, e.amount, e.memo || '', attachmentsOf('entry', e.id).length]);
  return toCSV([head, ...rows]);
}

function depositReportsCSV() {
  const head = ['ID', '振込日', '人', '金額（円）', 'メモ', '添付'];
  return toCSV([head, ...state.depositReports.map((r) => [r.id, r.paid_on, memberNick(r.member_id), r.amount, r.memo || '', attachmentsOf('report', r.id).length])]);
}

// ---------------------------------------------------------------- ledgers / list

// 台帳: every ledger on one page with its records (a digest); a record opens its detail page.
const LEDGER_SHORT = { accounts: '口座', cards: 'カード', contracts: '契約', items: '書類・家電', memberships: '会員' };

function renderLedgers() {
  const sections = LEDGER_ORDER.map((k) => {
    const def = LEDGERS[k];
    const rows = state.data[k];
    const live = rows.filter((r) => r.status !== 'closed').sort(byName);
    const closed = rows.filter((r) => r.status === 'closed').sort(byName);
    const item = (r) => h('a', { class: 'list-item', href: `#/view/${k}/${r.id}` },
      h('div', { class: 'list-body' },
        h('div', { class: 'list-title' }, r.name, r.holder_id ? personChip(r.holder_id) : null),
        h('div', { class: 'meta' }, summaryLine(k, r))),
      icon('chevron', 'ic ic-sm list-chevron'));
    return h('section', { class: 'card ledger-digest', id: `ledger-${k}` },
      h('div', { class: 'card-head' },
        h('h2', { class: 'with-icon' }, ledgerIcon(k, 'icbox-sm'), def.label, h('span', { class: 'count-badge' }, `${live.length}件`)),
        h('div', { class: 'button-row' },
          h('a', { class: 'button small', href: `#/list/${k}` }, '検索'),
          isAdmin() ? h('a', { class: 'button small primary', href: `#/edit/${k}/new` }, '＋ 追加') : null)),
      live.length ? h('div', { class: 'list' }, live.map(item)) : h('p', { class: 'muted' }, 'まだありません。'),
      closed.length ? h('details', {}, h('summary', {}, `解約済み ${closed.length}件`), h('div', { class: 'list' }, closed.map(item))) : null);
  });
  const jump = h('div', { class: 'ledger-jump', role: 'group', 'aria-label': '台帳へ移動' }, LEDGER_ORDER.map((k) => h('button', {
    type: 'button', class: 'small', onclick: () => document.getElementById(`ledger-${k}`).scrollIntoView({ behavior: 'smooth', block: 'start' }),
  }, LEDGER_SHORT[k])));
  setView('台帳', pageHead({ title: '台帳', icon: 'ledgers', sub: jump }), sections);
}

function searchText(record) {
  return Object.values(record).flatMap((v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : x)) : [v]))
    .filter((v) => typeof v === 'string').join(' ').toLowerCase();
}

function summaryLine(ledger, r) {
  return LEDGERS[ledger].summary(r).filter(Boolean).join('・');
}

const BRAND_CLASS = { VISA: 'visa', Mastercard: 'master', JCB: 'jcb', 'American Express': 'amex', 'Diners Club': 'diners' };

// A credit card drawn as a card face (brand color, last 4 digits, expiry).
function cardFace(r) {
  const expiry = collectEvents({ cards: [r] }, todayJST()).find((e) => e.type === 'card_expiry');
  const account = r.debit_account_id ? find('accounts', r.debit_account_id) : null;
  const flag = r.status === 'closed'
    ? h('span', { class: 'cc-flag' }, '解約済み')
    : expiry && expiry.daysLeft >= 0 && expiry.daysLeft <= 30
      ? h('span', { class: 'cc-flag' }, icon('alert', 'ic ic-sm'), `期限まで${expiry.daysLeft}日`)
      : null;
  return h('a', { class: 'cc-wrap', href: `#/view/cards/${r.id}` },
    h('div', { class: `cc cc-${BRAND_CLASS[r.brand] || 'other'}${r.status === 'closed' ? ' cc-closed' : ''}` },
      h('div', { class: 'cc-row' }, h('span', { class: 'cc-name' }, r.name), h('span', { class: 'cc-brand' }, [r.kind, r.brand].filter(Boolean).join(' · '))),
      h('div', { class: 'cc-chip' }),
      h('div', { class: 'cc-digits num' }, `●●●● ●●●● ●●●● ${r.last4 || '●●●●'}`),
      h('div', { class: 'cc-row cc-meta' },
        h('span', {}, r.expiry_ym ? `有効期限 ${r.expiry_ym.slice(5)}/${r.expiry_ym.slice(2, 4)}` : '有効期限 未入力'),
        flag)),
    h('div', { class: 'cc-info' },
      h('span', { class: 'with-icon' }, icon('bank', 'ic ic-sm'), `引き落とし: ${account ? account.name : '未設定'}`),
      h('span', {}, r.annual_fee ? `年会費 ${yen(r.annual_fee)}${r.annual_fee_month ? `（${r.annual_fee_month}月）` : ''}` : r.annual_fee === 0 ? '年会費 無料' : '')));
}

function renderList(ledger) {
  const def = LEDGERS[ledger];
  const q = h('input', { type: 'search', placeholder: '名前・メモ・タグで検索', 'aria-label': '検索' });
  const status = h('select', { 'aria-label': '状態で絞り込み' },
    h('option', { value: 'active' }, '利用中のみ'), h('option', { value: 'all' }, 'すべて'), h('option', { value: 'closed' }, '解約済みのみ'));
  const list = h('div', { class: ledger === 'cards' ? 'cc-list' : 'list' });
  const update = () => {
    const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = state.data[ledger].filter((r) => (status.value === 'all' || (status.value === 'closed') === (r.status === 'closed'))
      && words.every((w) => searchText(r).includes(w)));
    if (rows.length === 0) {
      list.replaceChildren(h('p', { class: 'muted' }, '該当するデータはありません。'));
      return;
    }
    if (ledger === 'cards') {
      list.replaceChildren(...rows.map(cardFace));
      return;
    }
    list.replaceChildren(...rows.map((r) => h('a', { class: 'list-item', href: `#/view/${ledger}/${r.id}` },
      ledgerIcon(ledger, 'icbox-sm'),
      h('div', { class: 'list-body' },
        h('div', { class: 'list-title' }, r.name, r.status === 'closed' ? h('span', { class: 'badge badge-past' }, '解約済み') : null),
        h('div', { class: 'meta' }, summaryLine(ledger, r)),
        r.tags && r.tags.length ? h('div', { class: 'tags' }, r.tags.map((t) => h('span', { class: 'tag' }, t))) : null),
      icon('chevron', 'ic ic-sm list-chevron'))));
  };
  q.addEventListener('input', update);
  status.addEventListener('change', update);
  update();
  setView(def.label,
    pageHead({ title: def.label, icon: ledger, back: { href: '#/ledgers', text: '台帳へ' }, action: isAdmin() ? h('a', { class: 'button primary', href: `#/edit/${ledger}/new` }, '＋ 追加') : null }),
    h('div', { class: 'filters' }, q, status),
    list);
}

// ---------------------------------------------------------------- detail view

function paymentNodes(contract) {
  if (contract.pay_card_id) {
    const card = find('cards', contract.pay_card_id);
    const account = card && card.debit_account_id ? find('accounts', card.debit_account_id) : null;
    return ['カード: ', recordLink('cards', card), account ? ['（引き落とし口座: ', recordLink('accounts', account), '）'] : null];
  }
  if (contract.pay_account_id) return ['口座: ', recordLink('accounts', find('accounts', contract.pay_account_id))];
  return null;
}

function fieldValueNodes(field, r) {
  const v = r[field.key];
  switch (field.type) {
    case 'bool': return v ? 'はい' : 'いいえ';
    case 'ref': return v ? recordLink(field.ref, find(field.ref, v)) : null;
    case 'member': return v ? memberName(v) : null;
    case 'payment': return paymentNodes(r);
    case 'links': return v && v.length ? h('ul', { class: 'links' }, v.map((l) => h('li', {}, extLink(l.url, l.label)))) : null;
    case 'tags': return v && v.length ? h('div', { class: 'tags' }, v.map((t) => h('span', { class: 'tag' }, t))) : null;
    case 'url': return v ? extLink(v) : null;
    case 'accountno': return v ? maskedNumber(v) : r.last4 ? `下4桁 ${r.last4}` : null;
    case 'int': return v === null || v === undefined ? null : field.key.includes('fee') || field.key === 'amount' ? yen(v) : String(v);
    case 'select':
    case 'status': return v ? optionLabel(field, v) : null;
    case 'day': return v ? (v === 31 ? '末日' : `${v}日`) : null;
    case 'monthnum': return v ? `${v}月` : null;
    default: return v === null || v === undefined || v === '' ? null : String(v);
  }
}

const REVEAL_MS = 30000;

// "●●●1234" with a button that shows the full number for 30 seconds.
function maskedNumber(value) {
  const masked = `●●●${value.slice(-4)}`;
  const text = h('span', { class: 'masked' }, masked);
  let timer = null;
  const hide = () => {
    clearTimeout(timer);
    text.textContent = masked;
    button.textContent = '表示';
    button.setAttribute('aria-pressed', 'false');
  };
  const button = h('button', { type: 'button', class: 'small', 'aria-pressed': 'false', onclick: () => {
    if (button.getAttribute('aria-pressed') === 'true') return hide();
    text.textContent = value;
    button.textContent = '隠す';
    button.setAttribute('aria-pressed', 'true');
    timer = setTimeout(hide, REVEAL_MS);
  } }, '表示');
  return h('span', { class: 'masked-wrap' }, text, ' ', button);
}

function relationSection(title, ledger, rows) {
  return h('section', { class: 'card' }, h('h2', {}, title),
    rows.length === 0 ? h('p', { class: 'muted' }, 'ありません。') : h('ul', { class: 'links' }, rows.sort(byName).map((r) => h('li', {}, recordLink(ledger, r), h('span', { class: 'muted small' }, ` ${summaryLine(ledger, r)}`)))));
}

function relations(ledger, r) {
  const d = state.data;
  if (ledger === 'accounts') {
    const cards = d.cards.filter((c) => c.debit_account_id === r.id);
    const cardIds = new Set(cards.map((c) => c.id));
    return [
      relationSection('この口座から引き落とされているカード', 'cards', cards),
      relationSection('この口座から直接支払っている契約', 'contracts', d.contracts.filter((c) => c.pay_account_id === r.id)),
      relationSection('上記カード経由で支払っている契約', 'contracts', d.contracts.filter((c) => cardIds.has(c.pay_card_id))),
    ];
  }
  if (ledger === 'contracts') {
    const prices = sortedHistory(r.price_history);
    return [
      prices.length ? h('section', { class: 'card' }, h('h2', { class: 'with-icon' }, '金額の履歴', helpButton('金額の履歴', '金額を変えるときは「編集」で金額と適用開始月を入れます。', '予定と実績の比較では、その月の金額を使います。')),
        h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, '期間'), h('th', { class: 'num' }, '金額'))),
          h('tbody', {}, prices.slice().reverse().map((p) => h('tr', {}, h('td', {}, periodText(p) + (p.to ? '' : '（今）')), h('td', { class: 'num' }, yen(p.amount)))))),
) : null,
      r.shared_cost ? h('section', { class: 'card' }, h('h2', {}, '共用口座への入金との関係'), h('p', {}, deductionText(r)),
        h('a', { href: '#/flow' }, 'お金の流れ（共用口座）を見る')) : null,
      r.shared_cost ? contractCategoryCard(r) : null,
    ];
  }
  if (ledger === 'cards') {
    return [
      relationSection('このカードで支払っている契約', 'contracts', d.contracts.filter((c) => c.pay_card_id === r.id)),
      relationSection('このカードに紐づくポイントカード・会員情報', 'memberships', d.memberships.filter((m) => m.card_id === r.id)),
    ];
  }
  return [];
}

function referencingCount(ledger, id) {
  const d = state.data;
  if (ledger === 'accounts') return d.cards.filter((c) => c.debit_account_id === id).length + d.contracts.filter((c) => c.pay_account_id === id).length;
  if (ledger === 'cards') return d.contracts.filter((c) => c.pay_card_id === id).length + d.memberships.filter((m) => m.card_id === id).length;
  return 0;
}

async function deleteRecord(ledger, r) {
  const refs = referencingCount(ledger, r.id);
  const photos = state.photos.filter((p) => p.item_id === r.id);
  let msg = `「${r.name}」を削除します。元に戻せません。よろしいですか？`;
  if (refs > 0) msg += `\n\nこのデータは他の${refs}件から参照されています。削除すると、それらの支払方法・紐づけの設定が外れます。解約しただけなら、削除せず状態を「解約済み」にするのがおすすめです。`;
  if (photos.length > 0) msg += `\n\n添付写真${photos.length}枚も削除されます。`;
  if (!window.confirm(msg)) return;
  if (ledger === 'contracts') await syncContractRules({ ...r, deleted: true });
  await db.removePhotos(photos.flatMap((p) => [p.path, p.thumb_path]));
  await db.deleteWhere(ledger, 'id', r.id);
  state.photos = state.photos.filter((p) => p.item_id !== r.id);
  await Promise.all([reloadLedger(ledger), ...(ledger === 'accounts' ? [reloadLedger('cards'), reloadLedger('contracts')] : []),
    ...(ledger === 'cards' ? [reloadLedger('contracts'), reloadLedger('memberships')] : [])]);
  if (ledger === 'accounts' || ledger === 'cards') await syncAllContractRules();
  toast('削除しました。');
  location.hash = `#/list/${ledger}`;
}

function renderView(ledger, id) {
  const def = LEDGERS[ledger];
  const r = find(ledger, id);
  if (!r) {
    setView('見つかりません', h('section', { class: 'card' }, h('p', {}, 'データが見つかりません。削除された可能性があります。'), h('a', { href: `#/list/${ledger}` }, `${def.label}の一覧へ`)));
    return;
  }
  const rows = def.fields.filter((f) => f.key !== 'name').map((f) => [f.label, fieldValueNodes(f, r)]).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0));
  const notifyRows = (def.events || []).map((type) => {
    const custom = notifyDaysText(r, type);
    const text = custom === '' ? `${EVENT_TYPES[type].defaults.join('日前・')}日前（初期設定）` : custom === 'なし' ? '通知しない' : `${custom.split(' ').join('日前・')}日前`;
    return [`通知: ${EVENT_TYPES[type].label}`, text];
  });
  const events = collectEvents({ [ledger]: [r] }, todayJST()).filter((e) => e.daysLeft >= -30);
  const heroes = events.map((e) => deadlineHero(e, r));
  const delBtn = h('button', { type: 'button', class: 'danger', onclick: (ev) => busy(ev.currentTarget, () => deleteRecord(ledger, r)) }, '削除');

  setView(r.name,
    pageHead({ title: r.name, icon: ledger, back: { href: `#/list/${ledger}`, text: `${def.label}の一覧へ` }, action: isAdmin() ? h('a', { class: 'button primary', href: `#/edit/${ledger}/${r.id}` }, '編集') : null }),
    heroes.length ? h('div', { class: 'hero-grid' }, heroes) : null,
    h('section', { class: 'card' }, h('dl', { class: 'fields' }, [...rows, ...notifyRows].map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))),
    def.photos ? photoSection(r) : null,
    relations(ledger, r),
    historySection(ledger, r, def.fields),
    isAdmin() ? h('div', { class: 'actions' }, delBtn) : null);
}

// ---------------------------------------------------------------- change history

const HISTORY_LIMIT = 50;
const EXTRA_LABELS = { pay_card_id: '支払カード', pay_account_id: '支払口座', notify_days: '通知のタイミング', price_history: '金額の履歴' };

function formatTime(iso) {
  return iso ? new Date(iso).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }) : '';
}

function historyValue(field, key, v) {
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) return '（なし）';
  if (key === 'pay_card_id') return (find('cards', v) || { name: '（削除済み）' }).name;
  if (key === 'pay_account_id') return (find('accounts', v) || { name: '（削除済み）' }).name;
  if (key === 'price_history') return sortedHistory(v).map((p) => `${periodText(p)} ${yen(p.amount)}`).join('、') || '（なし）';
  if (key === 'notify_days') {
    const parts = Object.entries(v).map(([t, days]) => `${EVENT_TYPES[t] ? EVENT_TYPES[t].label : t}: ${days.length ? `${days.join('・')}日前` : '通知しない'}`);
    return parts.length ? parts.join('、') : '初期設定';
  }
  if (field) {
    if (field.type === 'bool') return v ? 'はい' : 'いいえ';
    if (field.type === 'ref') return (find(field.ref, v) || { name: '（削除済み）' }).name;
    if (field.type === 'member') return memberName(v);
    if (field.type === 'member-nick') return memberNick(v);
    if (field.type === 'schedule') return Array.isArray(v) ? v.join('・') : String(v);
    if (field.type === 'select' || field.type === 'status') return optionLabel(field, v);
    if (field.type === 'links') return v.map((l) => l.label).join('、');
    if (field.type === 'tags') return v.join(' ');
  }
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

function historyLine(entry, fields) {
  const head = h('div', { class: 'muted small' }, `${formatTime(entry.at)}　${entry.actor_name}`);
  const simple = { insert: '追加しました', delete: '削除しました', photo_insert: '写真を追加しました', photo_delete: '写真を削除しました' };
  if (simple[entry.action]) return h('li', {}, head, h('div', {}, simple[entry.action]));
  const changes = Object.entries(entry.changes || {}).map(([key, pair]) => {
    const [before, after] = Array.isArray(pair) ? pair : [null, null];
    const field = fields.find((f) => f.key === key);
    const label = field ? field.label : EXTRA_LABELS[key] || key;
    return h('div', {}, `${label}: ${historyValue(field, key, before)} → ${historyValue(field, key, after)}`);
  });
  return h('li', {}, head, changes.length ? changes : h('div', {}, '変更しました'));
}

// Who created / last changed the record, and its change history (newest first).
function historySection(table, record, fields) {
  const box = h('div', {}, h('p', { class: 'muted' }, '読み込み中…'));
  const who = (id) => (id ? memberNick(id) : '—');
  const stamps = [
    record.created_at ? `作成: ${who(record.created_by)}（${formatTime(record.created_at)}）` : null,
    record.updated_at ? `最終更新: ${who(record.updated_by)}（${formatTime(record.updated_at)}）` : null,
  ].filter(Boolean);
  db.selectWhere('audit_log', `table_name=eq.${table}&record_id=eq.${encodeURIComponent(record.id)}&order=at.desc&limit=${HISTORY_LIMIT}`)
    .then((rows) => {
      box.replaceChildren(rows.length === 0
        ? h('p', { class: 'muted' }, '履歴はまだありません。')
        : h('ul', { class: 'history' }, rows.map((e) => historyLine(e, fields))));
    })
    .catch((e) => {
      console.error(e.detail || e);
      box.replaceChildren(h('p', { class: 'error' }, '変更履歴を読み込めませんでした。'));
    });
  return h('section', { class: 'card' }, h('h2', { class: 'with-icon' }, '変更履歴', helpButton('変更履歴', `新しい順に最大${HISTORY_LIMIT}件を表示します。`, '口座番号は伏せ字で記録しています。')),
    stamps.length ? h('div', { class: 'muted small stamps' }, stamps.map((t) => h('div', {}, t))) : null,
    box,
  );
}

// ---------------------------------------------------------------- photos

async function photoUrl(path) {
  if (!photoUrls.has(path)) photoUrls.set(path, URL.createObjectURL(await db.downloadPhoto(path)));
  return photoUrls.get(path);
}

function openPhoto(photo) {
  const img = h('img', { alt: '写真', class: 'viewer-img' });
  const close = () => overlay.remove();
  const overlay = h('div', { class: 'viewer', role: 'dialog', 'aria-label': '写真', onclick: close },
    h('button', { type: 'button', class: 'viewer-close', onclick: close }, '閉じる'), img);
  document.body.append(overlay);
  photoUrl(photo.path).then((url) => { img.src = url; }).catch((e) => { close(); handleError(e); });
}

function photoSection(item) {
  const grid = h('div', { class: 'photos' });
  const status = h('p', { class: 'muted small', role: 'status' });
  const input = h('input', { type: 'file', accept: 'image/*', multiple: true, id: 'photo-input', class: 'visually-hidden' });

  const draw = () => {
    const photos = state.photos.filter((p) => p.item_id === item.id);
    grid.replaceChildren(...(photos.length === 0 ? [h('p', { class: 'muted' }, '写真はまだありません。')] : photos.map((p) => {
      const img = h('img', { alt: '添付写真', loading: 'lazy' });
      photoUrl(p.thumb_path).then((url) => { img.src = url; }).catch((e) => console.error(e.detail || e));
      return h('figure', { class: 'photo' },
        h('button', { type: 'button', class: 'photo-open', onclick: () => openPhoto(p), 'aria-label': '写真を拡大' }, img),
        !isAdmin() ? null : h('button', { type: 'button', class: 'small danger', onclick: (ev) => busy(ev.currentTarget, async () => {
          if (!window.confirm('この写真を削除しますか？')) return;
          await db.removePhotos([p.path, p.thumb_path]);
          await db.deleteWhere('item_photos', 'id', p.id);
          state.photos = state.photos.filter((x) => x.id !== p.id);
          draw();
        }) }, '削除'));
    })));
  };

  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = '';
    const current = state.photos.filter((p) => p.item_id === item.id).length;
    if (current + files.length > MAX_PHOTOS_PER_ITEM) {
      toast(`写真は1件につき${MAX_PHOTOS_PER_ITEM}枚までです。`, 'error');
      return;
    }
    let done = 0;
    for (const file of files) {
      status.textContent = `写真を保存しています（${done + 1}/${files.length}）…`;
      let compressed;
      try {
        compressed = await compressImage(file);
      } catch (e) {
        console.error(e.message);
        toast(`「${file.name}」は画像として読み込めませんでした（JPEG・PNG などを選んでください。30MB まで）。`, 'error');
        continue;
      }
      const id = crypto.randomUUID();
      const path = `${item.id}/${id}.jpg`;
      const thumbPath = `${item.id}/${id}_thumb.jpg`;
      try {
        await db.uploadPhoto(path, compressed.photo);
        await db.uploadPhoto(thumbPath, compressed.thumb);
        const [row] = await db.insertRows('item_photos', [{ id, item_id: item.id, path, thumb_path: thumbPath, bytes: compressed.photo.size + compressed.thumb.size }]);
        state.photos.push(row);
        done += 1;
      } catch (e) {
        handleError(e);
        db.removePhotos([path, thumbPath]).catch((err) => console.error(err.detail || err));
      }
    }
    status.textContent = done > 0 ? `${done}枚の写真を保存しました。` : '';
    draw();
  });

  draw();
  return h('section', { class: 'card' },
    h('h2', {}, '写真（保証書・レシート）'),
    h('p', { class: 'notice-text small' }, '⚠ カード番号の全桁・暗証番号などが写り込んでいないか確認してから追加してください。'),
    grid,
    isAdmin() ? [h('label', { for: 'photo-input', class: 'button' }, '写真を追加（撮影・選択）'), input] : null,
    status);
}

// ---------------------------------------------------------------- edit form

function fieldInput(field, r, ledger) {
  const id = `f-${field.key}`;
  const v = r ? r[field.key] : undefined;
  const wrap = (input, getter, help) => ({
    el: h('div', { class: 'field', 'data-key': field.key },
      field.type === 'bool' ? null : h('div', { class: 'label-row' }, h('label', { for: id }, field.label, field.required ? h('span', { class: 'req' }, ' *') : null), help ? helpButton(field.label, help) : null),
      input,
      h('p', { class: 'error small field-error' })),
    get: getter,
  });
  switch (field.type) {
    case 'textarea': {
      const el = h('textarea', { id, rows: 4, maxlength: field.max, value: v || '' });
      return wrap(el, () => el.value);
    }
    case 'select':
    case 'status': {
      const el = h('select', { id },
        field.type === 'status' ? null : h('option', { value: '' }, '（未選択）'),
        optionPairs(field).map(([val, label]) => h('option', { value: val, selected: val === (v ?? (field.type === 'status' ? 'active' : '')) }, label)));
      return wrap(el, () => el.value);
    }
    case 'bool': {
      const el = h('input', { type: 'checkbox', id, checked: Boolean(v) });
      return { el: h('div', { class: 'field checkbox' }, el, h('label', { for: id }, field.label)), get: () => el.checked };
    }
    case 'ref': {
      const rows = [...state.data[field.ref]].sort(byName);
      const el = h('select', { id }, h('option', { value: '' }, '（なし）'),
        rows.map((x) => h('option', { value: x.id, selected: x.id === v }, (field.ref === 'accounts' ? accountLabel(x) : x.name) + (x.status === 'closed' ? '（解約済み）' : ''))));
      return wrap(el, () => el.value || null);
    }
    case 'payment': {
      const cur = r && r.pay_card_id ? `card:${r.pay_card_id}` : r && r.pay_account_id ? `account:${r.pay_account_id}` : '';
      const el = h('select', { id }, h('option', { value: '' }, '（未設定・現金など）'),
        h('optgroup', { label: 'カード' }, [...state.data.cards].sort(byName).map((c) => h('option', { value: `card:${c.id}`, selected: cur === `card:${c.id}` }, c.name))),
        h('optgroup', { label: '口座（直接引き落とし）' }, [...state.data.accounts].sort(byName).map((a) => h('option', { value: `account:${a.id}`, selected: cur === `account:${a.id}` }, accountLabel(a)))));
      return wrap(el, () => el.value);
    }
    case 'links': {
      const rowsBox = h('div', { class: 'link-rows' });
      const addRow = (l = { label: '', url: '' }) => {
        const row = h('div', { class: 'link-row' },
          h('input', { type: 'text', placeholder: '名前（例: ログイン）', value: l.label, 'aria-label': 'リンクの名前', maxlength: 50 }),
          h('input', { type: 'url', placeholder: 'https://', value: l.url, 'aria-label': 'URL', inputmode: 'url' }),
          h('button', { type: 'button', class: 'small', onclick: () => row.remove(), 'aria-label': 'このリンクを削除' }, '×'));
        rowsBox.append(row);
      };
      (v && v.length ? v : [{ label: '', url: '' }]).forEach(addRow);
      const add = h('button', { type: 'button', class: 'small', onclick: () => addRow() }, '＋ リンクを追加');
      return {
        el: h('div', { class: 'field', 'data-key': field.key }, h('span', { class: 'label' }, field.label), rowsBox, add, h('p', { class: 'error small field-error' })),
        get: () => [...rowsBox.children].map((row) => { const [a, b] = row.querySelectorAll('input'); return { label: a.value, url: b.value }; }),
      };
    }
    case 'tags': {
      const el = h('input', { type: 'text', id, value: (v || []).join(' '), placeholder: field.placeholder });
      return wrap(el, () => el.value);
    }
    case 'month': {
      const el = h('input', { type: 'month', id, value: v || '' });
      return wrap(el, () => el.value, field.help !== undefined ? field.help : 'カード券面の「MM/YY」の年月を入力します。');
    }
    case 'date': {
      const el = h('input', { type: 'date', id, value: v || '' });
      return wrap(el, () => el.value);
    }
    case 'int':
    case 'day':
    case 'monthnum': {
      const el = h('input', { type: 'text', inputmode: 'numeric', id, value: v ?? '', placeholder: field.placeholder });
      const help = field.type === 'day' ? '1〜31（31は末日）' : field.type === 'monthnum' ? '1〜12' : null;
      return wrap(el, () => el.value, help);
    }
    case 'member': {
      const choices = [...state.members].filter((m) => m.active || m.id === v).sort(byName);
      const el = h('select', { id }, h('option', { value: '' }, '（未設定）'),
        choices.map((m) => h('option', { value: m.id, selected: m.id === v }, `${m.name}${m.nickname ? `（${m.nickname}）` : ''}${m.active ? '' : '（無効）'}`)),
        v && !memberById(v) ? h('option', { value: v, selected: true }, '（削除済み）') : null);
      return wrap(el, () => el.value || null, '設定画面の「ユーザー」に登録した人から選びます。');
    }
    case 'yen': {
      const el = h('input', { type: 'text', id, value: v ?? '', maxlength: 14, autocomplete: 'off' });
      return wrap(el, () => el.value, field.help);
    }
    case 'accountno': {
      const el = h('input', { type: 'text', inputmode: 'numeric', id, value: v || '', maxlength: 20, autocomplete: 'off' });
      return wrap(el, () => el.value, '数字のみ（4〜14桁）。詳細画面では伏せ字で表示します。');
    }
    case 'code': {
      const el = h('input', { type: 'text', inputmode: 'numeric', id, value: v || '', maxlength: field.digits, autocomplete: 'off' });
      return wrap(el, () => el.value, `数字${field.digits}桁（先頭の0も入力します。足りない桁は0で補います）`);
    }
    case 'last4': {
      const el = h('input', { type: 'text', inputmode: 'numeric', id, value: v || '', maxlength: 4, pattern: '[0-9]{4}', autocomplete: 'off' });
      return wrap(el, () => el.value, '下4桁だけを入力します（全桁は保存しません）。');
    }
    default: {
      const type = field.type === 'email' ? 'email' : field.type === 'url' ? 'url' : 'text';
      const el = h('input', { type, id, value: v || '', maxlength: field.max, placeholder: field.placeholder, required: field.required });
      return wrap(el, () => el.value);
    }
  }
}

function notifyInput(type, r) {
  const id = `n-${type}`;
  const el = h('input', { type: 'text', id, value: notifyDaysText(r, type), placeholder: `空欄で初期設定（${EVENT_TYPES[type].defaults.join(' ')}）` });
  return {
    type,
    el: h('div', { class: 'field', 'data-key': `notify_${type}` },
      h('div', { class: 'label-row' }, h('label', { for: id }, `通知: ${EVENT_TYPES[type].label}（何日前）`), helpButton('通知のタイミング', '例: 「30 7」で30日前と7日前。「なし」で通知しない。空欄は初期設定。')), el,
      h('p', { class: 'error small field-error' })),
    get: () => el.value,
  };
}

// Converts raw form/CSV values into a DB row. Returns { values, errors: [{ key, message }] }.
function buildValues(def, raw, notifyRaw) {
  const values = {};
  const errors = [];
  for (const field of def.fields) {
    const input = raw[field.key];
    if (input === undefined) continue;
    if (field.type === 'links') {
      const res = validateLinks(input);
      if (res.error) errors.push({ key: field.key, message: res.error });
      else values.links = res.value;
    } else if (field.type === 'tags') {
      const res = parseTags(input);
      if (res.error) errors.push({ key: field.key, message: res.error });
      else values.tags = res.value;
    } else if (field.type === 'ref' || field.type === 'member') {
      values[field.key] = input || null;
    } else if (field.type === 'payment') {
      const [kind, id] = String(input || '').split(':');
      values.pay_card_id = kind === 'card' ? id : null;
      values.pay_account_id = kind === 'account' ? id : null;
    } else {
      const res = parseField(field, input);
      if (res.error) errors.push({ key: field.key, message: res.error });
      else values[field.key] = res.value;
    }
  }
  if (notifyRaw) {
    const notify = {};
    for (const [type, text] of Object.entries(notifyRaw)) {
      const res = parseNotifyDays(text, type);
      if (res.error) errors.push({ key: `notify_${type}`, message: res.error });
      else if (res.value !== undefined) notify[type] = res.value;
    }
    values.notify_days = notify;
  }
  // Accounts keep last4 in sync with the full number (used in lists and summaries).
  if (def.key === 'accounts' && 'account_no' in values) values.last4 = values.account_no ? values.account_no.slice(-4) : null;
  return { values, errors };
}

function cardNumberSuspects(values) {
  return Object.values(values).some((v) => (typeof v === 'string' && findCardNumberLike(v))
    || (Array.isArray(v) && v.some((x) => typeof x === 'string' && findCardNumberLike(x))));
}

// 台帳 and 家事 are changed by administrators only (2026-11-04); others see them.
function adminOnlyView(title, back) {
  setView(title, pageHead({ title, icon: 'settings', back }), h('section', { class: 'card' }, h('p', {}, '追加・変更・削除は管理者だけができます。')));
}

function renderEdit(ledger, id) {
  const def = LEDGERS[ledger];
  if (!isAdmin()) {
    adminOnlyView(`${def.label}の編集`, { href: id === 'new' ? `#/list/${ledger}` : `#/view/${ledger}/${id}`, text: '戻る' });
    return;
  }
  const isNew = id === 'new';
  const r = isNew ? null : find(ledger, id);
  if (!isNew && !r) {
    renderView(ledger, id);
    return;
  }
  const inputs = def.fields.map((f) => ({ field: f, ...fieldInput(f, r, ledger) }));
  const notifyInputs = (def.events || []).map((t) => notifyInput(t, r));
  // contracts: what "共通の費用" means for this contract, and taking over an existing manual rule
  let adopt = null;
  let priceFrom = null;
  if (ledger === 'contracts') {
    const shared = inputs.find((i) => i.field.key === 'shared_cost');
    const preview = h('p', { class: 'deduction small', 'aria-live': 'polite' });
    const candidates = !isAdmin() ? [] : isNew || !state.sharedRules.some((x) => x.contract_id === r.id) ? adoptableRules() : [];
    adopt = candidates.length ? h('select', { id: 'f-adopt' }, h('option', { value: '' }, '（引き継がない・今月から差し引く）'),
      candidates.map((x) => h('option', { value: x.id }, `${memberNick(x.member_id)}：${x.label} ${signedYen(x.amount)}（${ruleSchedule(x)}）`))) : null;
    const adoptBox = adopt ? h('div', { class: 'field', 'data-key': 'adopt' }, h('div', { class: 'label-row' }, h('label', { for: 'f-adopt' }, 'これまでの立替の記録を引き継ぐ'), helpButton('これまでの立替の記録を引き継ぐ', '同じ支払いを立替としてすでに記録していた場合に選びます。過去の月の記録をそのまま引き継ぎ、二重に差し引きません。')), adopt) : null;
    const update = () => {
      const raw = Object.fromEntries(inputs.map((i) => [i.field.key, i.get()]));
      const v = { ...(r || {}), ...buildValues(def, raw, null).values, name: raw.name || '（名前未入力）' };
      preview.textContent = v.shared_cost ? deductionText(v) : '';
      preview.hidden = !v.shared_cost;
      if (adoptBox) adoptBox.hidden = !v.shared_cost;
    };
    // the form is built from inputs[].el later, so wrap the checkbox with its explanation here
    shared.el = h('div', { class: 'shared-cost-box' },
      h('div', { class: 'label-row' }, shared.el, helpButton('共通の費用', '個人の口座から払っている家の費用なら印を付けます。', 'その人が共用口座へ入れる額（当月分）から自動で差し引きます。')),
      preview, adoptBox);
    // amount by period: when the amount of an existing contract changes, ask from which month
    if (!isNew && r.amount !== null && r.amount !== undefined) {
      const amountInput = inputs.find((i) => i.field.key === 'amount');
      priceFrom = h('input', { type: 'month', id: 'f-price-from', value: thisYM() });
      const box = h('div', { class: 'field', 'data-key': 'price_from', hidden: true },
        h('div', { class: 'label-row' }, h('label', { for: 'f-price-from' }, '新しい金額の適用開始月'), helpButton('新しい金額の適用開始月', `今の金額（${yen(r.amount)}）はその前の月までになり、金額の履歴に残ります。過去の月の予定額は変わりません。`)), priceFrom,
        h('p', { class: 'error small field-error' }));
      const toggle = () => { box.hidden = String(amountInput.get()).replace(/[,円\s]/g, '') === String(r.amount); };
      amountInput.el.addEventListener('input', toggle);
      amountInput.el = h('div', {}, amountInput.el, box);
    }
    setTimeout(update, 0);
    for (const i of inputs) i.el.addEventListener('input', update);
    for (const i of inputs) i.el.addEventListener('change', update);
  }
  const summary = h('div', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, '保存');

  const form = h('form', {
    class: 'card form',
    novalidate: true,
    onsubmit: (ev) => {
      ev.preventDefault();
      busy(submit, async () => {
        for (const p of form.querySelectorAll('.field-error')) p.textContent = '';
        summary.textContent = '';
        const raw = Object.fromEntries(inputs.map((i) => [i.field.key, i.get()]));
        const notifyRaw = Object.fromEntries(notifyInputs.map((n) => [n.type, n.get()]));
        const { values, errors } = buildValues(def, raw, notifyInputs.length ? notifyRaw : null);
        if (errors.length) {
          for (const e of errors) {
            const box = form.querySelector(`[data-key="${e.key}"] .field-error`);
            if (box) box.textContent = e.message;
          }
          summary.textContent = `入力内容を確認してください（${errors.length}件）。`;
          summary.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        let ruleFrom = thisYM();
        if (priceFrom && values.amount !== null && values.amount !== r.amount) {
          const from = priceFrom.value;
          if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(from)) {
            form.querySelector('[data-key="price_from"] .field-error').textContent = '適用開始月を選んでください。';
            summary.textContent = '入力内容を確認してください（1件）。';
            return;
          }
          values.price_history = applyPriceChange(r.price_history, r.amount, values.amount, from);
          ruleFrom = from;
        }
        if (cardNumberSuspects(values) && !window.confirm('カード番号の全桁と思われる数字が含まれています。カード番号・暗証番号は保存しない方針です。このまま保存しますか？')) return;
        const saved = isNew ? (await db.insertRows(ledger, [values]))[0] : await db.updateRow(ledger, id, values);
        await reloadLedger(ledger);
        if (ledger === 'contracts') await syncContractRules(saved, adopt && !adopt.closest('[hidden]') ? adopt.value || null : null, ruleFrom);
        if (ledger === 'contracts' && (values.match_keywords || null) !== ((r && r.match_keywords) || null)) await relinkUnlinked();
        if (ledger === 'contracts') clearTxCache();
        if (ledger === 'accounts' || ledger === 'cards') await syncAllContractRules();
        toast('保存しました。');
        location.hash = `#/view/${ledger}/${saved.id}`;
      });
    },
  },
  summary,
  inputs.map((i) => i.el),
  notifyInputs.length ? h('fieldset', {}, h('legend', {}, '通知のタイミング'), notifyInputs.map((n) => n.el)) : null,
  h('div', { class: 'actions' },
    h('a', { class: 'button', href: isNew ? `#/list/${ledger}` : `#/view/${ledger}/${id}` }, 'キャンセル'),
    submit));

  setView(isNew ? `${def.label}を追加` : `${r.name}を編集`,
    pageHead({ title: isNew ? `${def.label}を追加` : `${r.name}を編集`, icon: ledger, back: { href: isNew ? `#/list/${ledger}` : `#/view/${ledger}/${r.id}`, text: '戻る' } }), form);
}

// ---------------------------------------------------------------- CSV

function csvColumns(ledger) {
  const def = LEDGERS[ledger];
  const cols = [{ header: 'ID', kind: 'id' }];
  for (const f of def.fields) {
    if (f.type === 'payment') {
      cols.push({ header: '支払カード', kind: 'payref', ref: 'cards', key: 'pay_card_id' });
      cols.push({ header: '支払口座', kind: 'payref', ref: 'accounts', key: 'pay_account_id' });
    } else {
      cols.push({ header: f.label, kind: 'field', field: f });
    }
  }
  for (const t of def.events || []) cols.push({ header: `通知:${EVENT_TYPES[t].label}（何日前）`, kind: 'notify', type: t });
  return cols;
}

function csvCell(col, r) {
  if (col.kind === 'id') return r.id;
  if (col.kind === 'payref') return r[col.key] ? (find(col.ref, r[col.key]) || {}).name || '' : '';
  if (col.kind === 'notify') return notifyDaysText(r, col.type);
  const f = col.field;
  const v = r[f.key];
  if (v === null || v === undefined) return '';
  if (f.type === 'bool') return v ? 'はい' : 'いいえ';
  if (f.type === 'ref') return (find(f.ref, v) || {}).name || '';
  if (f.type === 'member') return (memberById(v) || {}).name || '';
  if (f.type === 'links') return linksCell(v);
  if (f.type === 'tags') return v.join(' ');
  if (f.type === 'select' || f.type === 'status') return optionLabel(f, v);
  return String(v);
}

function ledgerCSV(ledger, includeRows = true) {
  const cols = csvColumns(ledger);
  const rows = includeRows ? [...state.data[ledger]].sort(byName).map((r) => cols.map((c) => csvCell(c, r))) : [];
  return toCSV([cols.map((c) => c.header), ...rows]);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveByName(ledger, name, label) {
  const hits = state.data[ledger].filter((x) => x.name === name);
  if (hits.length === 1) return { value: hits[0].id };
  if (hits.length === 0) return { error: `${label}「${name}」が${LEDGERS[ledger].label}台帳に見つかりません（先に${LEDGERS[ledger].label}を取り込んでください）。` };
  return { error: `${label}「${name}」と同じ名前が${LEDGERS[ledger].label}台帳に複数あるため特定できません。` };
}

// Returns { rows, errors, inserts, updates, suspects }
function prepareImport(ledger, text) {
  const def = LEDGERS[ledger];
  const table = parseCSV(text);
  const cols = csvColumns(ledger);
  const aliases = def.csvAliases || {};
  const normalize = (row) => row.map((x) => aliases[x.trim()] || x.trim());
  // The header may follow a title row (e.g. "口座マスタ"): use the first of the top 5 rows that has the name column.
  const headerAt = table.slice(0, 5).findIndex((row) => normalize(row).includes(def.fields[0].label));
  if (headerAt < 0) return { errors: [`見出しに「${def.fields[0].label}」がありません。${def.label}のテンプレートを使ってください。`] };
  const body = table.slice(headerAt + 1);
  if (body.length === 0) return { errors: ['データの行がありません（見出しの次の行からデータです）。'] };
  if (body.length > MAX_IMPORT_ROWS) return { errors: [`一度に取り込めるのは${MAX_IMPORT_ROWS}行までです。`] };
  const header = normalize(table[headerAt]);
  const dup = header.filter((x, i) => x && header.indexOf(x) !== i);
  if (dup.length) return { errors: [`見出し「${[...new Set(dup)].join('」「')}」が重複しています（別名を含む）。どちらか一方にしてください。`] };
  const index = new Map(header.map((x, i) => [x, i]));
  const unknown = header.filter((x) => x && !cols.some((c) => c.header === x));
  const errors = unknown.length ? [`認識できない見出しは無視します: ${unknown.join('、')}`] : [];
  const fatal = [];
  const rows = [];
  let inserts = 0;
  let updates = 0;
  let suspects = 0;
  const existing = new Set(state.data[ledger].map((r) => r.id));
  const usedIds = new Set();

  body.forEach((line, i) => {
    const rowNo = headerAt + i + 2;
    const cell = (h2) => (index.has(h2) ? unescapeFormula(line[index.get(h2)] ?? '') : undefined);
    const raw = {};
    const notifyRaw = {};
    let hasNotify = false;
    const rowErrors = [];
    let id = null;
    for (const c of cols) {
      const v = cell(c.header);
      if (v === undefined) continue;
      if (c.kind === 'id') {
        if (v.trim() && !UUID_RE.test(v.trim())) rowErrors.push('IDの形式が正しくありません（新しく追加する行は空欄にします）。');
        else id = v.trim() || null;
      } else if (c.kind === 'payref') {
        if (v.trim()) {
          const res = resolveByName(c.ref, v.trim(), c.header);
          if (res.error) rowErrors.push(res.error);
          else raw.payment = `${c.ref === 'cards' ? 'card' : 'account'}:${res.value}`;
        }
      } else if (c.kind === 'notify') {
        notifyRaw[c.type] = v;
        hasNotify = true;
      } else {
        const f = c.field;
        if (f.type === 'ref') {
          if (v.trim()) {
            const res = resolveByName(f.ref, v.trim(), f.label);
            if (res.error) rowErrors.push(res.error);
            else raw[f.key] = res.value;
          } else raw[f.key] = null;
        } else if (f.type === 'member') {
          if (v.trim()) {
            const hit = state.members.find((m) => m.name === v.trim()) || state.members.find((m) => m.nickname === v.trim());
            if (hit) raw[f.key] = hit.id;
            else rowErrors.push(`${f.label}「${v.trim()}」がユーザーマスターにありません。設定画面の「ユーザー」に先に登録してください。`);
          } else raw[f.key] = null;
        } else if (f.type === 'links') {
          const res = parseLinksCell(v);
          if (res.error) rowErrors.push(res.error);
          else raw.links = res.value;
        } else raw[f.key] = v;
      }
    }
    if (cell('支払カード')?.trim() && cell('支払口座')?.trim()) rowErrors.push('支払カードと支払口座はどちらか一方だけを入力してください。');
    if (ledger === 'contracts' && raw.payment === undefined && (index.has('支払カード') || index.has('支払口座'))) raw.payment = '';
    const { values, errors: fieldErrors } = buildValues(def, raw, hasNotify ? notifyRaw : null);
    rowErrors.push(...fieldErrors.map((e) => e.message));
    if (id && usedIds.has(id)) rowErrors.push('同じIDの行が複数あります。');
    if (rowErrors.length) {
      fatal.push(...rowErrors.map((m) => `${rowNo}行目: ${m}`));
      return;
    }
    if (cardNumberSuspects(values)) suspects += 1;
    const finalId = id || crypto.randomUUID();
    usedIds.add(finalId);
    if (existing.has(finalId)) updates += 1;
    else inserts += 1;
    rows.push({ id: finalId, ...values });
  });
  return { rows, errors: [...fatal, ...errors], fatal: fatal.length > 0, inserts, updates, suspects };
}

// Rows of one upsert must have the same keys: fill missing ones from the existing row or defaults.
function uniformRows(ledger, rows) {
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return rows.map((r) => {
    const base = find(ledger, r.id) || {};
    const out = {};
    for (const k of keys) {
      if (k in r) out[k] = r[k];
      else if (k in base) out[k] = base[k];
      else if (k === 'links') out[k] = [];
      else if (k === 'tags') out[k] = [];
      else if (k === 'notify_days') out[k] = {};
      else if (k === 'status') out[k] = 'active';
      else if (['mf_linked', 'family_card', 'etc_card', 'auto_renew'].includes(k)) out[k] = false;
      else out[k] = null;
    }
    return out;
  });
}

function importSection() {
  const ledgerSel = h('select', { id: 'import-ledger' }, LEDGER_ORDER.map((k) => h('option', { value: k }, LEDGERS[k].label)));
  const file = h('input', { type: 'file', id: 'import-file', accept: '.csv,text/csv' });
  const result = h('div', { class: 'import-result' });
  const run = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    result.replaceChildren();
    const f = file.files[0];
    if (!f) {
      toast('CSVファイルを選んでください。', 'error');
      return;
    }
    if (f.size > MAX_IMPORT_BYTES) {
      toast('ファイルが大きすぎます（5MBまで）。', 'error');
      return;
    }
    const ledger = ledgerSel.value;
    let prep;
    try {
      prep = prepareImport(ledger, decodeCSVBytes(await f.arrayBuffer()));
    } catch (e) {
      console.error(e.message);
      toast('CSVファイルを読み込めませんでした。形式を確認してください。', 'error');
      return;
    }
    if (prep.errors.length) {
      result.append(h('ul', { class: 'error small' }, prep.errors.slice(0, 30).map((m) => h('li', {}, m)),
        prep.errors.length > 30 ? h('li', {}, `ほか${prep.errors.length - 30}件`) : null));
    }
    if (prep.fatal || !prep.rows || prep.rows.length === 0) {
      if (prep.fatal) result.prepend(h('p', { class: 'error' }, 'エラーがあるため取り込みませんでした。修正してからもう一度お試しください。'));
      return;
    }
    let msg = `${LEDGERS[ledger].label}: 追加 ${prep.inserts}件、更新 ${prep.updates}件を取り込みます。よろしいですか？`;
    if (prep.suspects) msg += `\n\n⚠ ${prep.suspects}行にカード番号の全桁と思われる数字が含まれています。`;
    if (!window.confirm(msg)) return;
    for (let i = 0; i < prep.rows.length; i += 200) await db.upsertRows(ledger, uniformRows(ledger, prep.rows.slice(i, i + 200)));
    await reloadLedger(ledger);
    file.value = '';
    result.prepend(h('p', { role: 'status' }, `取り込みました（追加 ${prep.inserts}件、更新 ${prep.updates}件）。`));
    toast('取り込みが完了しました。');
  }) }, '取り込む');

  return h('section', { class: 'card' },
    h('h2', {}, 'CSV の取り込み・書き出し'),
    h('h3', { class: 'with-icon' }, 'テンプレート', helpButton('テンプレート', '見出し行だけのCSVです。Excel などで2行目から入力して保存し、「取り込み」で読み込みます。')),
    h('div', { class: 'button-row' }, LEDGER_ORDER.map((k) => h('button', { type: 'button', class: 'small', onclick: () => download(`テンプレート_${LEDGERS[k].csvName}.csv`, ledgerCSV(k, false), 'text/csv') }, LEDGERS[k].label))),
    isAdmin() ? [h('h3', { class: 'with-icon' }, '取り込み', helpButton('CSV の取り込み',
      '順番: 口座 → カード → 契約・固定費／ポイントカード・会員情報（引き落とし口座などは名前で結びつけるため）。',
      'ID が空欄の行は追加、書き出したCSVの ID が入った行はその内容で更新します。',
      'はい/いいえ、日付は 2026-01-31、年月は 2027-05、リンクは1行に「名前|URL」、タグは空白区切り。',
      'エラーが1件でもあると何も取り込みません。',
      '口座は、口座マスタの見出し（摘要・支店名・預金科目・口座番号・口座名義）のままでも取り込めます。表題の行が上にあっても構いません。')),
    h('label', { for: 'import-ledger' }, '取り込む台帳'), ledgerSel,
    h('label', { for: 'import-file' }, 'CSVファイル（UTF-8 または Excel の CSV）'), file,
    h('div', { class: 'actions' }, run),
    result] : null,
    h('h3', {}, '書き出し'),
    h('div', { class: 'button-row' }, LEDGER_ORDER.map((k) => h('button', { type: 'button', class: 'small', onclick: () => download(`${LEDGERS[k].csvName}_${todayJST()}.csv`, ledgerCSV(k), 'text/csv') }, LEDGERS[k].label))));
}

// ---------------------------------------------------------------- backup

async function fullBackup(status) {
  await loadAll();
  const files = LEDGER_ORDER.map((k) => ({ name: `${LEDGERS[k].csvName}.csv`, data: ledgerCSV(k) }));
  files.push({ name: '家事.csv', data: choresCSV() });
  files.push({ name: '共用口座_明細（マネーフォワード）.csv', data: transactionsCSV(await fetchAllPaged('transactions', 'order=date.asc')) });
  files.push({ name: '共用口座_負担額と定例の立替.csv', data: sharedRulesCSV() }, { name: '共用口座_臨時の費目と入金.csv', data: sharedEntriesCSV() });
  const photoRows = [['写真ID', '品名', '品ID', 'ファイル', '登録日時']];
  let i = 0;
  for (const p of state.photos) {
    i += 1;
    status.textContent = `写真を取得しています（${i}/${state.photos.length}）…`;
    const blob = await db.downloadPhoto(p.path);
    const name = `photos/${p.item_id}/${p.id}.jpg`;
    files.push({ name, data: new Uint8Array(await blob.arrayBuffer()) });
    photoRows.push([p.id, (find('items', p.item_id) || {}).name || '', p.item_id, name, p.created_at]);
  }
  files.push({ name: '写真一覧.csv', data: toCSV(photoRows) });
  files.push({ name: '共用口座_入金報告.csv', data: depositReportsCSV() });
  const attachRows = [['画像ID', '種類', '記録ID', 'ファイル', '登録日時']];
  let j = 0;
  for (const a of state.attachments) {
    j += 1;
    status.textContent = `添付画像を取得しています（${j}/${state.attachments.length}）…`;
    const blob = await db.downloadPhoto(a.path);
    const name = `attachments/${a.id}.jpg`;
    files.push({ name, data: new Uint8Array(await blob.arrayBuffer()) });
    attachRows.push([a.id, a.entry_id ? '立替など' : '入金報告', a.entry_id || a.report_id, name, a.created_at]);
  }
  for (const a of state.wfAttachments) {
    j += 1;
    status.textContent = `添付画像を取得しています（${j}/${state.attachments.length + state.wfAttachments.length}）…`;
    const blob = await db.downloadPhoto(a.path);
    const name = `attachments/${a.id}.jpg`;
    files.push({ name, data: new Uint8Array(await blob.arrayBuffer()) });
    attachRows.push([a.id, '申請書の添付（個人間の支払いなど）', a.request_id, name, a.created_at]);
  }
  files.push({ name: '添付画像一覧.csv', data: toCSV(attachRows) });
  status.textContent = 'ZIPファイルを作成しています…';
  const zip = createZip(files);
  download(`HouseHub_バックアップ_${todayJST()}.zip`, new Blob([zip], { type: 'application/zip' }));
  await saveSetting('last_backup_at', new Date().toISOString());
  status.textContent = `バックアップを書き出しました（写真${state.photos.length}枚・添付画像${state.attachments.length + state.wfAttachments.length}枚を含む）。`;
}

// アプリの更新: the version this device runs (APP_VERSION, the same as the service worker's cache name) and a button that drops
// the saved files and loads the newest version. Sign-in and notifications stay as they are.
const APP_VERSION = 'v80'; // = CACHE in sw.js (checked by tests/unit/version.test.mjs)

function appUpdateSection() {
  const version = h('span', { class: 'num' }, APP_VERSION);
  const button = h('button', { type: 'button', id: 'app-update', onclick: (ev) => busy(ev.currentTarget, async () => {
    if (!confirm('最新のアプリを読み込み直します。入力中の内容は消えます。よろしいですか？')) return;
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
      if ('caches' in window) await Promise.all((await caches.keys()).filter((k) => k.startsWith('homehub-')).map((k) => caches.delete(k)));
    } catch (e) {
      console.error('app update failed', e);
    }
    location.reload();
  }) }, '最新のアプリに更新');
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('refresh'), 'アプリの更新', helpButton('アプリの更新', '端末に保存されたアプリのファイルを消して、最新版を読み込み直します。', '新しい機能が出ないときに押してください。ログインや通知の設定はそのままです。')),
    h('p', {}, '今のバージョン：', version),
    h('div', { class: 'actions' }, button));
}

function backupSection() {
  const status = h('p', { class: 'small', role: 'status' });
  const last = state.settings.last_backup_at;
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, 'バックアップ', helpButton('バックアップ', '全台帳のCSVと写真・添付画像を1つのZIPファイルにまとめてダウンロードします。', `Supabase の無料プランには自動バックアップが無いため、月1回程度の実行をおすすめします（${BACKUP_REMIND_DAYS}日たつとホーム画面でお知らせします）。`, '写真が多い場合はPCでの実行をおすすめします。')),
    h('p', {}, `最後のバックアップ: ${last ? new Date(last).toLocaleString('ja-JP') : 'まだありません'}`),
    h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, () => fullBackup(status).catch((e) => { status.textContent = ''; throw e; })) }, '全データを書き出す（ZIP）'),
    status);
}

// ---------------------------------------------------------------- usage

function meter(label, used, limit) {
  const ratio = Math.min(1, used / limit);
  const pct = Math.round((used / limit) * 1000) / 10;
  const level = ratio >= 0.9 ? 'critical' : ratio >= 0.7 ? 'warning' : 'ok';
  const word = level === 'critical' ? '⚠ 上限間近' : level === 'warning' ? '⚠ 注意' : '';
  const fill = h('div', { class: 'meter-fill' });
  fill.style.width = `${Math.max(ratio * 100, used > 0 ? 1 : 0)}%`; // CSSOM, allowed by the CSP (no inline style attribute)
  return h('div', { class: 'meter-wrap' },
    h('div', { class: 'meter-head' }, h('span', {}, label), h('span', { class: 'muted small' }, `${formatBytes(used)} / ${formatBytes(limit)}（${pct}%）${word ? ` ${word}` : ''}`)),
    h('div', { class: `meter meter-${level}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': limit, 'aria-valuenow': used, 'aria-label': `${label} ${pct}%` }, fill));
}

function usageSection() {
  const box = h('div', {}, h('p', { class: 'muted' }, '読み込み中…'));
  db.rpc('usage_stats').then((u) => {
    box.replaceChildren(
      meter('データベース', Number(u.db_bytes), FREE_DB_BYTES),
      meter(`写真（${u.photo_count}枚）`, Number(u.storage_bytes), FREE_STORAGE_BYTES),
    );
  }).catch((e) => {
    console.error(e.detail || e);
    box.replaceChildren(h('p', { class: 'error' }, '使用量を取得できませんでした。'));
  });
  return h('section', { class: 'card' }, h('h2', {}, '使用量'), box);
}

// ---------------------------------------------------------------- notifications settings

function defaultDeviceLabel() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad/i.test(ua)) return 'iPhone/iPad';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Mac/i.test(ua)) return 'Mac';
  return 'この端末';
}

function notifySection() {
  const body = h('div');
  const hourBox = h('div', { class: 'field' });
  const drawHour = () => {
    const myHour = Number.isInteger(me().notify_hour) ? me().notify_hour : NOTIFY_DEFAULT_HOUR;
    const hourSel = h('select', { id: 'notify-hour' }, Array.from({ length: 24 }, (_, i) => h('option', { value: String(i), selected: i === myHour }, `${i}時`)));
    hourSel.addEventListener('change', () => busy(hourSel, async () => {
      const v = Number(hourSel.value);
      await db.rpc('set_my_notify_hour', { p_hour: v });
      me().notify_hour = v;
      toast(`通知の時刻を${v}時にしました。`);
      drawHour();
    }));
    hourBox.replaceChildren(h('div', { class: 'label-row' }, h('label', { for: 'notify-hour' }, '通知の時刻（自分の端末すべて）'),
      helpButton('通知の時刻', '期限・今日の家事・共用口座への入金のお知らせを、毎日この時刻ごろに送ります（日本時間）。', '自動実行の混み具合で、数十分遅れることがあります。')), hourSel);
  };
  const draw = async () => {
    const key = state.settings.vapid_public_key;
    const nodes = [];
    if (!push.pushSupported()) {
      nodes.push(h('p', { class: 'error' }, 'この端末・ブラウザは通知に対応していません。Android は Chrome でホーム画面に追加してから開いてください。'));
    } else if (!key && !isAdmin()) {
      nodes.push(h('p', {}, '管理者が通知の鍵を作成するまで、通知は設定できません。'));
    } else if (!key) {
      nodes.push(h('p', {}, '通知の鍵がまだありません。最初に1回だけ作成します。'));
      nodes.push(h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, () => createKeys(false)) }, '通知の鍵を作成'));
    } else {
      let st;
      try {
        st = await push.deviceStatus(key, me().id);
      } catch (e) {
        console.error(`push status check failed: ${e.message}`);
        st = { status: (await push.currentSubscription()) ? 'ok' : 'none' };
      }
      const sub = st.status === 'ok';
      const label = h('input', { type: 'text', id: 'device-label', value: defaultDeviceLabel(), maxlength: 100 });
      const myHour = Number.isInteger(me().notify_hour) ? me().notify_hour : NOTIFY_DEFAULT_HOUR;
      if (st.status === 'broken') {
        nodes.push(h('p', { class: 'error' }, st.reason === 'other'
          ? 'この端末は、別の人のアカウントで通知を受け取る設定になっています。登録し直すと、このアカウント（あなた）に届くようになります。'
          : '通知の登録が切れています（通知の鍵が作り直されたなど）。下のボタンで登録し直してください。'));
      } else {
        nodes.push(h('p', {}, sub ? `✓ この端末は通知を受け取ります（毎日${myHour}時ごろ）。` : 'この端末は通知を受け取っていません。'));
      }
      if (Notification.permission === 'denied') nodes.push(h('p', { class: 'error small' }, '通知がブラウザでブロックされています。ブラウザのサイト設定で通知を許可してください。'));
      if (!sub) {
        nodes.push(h('label', { for: 'device-label' }, '端末の名前'), label);
        nodes.push(h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
          const res = await push.subscribe(key, label.value.trim().slice(0, 100), me().id);
          if (res === 'denied') toast('通知が許可されませんでした。', 'error');
          else toast('この端末で通知を受け取る設定をしました。');
          draw();
        }) }, st.status === 'broken' ? '通知を登録し直す' : 'この端末で通知を受け取る'));
      } else {
        nodes.push(h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => { await push.unsubscribe(); toast('この端末の通知を止めました。'); draw(); }) }, 'この端末の通知を止める'));
      }
      nodes.push(h('details', {}, h('summary', {}, '通知の鍵を作り直す'),
        h('p', { class: 'small' }, '鍵が漏れた・Supabase に登録した秘密の値を無くした場合のみ使います。作り直すと、すべての端末で通知の設定をやり直す必要があります。'),
        h('button', { type: 'button', class: 'danger small', onclick: (ev) => busy(ev.currentTarget, () => createKeys(true)) }, '作り直す')));
    }
    body.replaceChildren(...nodes);
  };

  const createKeys = async (regenerate) => {
    if (regenerate && !window.confirm('通知の鍵を作り直します。すべての端末で通知の設定をやり直す必要があります。よろしいですか？')) return;
    const keys = await push.generateVapidKeys();
    if (regenerate) {
      await push.unsubscribe().catch((e) => console.error(e.detail || e));
      await db.deleteAll('push_subscriptions');
    }
    await saveSetting('vapid_public_key', keys.publicKey);
    const box = h('textarea', { readonly: true, rows: 2, class: 'secret', value: keys.privateKey, 'aria-label': '秘密の値' });
    body.replaceChildren(
      h('p', {}, '✓ 鍵を作成しました。下の「秘密の値」を Supabase に登録してください。この値は二度と表示されません。'),
      h('ol', { class: 'small' },
        h('li', {}, 'Supabase の管理画面 → Edge Functions → Secrets を開く'),
        h('li', {}, 'Name に VAPID_PRIVATE_KEY、Value に下の値を貼り付けて保存（同じ名前があれば上書き）'),
        h('li', {}, '登録できたらこの画面を再読み込みし、「この端末で通知を受け取る」を押す')),
      box,
      h('button', { type: 'button', onclick: async () => {
        try {
          await navigator.clipboard.writeText(keys.privateKey);
          toast('コピーしました。');
        } catch {
          box.select();
          toast('コピーできませんでした。値を長押しして選択・コピーしてください。', 'error');
        }
      } }, 'コピー'),
      h('p', { class: 'notice-text small' }, '⚠ 秘密の値は他人に見せない・チャットやメールに貼らない'));
  };

  drawHour();
  draw().catch(handleError);
  return h('section', { class: 'card' }, h('h2', {}, '通知'), hourBox, body);
}

function membersSection() {
  const rows = [...state.members].sort(byName);
  return h('section', { class: 'card' },
    h('div', { class: 'title-row' }, h('h2', {}, 'ユーザー'),
      isAdmin() ? h('a', { class: 'button small primary', href: '#/member/new' }, '＋ ユーザーを追加') : null),
    h('ul', { class: 'member-list' }, rows.map((m) => h('li', {},
      h('a', { href: `#/member/${m.id}` }, nick(m)),
      m.nickname ? h('span', { class: 'muted small' }, `（${m.name}）`) : null,
      h('span', { class: 'muted small' }, ` ${optionLabel(ROLE_FIELD, m.role)}・${m.email ? 'ログインあり' : 'ログインなし'}${m.active ? '' : '・無効'}`)))),
  );
}

// Problems with keeping at least one active administrator who can log in (checked again by the database).
function lastAdminProblem(member, values) {
  if (!member || member.role !== 'admin' || !member.active || !member.email) return null;
  const stays = values && values.role === 'admin' && values.active && values.email;
  if (stays || activeAdminsWithLogin(member.id).length > 0) return null;
  return '管理者が1人もいなくなるため、この変更はできません。先に別の人を管理者にしてください。';
}

function renderMember(id) {
  const isNew = id === 'new';
  const m = isNew ? null : memberById(id);
  if ((!isNew && !m) || (isNew && !isAdmin())) {
    location.hash = '#/settings/users';
    return;
  }
  const back = (title) => pageHead({ title, icon: 'settings', back: { href: '#/settings/users', text: '設定へ' } });
  if (!isAdmin()) {
    const rows = MEMBER_DEF.fields.filter((f) => f.key !== 'name').map((f) => [f.label, fieldValueNodes(f, m) ?? '（なし）']);
    setView(m.name, back(m.name),
      h('section', { class: 'card' }, h('dl', { class: 'fields' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))),
      h('p', { class: 'meta' }, '管理者だけが変更できます'),
      historySection('members', m, MEMBER_DEF.fields));
    return;
  }
  const inputs = MEMBER_DEF.fields.map((f) => ({ field: f, ...fieldInput(f, m || { role: 'member', active: true }) }));
  const summary = h('div', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, '保存');
  const form = h('form', {
    class: 'card form',
    novalidate: true,
    onsubmit: (ev) => {
      ev.preventDefault();
      busy(submit, async () => {
        for (const p of form.querySelectorAll('.field-error')) p.textContent = '';
        summary.textContent = '';
        const raw = Object.fromEntries(inputs.map((i) => [i.field.key, i.get()]));
        const { values, errors } = buildValues(MEMBER_DEF, raw, null);
        if (values.email) values.email = values.email.toLowerCase();
        const problem = errors.length ? null : lastAdminProblem(m, values);
        if (errors.length || problem) {
          for (const e of errors) {
            const box = form.querySelector(`[data-key="${e.key}"] .field-error`);
            if (box) box.textContent = e.message;
          }
          summary.textContent = problem || `入力内容を確認してください（${errors.length}件）。`;
          return;
        }
        if (isNew) await db.insertRows('members', [values]);
        else await db.updateRow('members', id, values);
        state.members = await db.selectAll('members');
        toast('ユーザーを保存しました。');
        location.hash = '#/settings/users';
      });
    },
  },
  summary,
  inputs.map((i) => i.el),
  h('div', { class: 'actions' }, h('a', { class: 'button', href: '#/settings/users' }, 'キャンセル'), submit));

  const del = isNew ? null : h('button', { type: 'button', class: 'danger', onclick: (ev) => busy(ev.currentTarget, async () => {
    const problem = lastAdminProblem(m, null);
    if (problem) {
      toast(problem, 'error');
      return;
    }
    if (state.sharedRules.some((r) => r.member_id === m.id) || state.sharedEntries.some((e) => e.member_id === m.id)) {
      toast('共用口座の記録があるため削除できません。使わなくなった人は「有効」を外してください。', 'error');
      return;
    }
    const used = LEDGER_ORDER.reduce((n, k) => n + state.data[k].filter((r) => r.holder_id === m.id).length, 0);
    let msg = `「${m.name}」を削除します。元に戻せません。よろしいですか？`;
    if (used > 0) msg += `\n\n${used}件のデータの名義人に設定されています。削除すると名義人が空になります。使わなくなった人は、削除せず「有効」を外すのがおすすめです。`;
    if (!window.confirm(msg)) return;
    await db.deleteWhere('members', 'id', m.id);
    state.members = await db.selectAll('members');
    await Promise.all(LEDGER_ORDER.map((k) => reloadLedger(k)));
    toast('ユーザーを削除しました。');
    location.hash = '#/settings/users';
  }) }, '削除');

  setView(isNew ? 'ユーザーを追加' : `${m.name}を編集`, back(isNew ? 'ユーザーを追加' : `${m.name}を編集`), form,
    m ? historySection('members', m, MEMBER_DEF.fields) : null,
    del ? h('div', { class: 'actions' }, del) : null);
}

function shortcutSection() {
  if (!isAdmin()) return null;
  const field = { key: 'links', label: 'ホーム画面のショートカット', type: 'links' };
  const input = fieldInput(field, { links: state.settings.shortcuts || DEFAULT_SHORTCUTS });
  const save = h('button', { type: 'button', class: 'primary', onclick: (ev) => busy(ev.currentTarget, async () => {
    const res = validateLinks(input.get());
    const err = input.el.querySelector('.field-error');
    err.textContent = res.error || '';
    if (res.error) return;
    await saveSetting('shortcuts', res.value);
    toast('ショートカットを保存しました。');
  }) }, '保存');
  return h('section', { class: 'card' }, h('h2', { class: 'with-icon' }, 'ショートカット', helpButton('ショートカット', '口座・カードの台帳の「関連リンク」は自動で表示されます。ここではそれ以外のリンクを設定します。')), input.el,
    h('div', { class: 'actions' }, save));
}

function accountSection() {
  return h('section', { class: 'card' }, h('h2', { class: 'with-icon' }, 'アカウント', helpButton('端末をなくしたとき', '「このアカウントのすべての端末からログアウト」を押してから、パスワードを変更してください。')),
    h('p', {}, `ログイン中: ${nick(me())}（${optionLabel(ROLE_FIELD, me().role)}）`),
    h('p', { class: 'muted small' }, db.currentEmail() || ''),
    h('div', { class: 'button-row' },
      h('button', { type: 'button', onclick: (ev) => busy(ev.currentTarget, async () => { await db.signOut('local'); resetState(); render(); }) }, 'ログアウト'),
      h('button', { type: 'button', class: 'danger', onclick: (ev) => busy(ev.currentTarget, async () => {
        if (!window.confirm('このアカウント（自分）がログインしているすべての端末からログアウトします。他の人のログインは切れません。端末をなくしたときに使います。よろしいですか？')) return;
        await db.signOut('global');
        resetState();
        render();
      }) }, 'このアカウントのすべての端末からログアウト')),
    h('div', { class: 'button-row' }, h('a', { class: 'button', href: '#/password' }, 'パスワードを変更')),
  );
}

function sharedAccountSection() {
  if (!isAdmin()) return null;
  const acc = sharedAccountId() ? find('accounts', sharedAccountId()) : null;
  return h('section', { class: 'card' }, h('h2', { class: 'with-icon' }, '共用口座', helpButton('共用口座', '個人からの入金を受け、共通の費用を払う口座です。お金のページで使います。')),
    h('p', {}, `今の設定: ${acc ? accountLabel(acc) : '未設定'}`),
    sharedAccountPicker());
}

const SETTINGS_TABS = { account: 'アカウント', users: 'ユーザー', data: 'データ', other: 'その他' };

function renderSettings(tabParam) {
  // その他 (shared account, shortcuts) is for administrators only
  const keys = Object.keys(SETTINGS_TABS).filter((k) => k !== 'other' || isAdmin());
  const tab = keys.includes(tabParam) ? tabParam : (keys.includes(state.settingsTab) ? state.settingsTab : 'account');
  state.settingsTab = tab;
  const tabs = keys.map((key) => ({ key, label: SETTINGS_TABS[key], href: `#/settings/${key}` }));
  const content = {
    account: () => [accountSection(), notifySection()],
    users: () => [membersSection()],
    data: () => [appUpdateSection(), backupSection(), importSection(), usageSection()],
    other: () => [sharedAccountSection(), alertSettingsSection(), expenseLabelsSection(), shortcutSection()],
  }[tab]();
  setView('設定', pageHead({ title: '設定', icon: 'settings', tabs, tab }), ...content);
}

// ---------------------------------------------------------------- chores (plan, workload, today)

const CYCLE_FIELD = { key: 'cycle', label: 'サイクル', type: 'select', required: true, options: Object.entries(CYCLES).map(([k, v]) => [k, v.label]) };
const CHORE_FIELDS = [
  { key: 'name', label: 'タスク名', type: 'text', required: true, max: 200 },
  { key: 'category', label: 'カテゴリ', type: 'select', options: CATEGORIES },
  { key: 'chore_group', label: 'グループ', type: 'select', options: GROUPS },
  CYCLE_FIELD,
  { key: 'schedule', label: 'やる日', type: 'schedule' },
  { key: 'times', label: '回数（サイクルあたり）', type: 'decimal', min: 0.1, max: 1000 },
  { key: 'minutes', label: '1回の時間（分）', type: 'decimal', min: 0, max: 10000 },
  { key: 'adjust', label: '調整係数', type: 'decimal', min: 0.1, max: 5, help: '大変さの重み（標準 1.0。今の表では 0.8〜1.1）。' },
  { key: 'points_override', label: '1回の価値（円・随時のみ）', type: 'decimal', min: 0, max: 1000000 },
  { key: 'assignee', label: '担当', type: 'assignee' },
  { key: 'status', label: '状態', type: 'status', options: [['active', '利用中'], ['closed', '停止']] },
  { key: 'memo', label: 'メモ', type: 'textarea', max: 5000 },
];
const ASSIGNEE_LABEL = { all: '全員', tbd: '未定' };

// The value of chores in yen (1 hour = 1,000円 × the adjustment; it used to be called 点).
function points(n) {
  return `${Math.round(n).toLocaleString('ja-JP')}円`;
}

// The value of one time of a chore (the price of a chore done for its price); the same as the database.
function choreValue(c) {
  if (c.cycle === 'adhoc') return Math.round(Number(c.points_override) || 0);
  return Math.round(((Number(c.minutes) || 0) / 60) * 1000 * (Number(c.adjust) || 1));
}

function hours(n) {
  return `${(Math.round(n * 100) / 100).toLocaleString('ja-JP')}時間`;
}

function assigneeText(c) {
  if (c.assignee_type === 'member' && c.assignee_id) return memberNick(c.assignee_id);
  return ASSIGNEE_LABEL[c.assignee_type] || '未定';
}

// One chore in the list: the icon shows the kind of work; the person is the card around it.
function choreRow(c) {
  const h1 = monthlyHours(c);
  const kind = choreKind(c);
  const noDays = c.cycle !== 'adhoc' && c.cycle !== 'day' && !(Array.isArray(c.schedule) && c.schedule.length);
  const when = scheduleText(c).replace('（やる日は未設定）', '');
  const parts = [when];
  if (c.cycle !== 'adhoc' && c.minutes !== null && c.minutes !== undefined) parts.push(`${Number(c.minutes)}分/回`);
  return h('a', { class: 'list-item chore-row', href: `#/chore/${c.id}` },
    h('span', { class: `icbox icbox-sm kind-${kind.key}`, title: kind.label, 'aria-label': kind.label, role: 'img' }, icon(kind.icon)),
    h('div', { class: 'list-body' },
      h('div', { class: 'list-title' }, c.name, c.status === 'closed' ? h('span', { class: 'badge badge-past' }, '停止') : null),
      h('div', { class: 'muted small' }, parts.join('・'), noDays ? h('span', { class: 'tag tag-nodays' }, '日未定') : null)),
    h('div', { class: 'chore-figure num' }, h('strong', {}, points(adjustedPoints(c))), h('span', { class: 'muted small' }, h1 === null ? '随時' : `${hours(h1)}/月`)),
    icon('chevron', 'ic ic-sm list-chevron'));
}

// Chores of one person (or 全員 / 未定), split by category.
function choreGroupCard(title, list, cls, open = true) {
  const total = list.reduce((n, c) => n + adjustedPoints(c), 0);
  const cats = [...CATEGORIES, ...new Set(list.map((c) => c.category || 'その他').filter((x) => !CATEGORIES.includes(x)))];
  const body = cats.map((cat) => {
    const rows = list.filter((c) => (c.category || 'その他') === cat);
    return rows.length ? [h('h4', { class: 'chore-cat' }, cat), h('div', { class: 'list' }, rows.map(choreRow))] : null;
  });
  const head = [h('span', { class: 'with-icon chore-owner' }, icon('user'), title),
    h('span', { class: 'muted small' }, `${list.length}件・${points(total)}/月`)];
  return open
    ? h('section', { class: `card chore-group ${cls || ''}` }, h('h3', { class: 'chore-group-head' }, head), body)
    : h('details', { class: `card chore-group ${cls || ''}` }, h('summary', { class: 'chore-group-head' }, head), body);
}

// Today's chores: mine first, then the others; "all" chores are everyone's.
function todayChores() {
  const today = todayJST();
  const mine = me() ? me().id : null;
  const due = state.chores.filter((c) => isDueOn(c, today));
  const isMine = (c) => c.assignee_type === 'all' || (c.assignee_type === 'member' && c.assignee_id === mine);
  return [...due.filter(isMine), ...due.filter((c) => !isMine(c))].map((c) => ({ chore: c, mine: isMine(c) }));
}

function todayChoresCard() {
  const list = todayChores();
  return h('section', { class: 'card' },
    sectionHead('chore', '今日の家事', { href: '#/chores/today', text: '家事へ' }),
    list.length === 0
      ? h('p', { class: 'muted' }, '今日の家事はありません（やる日を決めた家事だけ表示します）。')
      : h('ul', { class: 'today-chores' }, list.map(({ chore, mine }) => h('li', { class: mine ? 'mine' : '' },
        h('a', { href: `#/chore/${chore.id}` }, chore.name),
        chore.assignee_type === 'member' && chore.assignee_id
          ? h('span', { class: `person-chip ${personClass(chore.assignee_id)}` }, icon('user'), assigneeText(chore))
          : h('span', { class: `badge ${mine ? 'badge-warn' : ''}` }, icon('user'), assigneeText(chore))))));
}

function workloadSection() {
  // chores done for a price are not shared out: they are shown on their own below
  const { rows: all, tbd } = workload(state.chores.filter((c) => !isPaidChore(c)), state.members);
  const paid = state.chores.filter(isPaidChore);
  const rows = [...all].sort((a, b) => meFirst(a.member, b.member));
  if (rows.length === 0 && tbd.count === 0) return h('section', { class: 'card' }, h('p', { class: 'muted' }, '家事を登録すると、担当ごとの負担を表示します。'));
  const sorted = [...rows].sort((a, b) => b.points - a.points);
  const diff = sorted.length >= 2 ? sorted[0].points - sorted[sorted.length - 1].points : 0;
  const categories = [...new Set(rows.flatMap((r) => Object.keys(r.byCategory)))].sort((a, b) => CATEGORIES.indexOf(a) - CATEGORIES.indexOf(b));
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('user'), '分担（月あたりの負担）', helpButton('分担の価値', '家事の価値（円）＝月の時間×1,000円×調整係数（随時は入力した1回の価値×調整係数）。', '「全員」の家事は、担当のある人で等分しています。担当が未定の家事は合計に含めません。', '対価のある家事（頼んだ人が払う家事）は、分担には入れず下に別に出します。')),
    barChart(rows.map((r) => [nick(r.member), r.points, personColor(r.member.id)]), '担当ごとの月の負担（調整後の価値）', points),
    sorted.length >= 2
      ? h('p', { class: 'balance' }, diff < 0.5 ? '負担は同じです。' : `${nick(sorted[0].member)} が ${nick(sorted[sorted.length - 1].member)} より ${points(diff)} 多い`)
      : null,
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, ''), rows.map((r) => h('th', { class: 'num' }, nick(r.member))))),
      h('tbody', {},
        categories.map((cat) => h('tr', {}, h('td', {}, cat), rows.map((r) => h('td', { class: 'num' }, points(r.byCategory[cat] || 0))))),
        h('tr', { class: 'total' }, h('td', {}, '合計'), rows.map((r) => h('td', { class: 'num' }, points(r.points)))),
        h('tr', {}, h('td', {}, '時間/月'), rows.map((r) => h('td', { class: 'num' }, hours(r.hours)))))),
    tbd.count > 0 ? h('p', { class: 'meta' }, `担当が未定 ${points(tbd.points)}（${Math.round(tbd.count)}件・合計に含めない）`) : null,
    paid.length ? h('div', {}, h('h3', {}, '対価のある家事（分担に含めない）'), h('ul', { class: 'plain small' }, paid.map((c) => h('li', {},
      `${c.name}：${memberNick(c.assignee_id)} 月 ${points(adjustedPoints(c))}・1回 ${yen(choreValue(c))}（${memberNick(c.paid_by)}が依頼）`)))) : null);
}

const CHORE_TABS = { today: '今日', list: '一覧', load: '負担の割合', pay: '家事の対価' };

function renderChores(tabParam) {
  const cat = h('select', { 'aria-label': 'カテゴリで絞り込み' }, h('option', { value: '' }, 'カテゴリ: すべて'), CATEGORIES.map((c) => h('option', { value: c }, c)));
  const list = h('div', { class: 'chore-groups' });
  const update = () => {
    const rows = state.chores
      .filter((c) => !cat.value || c.category === cat.value)
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    const active = rows.filter((c) => c.status !== 'closed');
    const people = [...choreSharers(state.chores, state.members)].sort(meFirst);
    const known = new Set(people.map((m) => m.id));
    const groups = [
      ...people.map((m) => [nick(m), active.filter((c) => c.assignee_type === 'member' && c.assignee_id === m.id), `chore-person ${personClass(m.id)}`]),
      ['全員', active.filter((c) => c.assignee_type === 'all'), ''],
      ['担当未定', active.filter((c) => c.assignee_type === 'tbd' || (c.assignee_type === 'member' && !known.has(c.assignee_id))), ''],
    ].filter(([, l]) => l.length).map(([t, l, cls]) => choreGroupCard(t, l, cls));
    const closed = rows.filter((c) => c.status === 'closed');
    if (closed.length) groups.push(choreGroupCard('停止中', closed, 'chore-closed', false));
    list.replaceChildren(...(groups.length === 0 ? [h('p', { class: 'muted' }, '該当する家事はありません。')] : groups));
  };
  cat.addEventListener('change', update);
  update();
  const tab = CHORE_TABS[tabParam] ? tabParam : (state.choresTab || 'today');
  state.choresTab = tab;
  const tabs = Object.entries(CHORE_TABS).map(([key, label]) => ({ key, label, href: `#/chores/${key}` }));
  setView('家事',
    pageHead({ title: '家事', icon: 'chores', tabs, tab, action: isAdmin() ? h('a', { class: 'button primary', href: '#/chore-edit/new' }, '＋ 追加') : null }),
    tab === 'today' ? [choreAskCards(), todayChoresCard()] : null,
    tab === 'load' ? workloadSection() : null,
    tab === 'pay' ? periodBox('chores', { key: 'pay', mode: 'both', title: '家事の対価', build: choreRewardView }) : null,
    tab === 'list' ? [h('div', { class: 'filters' }, cat), list] : null);
}

// On a chore done for its price: ask now, and this month's times.
function choreRewardCard(c) {
  const today = todayJST();
  const answer = choreAnswer(c, today);
  const mine = me() && (c.assignee_id === me().id || isAdmin());
  const month = today.slice(0, 7);
  const times = state.choreRecords.filter((r) => !r.cancelled_at && r.chore_id === c.id && r.done_on.startsWith(month));
  return h('section', { class: 'card' },
    h('h2', { class: 'with-icon' }, icon('yen'), '家事の対価'),
    h('p', {}, `${memberNick(c.assignee_id)}がやり、${memberNick(c.paid_by)}が1回 ${yen(choreValue(c))}を払います。`),
    h('p', { class: 'small' }, `今月 ${times.length}回・${yen(times.reduce((n, r) => n + r.value, 0))}`, ' ', h('a', { href: '#/chores/pay' }, '家事の対価へ')),
    answer ? h('p', { class: 'muted small' }, `今日：${answer.payload.skip && answer.status === 'withdrawn' ? 'やらない' : `やる（${wfStateText(answer)}）`}`)
      : null,
    mine ? h('div', { class: 'actions' }, h('a', { class: 'button primary', href: choreFormUrl(c) }, '家事の実施を申請')) : null);
}

function renderChore(id) {
  const c = state.chores.find((x) => x.id === id);
  if (!c) {
    setView('見つかりません', h('section', { class: 'card' }, h('p', {}, '家事が見つかりません。削除された可能性があります。'), h('a', { href: '#/chores' }, '家事の一覧へ')));
    return;
  }
  const h1 = monthlyHours(c);
  const formula = c.cycle === 'adhoc'
    ? `随時: ${points(basePoints(c))} × 調整係数 ${Number(c.adjust)} = ${points(adjustedPoints(c))}`
    : `${Number(c.minutes || 0)}分 × ${timesPerCycle(c)}回 × ${CYCLES[c.cycle].label}の換算 ${CYCLES[c.cycle].perMonth === 1 / 12 ? '1/12' : CYCLES[c.cycle].perMonth} ÷ 60 = ${hours(h1)}/月 → ${points(basePoints(c))} × 調整係数 ${Number(c.adjust)} = ${points(adjustedPoints(c))}`;
  const rows = [
    ['カテゴリ', c.category || '—'], ['グループ', c.chore_group || '—'], ['やる日', scheduleText(c)],
    ['担当', assigneeText(c)], ['対価', c.paid_by ? `あり（${memberNick(c.paid_by)}が払う）` : 'なし'],
    ['問いかけ', Number.isInteger(c.prompt_hour) ? `毎日${c.prompt_hour}時に担当に「今日やりますか？」` : 'なし'],
    ['状態', c.status === 'closed' ? '停止' : '利用中'], ['メモ', c.memo || '—'],
  ];
  const del = h('button', { type: 'button', class: 'danger', onclick: (ev) => busy(ev.currentTarget, async () => {
    if (!window.confirm(`「${c.name}」を削除します。元に戻せません。よろしいですか？（やめた家事は「停止」にもできます）`)) return;
    await db.deleteWhere('chores', 'id', c.id);
    state.chores = await db.selectAll('chores');
    toast('削除しました。');
    location.hash = '#/chores/list';
  }) }, '削除');
  setView(c.name,
    pageHead({ title: c.name, icon: 'chores', back: { href: '#/chores/list', text: '家事の一覧へ' }, action: isAdmin() ? h('a', { class: 'button primary', href: `#/chore-edit/${c.id}` }, '編集') : null }),
    h('section', { class: 'card' },
      h('div', { class: 'kpis kpis-2' },
        h('div', { class: 'kpi kpi-main' }, h('div', { class: 'kpi-label' }, '価値 / 月'), h('div', { class: 'kpi-value num' }, Math.round(adjustedPoints(c)).toLocaleString('ja-JP'), h('small', {}, '円'))),
        h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, '時間 / 月'), h('div', { class: 'kpi-value num' }, h1 === null ? '—' : (Math.round(h1 * 100) / 100).toLocaleString('ja-JP'), h('small', {}, h1 === null ? '' : '時間')))),
      h('p', { class: 'muted small formula' }, formula),
      h('p', { class: 'small' }, `1回の価値 ${yen(choreValue(c))}（1時間 1,000円 × 調整係数）`)),
    isPaidChore(c) ? choreRewardCard(c) : null,
    h('section', { class: 'card' }, h('dl', { class: 'fields' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))),
    historySection('chores', c, CHORE_FIELDS.concat([{ key: 'assignee_id', label: '担当', type: 'member-nick' }, { key: 'assignee_type', label: '担当の種類', type: 'select', options: [['member', '人'], ['all', '全員'], ['tbd', '未定']] }])),
    isAdmin() ? h('div', { class: 'actions' }, del) : null);
}

function scheduleInput(cycle, values) {
  const set = new Set((values || []).map(Number));
  const choices = cycle === 'week' ? WEEKDAYS.map((w, i) => [i, w])
    : cycle === 'month' ? Array.from({ length: 31 }, (_, i) => [i + 1, String(i + 1)])
      : cycle === 'year' ? Array.from({ length: 12 }, (_, i) => [i + 1, `${i + 1}月`]) : [];
  const box = h('div', { class: `day-picker day-picker-${cycle}` }, choices.map(([v, label]) => h('label', { class: 'day' },
    h('input', { type: 'checkbox', value: String(v), checked: set.has(v) }), h('span', {}, label))));
  return { el: box, get: () => [...box.querySelectorAll('input:checked')].map((i) => Number(i.value)) };
}

function renderChoreEdit(id) {
  if (!isAdmin()) {
    adminOnlyView('家事の編集', { href: id === 'new' ? '#/chores/list' : `#/chore/${id}`, text: '戻る' });
    return;
  }
  const isNew = id === 'new';
  const c = isNew ? { cycle: 'week', adjust: 1, status: 'active', assignee_type: 'member', assignee_id: me() ? me().id : null, schedule: [] } : state.chores.find((x) => x.id === id);
  if (!c) {
    renderChore(id);
    return;
  }
  const byKey = Object.fromEntries(CHORE_FIELDS.map((f) => [f.key, f]));
  const simple = ['name', 'category', 'chore_group', 'cycle', 'times', 'minutes', 'adjust', 'points_override', 'status', 'memo']
    .map((k) => ({ field: byKey[k], ...fieldInput(byKey[k], c) }));
  const input = Object.fromEntries(simple.map((i) => [i.field.key, i]));
  const assignee = h('select', { id: 'f-assignee' },
    state.members.filter((m) => m.active || m.id === c.assignee_id).sort(byName).map((m) => h('option', { value: `member:${m.id}`, selected: c.assignee_type === 'member' && c.assignee_id === m.id }, nick(m))),
    h('option', { value: 'all', selected: c.assignee_type === 'all' }, '全員（等分）'),
    h('option', { value: 'tbd', selected: c.assignee_type === 'tbd' || (c.assignee_type === 'member' && !c.assignee_id) }, '未定'));
  const payer = h('select', { id: 'f-paid-by' }, h('option', { value: '' }, 'なし（分担する家事）'),
    state.members.filter((m) => m.active || m.id === c.paid_by).sort(byName).map((m) => h('option', { value: m.id, selected: m.id === c.paid_by }, `${nick(m)}が払う`)));
  const promptHour = h('select', { id: 'f-prompt-hour' }, h('option', { value: '' }, '問いかけない'),
    Array.from({ length: 24 }, (_, i) => h('option', { value: String(i), selected: c.prompt_hour === i }, `毎日${i}時`)));
  const scheduleBox = h('div', { class: 'field', 'data-key': 'schedule' }, h('span', { class: 'label' }, 'やる日'));
  const scheduleHelp = h('p', { class: 'muted small' });
  let schedule = scheduleInput(c.cycle, c.schedule);
  const preview = h('p', { class: 'preview num' });
  const cycleSelect = input.cycle.el.querySelector('select');
  const draw = () => {
    const cycle = cycleSelect.value || 'week';
    const keep = schedule.get();
    schedule = scheduleInput(cycle, cycle === c.cycle ? keep : []);
    scheduleBox.replaceChildren(h('span', { class: 'label' }, 'やる日'), schedule.el, scheduleHelp);
    scheduleHelp.textContent = cycle === 'week' ? '曜日を選ぶと、その数が週の回数になり、その日の朝にお知らせします。'
      : cycle === 'month' ? '日にちを選ぶと、その数が月の回数になります（31日など無い日は月末）。'
        : cycle === 'year' ? '月を選ぶと、その数が年の回数になり、その月の1日にお知らせします。' : '';
    scheduleBox.hidden = !['week', 'month', 'year'].includes(cycle);
    input.points_override.el.hidden = cycle !== 'adhoc';
    input.times.el.hidden = cycle === 'adhoc';
    input.minutes.el.hidden = cycle === 'adhoc';
    schedule.el.addEventListener('change', updatePreview);
    updatePreview();
  };
  const current = () => {
    const cycle = cycleSelect.value || 'week';
    const sched = ['week', 'month', 'year'].includes(cycle) ? schedule.get() : [];
    return { cycle, schedule: sched, times: sched.length || Number(input.times.get()) || 0, minutes: Number(input.minutes.get()) || 0, adjust: Number(input.adjust.get()) || 1, points_override: Number(input.points_override.get()) || 0 };
  };
  function updatePreview() {
    const v = current();
    const auto = ['week', 'month', 'year'].includes(v.cycle) && v.schedule.length > 0;
    const timesInput = input.times.el.querySelector('input');
    timesInput.disabled = auto;
    if (auto) timesInput.value = String(v.schedule.length);
    const hrs = monthlyHours(v);
    preview.textContent = `→ ${hrs === null ? '随時' : `${hours(hrs)}/月`}・${points(adjustedPoints(v))}/月`;
  }
  cycleSelect.addEventListener('change', draw);
  for (const k of ['times', 'minutes', 'adjust', 'points_override']) input[k].el.querySelector('input').addEventListener('input', updatePreview);
  const summary = h('div', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, '保存');
  const form = h('form', { class: 'card form', novalidate: true, onsubmit: (ev) => {
    ev.preventDefault();
    busy(submit, async () => {
      for (const p of form.querySelectorAll('.field-error')) p.textContent = '';
      summary.textContent = '';
      const errors = [];
      const values = {};
      for (const i of simple) {
        const res = parseField(i.field, i.get());
        if (res.error) errors.push({ key: i.field.key, message: res.error });
        else values[i.field.key] = res.value;
      }
      values.schedule = ['week', 'month', 'year'].includes(values.cycle) ? schedule.get().sort((a, b) => a - b) : [];
      if (values.cycle === 'adhoc') {
        values.times = null;
        if (values.points_override === null) errors.push({ key: 'points_override', message: '随時の家事は、1回の価値（円）を入力してください。' });
      } else {
        values.points_override = null;
        if (values.schedule.length > 0) values.times = values.schedule.length;
        else if (!values.times) errors.push({ key: 'times', message: 'やる日を選ぶか、回数を入力してください。' });
        if (values.minutes === null) errors.push({ key: 'minutes', message: '1回の時間（分）を入力してください。' });
      }
      if (values.adjust === null) values.adjust = 1;
      const [type, memberId] = assignee.value.split(':');
      values.assignee_type = type;
      values.assignee_id = type === 'member' ? memberId : null;
      values.paid_by = payer.value || null;
      values.prompt_hour = values.paid_by && promptHour.value !== '' ? Number(promptHour.value) : null;
      if (values.paid_by && (type !== 'member' || !values.assignee_id)) errors.push({ key: 'paid_by', message: '対価のある家事は、担当を1人に決めてください。' });
      else if (values.paid_by && values.paid_by === values.assignee_id) errors.push({ key: 'paid_by', message: '担当と払う人が同じです。' });
      if (errors.length) {
        for (const e of errors) {
          const box = form.querySelector(`[data-key="${e.key}"] .field-error`);
          if (box) box.textContent = e.message;
        }
        summary.textContent = `入力内容を確認してください（${errors.length}件）。`;
        return;
      }
      const saved = isNew ? (await db.insertRows('chores', [values]))[0] : await db.updateRow('chores', id, values);
      state.chores = await db.selectAll('chores');
      toast('保存しました。');
      location.hash = `#/chore/${saved.id}`;
    });
  } },
  summary,
  input.name.el, input.category.el, input.chore_group.el, input.cycle.el, scheduleBox,
  input.times.el, input.minutes.el, input.points_override.el, input.adjust.el,
  h('div', { class: 'field', 'data-key': 'assignee' }, h('label', { for: 'f-assignee' }, '担当'), assignee, h('p', { class: 'error small field-error' })),
  h('div', { class: 'field', 'data-key': 'paid_by' }, h('div', { class: 'label-row' }, h('label', { for: 'f-paid-by' }, '対価'),
    helpButton('対価', '分担ではなく、頼んだ人が担当に払う家事にするときに選びます。', '担当が「やります」と申請し、払う人が承認したら1回と数えます。1回の対価は、この家事の1回の価値（時間×1,000円×調整係数）です。', '家計費とは関係ありません。')),
    payer, h('p', { class: 'error small field-error' })),
  h('div', { class: 'field', 'data-key': 'prompt_hour' }, h('label', { for: 'f-prompt-hour' }, '問いかけ（対価のある家事）'), promptHour,
    h('p', { class: 'muted small' }, '決めた時刻に、担当の端末へ「今日やりますか？」と聞きます（はい／いいえ）。')),
  input.status.el, input.memo.el,
  preview,
  h('div', { class: 'actions' }, h('a', { class: 'button', href: isNew ? '#/chores/list' : `#/chore/${id}` }, 'キャンセル'), submit));
  draw();
  setView(isNew ? '家事を追加' : `${c.name}を編集`,
    pageHead({ title: isNew ? '家事を追加' : `${c.name}を編集`, icon: 'chores', back: { href: isNew ? '#/chores/list' : `#/chore/${c.id}`, text: '戻る' } }), form);
}

function choresCSV() {
  const head = ['ID', 'タスク名', 'カテゴリ', 'グループ', 'サイクル', 'やる日', '回数', '分/回', '調整係数', '1回の価値（随時・円）', '担当', '状態', '時間/月', '調整後の価値/月（円）', 'メモ'];
  const rows = state.chores.map((c) => [c.id, c.name, c.category || '', c.chore_group || '', CYCLES[c.cycle] ? CYCLES[c.cycle].label : c.cycle,
    (c.schedule || []).join(' '), c.times ?? '', c.minutes ?? '', c.adjust ?? '', c.points_override ?? '', assigneeText(c), c.status === 'closed' ? '停止' : '利用中',
    monthlyHours(c) === null ? '' : Math.round(monthlyHours(c) * 1000) / 1000, Math.round(adjustedPoints(c) * 100) / 100, c.memo || '']);
  return toCSV([head, ...rows]);
}

// ---------------------------------------------------------------- start

db.setSignedOutHandler(() => {
  resetState();
  render();
});
window.addEventListener('hashchange', () => handleAuthLink().finally(() => render())); // the e-mail link may open in a tab that already shows the app
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.error(`service worker registration failed: ${e.message}`));
}
handleAuthLink().finally(() => render().finally(clearDeviceNotifications));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') clearDeviceNotifications();
});
