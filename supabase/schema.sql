-- 家の管理ハブ: Supabase database schema
-- Run this whole file in the Supabase dashboard: SQL Editor -> New query -> Run.
-- It is idempotent: running it again does not delete data. It works both for a new project and
-- for upgrading a project created from an older version of this file.
--
-- New project only: register the first administrator (replace the name and the email):
--   insert into public.members (name, email, role)
--   values ('共通（管理者）', 'shared-account@example.com', 'admin');

-- ---------------------------------------------------------------------------
-- Members (user master). A member with an email can log in with the Supabase Auth user that has
-- the same email; a member without an email is a family member who does not log in (e.g. an
-- account holder). Only active members can read or write data (checked by RLS).
-- ---------------------------------------------------------------------------
create table if not exists public.members (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (char_length(name) between 1 and 50),
  nickname text check (char_length(nickname) between 1 and 30),
  email text unique check (
    email is null
    or (char_length(email) <= 254 and email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')
  ),
  role text not null default 'member' check (role in ('admin', 'member')),
  active boolean not null default true,
  memo text check (char_length(memo) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.current_member_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select id from public.members
  where active and email is not null and email = lower(coalesce(auth.jwt() ->> 'email', ''))
  limit 1;
$$;

create or replace function public.is_member()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.current_member_id() is not null;
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.members where id = public.current_member_id() and role = 'admin');
$$;

revoke all on function public.current_member_id() from public, anon;
revoke all on function public.is_member() from public, anon;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.current_member_id() to authenticated;
grant execute on function public.is_member() to authenticated;
grant execute on function public.is_admin() to authenticated;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Ledgers. Columns shared by every ledger:
--   name, holder_id, status, links, password_location, memo, tags, notify_days,
--   created_by, updated_by (holder_id/created_by/updated_by are added in the upgrade section below)
-- notify_days: per-item notification override, e.g. {"card_expiry": [30, 7]}.
--   A missing key means "use the default timing", [] means "do not notify".
-- ---------------------------------------------------------------------------

create table if not exists public.accounts (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'closed')),
  links jsonb not null default '[]'::jsonb check (jsonb_typeof(links) = 'array'),
  password_location text check (char_length(password_location) <= 200),
  memo text check (char_length(memo) <= 5000),
  tags text[] not null default '{}',
  notify_days jsonb not null default '{}'::jsonb check (jsonb_typeof(notify_days) = 'object'),
  institution text check (char_length(institution) <= 100),
  bank_code text check (bank_code ~ '^[0-9]{4}$'),
  branch text check (char_length(branch) <= 100),
  branch_code text check (branch_code ~ '^[0-9]{3}$'),
  kind text check (char_length(kind) <= 50),
  account_no text check (account_no ~ '^[0-9]{4,14}$'),
  last4 text check (last4 ~ '^[0-9]{4}$'),
  purpose text check (char_length(purpose) <= 200),
  mf_linked boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.cards (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'closed')),
  links jsonb not null default '[]'::jsonb check (jsonb_typeof(links) = 'array'),
  password_location text check (char_length(password_location) <= 200),
  memo text check (char_length(memo) <= 5000),
  tags text[] not null default '{}',
  notify_days jsonb not null default '{}'::jsonb check (jsonb_typeof(notify_days) = 'object'),
  kind text check (kind in ('クレジット', 'デビット', 'キャッシュ', 'プリペイド', 'その他')),
  brand text check (char_length(brand) <= 50),
  last4 text check (last4 ~ '^[0-9]{4}$'),
  expiry_ym text check (expiry_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  debit_account_id uuid references public.accounts (id) on delete set null,
  closing_day smallint check (closing_day between 1 and 31),
  payment_day smallint check (payment_day between 1 and 31),
  annual_fee integer check (annual_fee between 0 and 10000000),
  annual_fee_month smallint check (annual_fee_month between 1 and 12),
  family_card boolean not null default false,
  etc_card boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.contracts (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'closed')),
  links jsonb not null default '[]'::jsonb check (jsonb_typeof(links) = 'array'),
  password_location text check (char_length(password_location) <= 200),
  memo text check (char_length(memo) <= 5000),
  tags text[] not null default '{}',
  notify_days jsonb not null default '{}'::jsonb check (jsonb_typeof(notify_days) = 'object'),
  category text check (char_length(category) <= 50),
  amount integer check (amount between 0 and 100000000),
  cycle text check (cycle in ('monthly', 'yearly')),
  pay_card_id uuid references public.cards (id) on delete set null,
  pay_account_id uuid references public.accounts (id) on delete set null,
  contract_date date,
  renewal_date date,
  auto_renew boolean not null default false,
  shared_cost boolean not null default false,
  cancel_method text check (char_length(cancel_method) <= 2000),
  contract_no text check (char_length(contract_no) <= 100),
  doc_location text check (char_length(doc_location) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (pay_card_id is null or pay_account_id is null)
);

create table if not exists public.items (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'closed')),
  links jsonb not null default '[]'::jsonb check (jsonb_typeof(links) = 'array'),
  password_location text check (char_length(password_location) <= 200),
  memo text check (char_length(memo) <= 5000),
  tags text[] not null default '{}',
  notify_days jsonb not null default '{}'::jsonb check (jsonb_typeof(notify_days) = 'object'),
  maker text check (char_length(maker) <= 100),
  model text check (char_length(model) <= 100),
  purchase_date date,
  shop text check (char_length(shop) <= 100),
  warranty_until date,
  manual_url text check (manual_url ~ '^https?://' and char_length(manual_url) <= 2000),
  location text check (char_length(location) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.memberships (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'closed')),
  links jsonb not null default '[]'::jsonb check (jsonb_typeof(links) = 'array'),
  password_location text check (char_length(password_location) <= 200),
  memo text check (char_length(memo) <= 5000),
  tags text[] not null default '{}',
  notify_days jsonb not null default '{}'::jsonb check (jsonb_typeof(notify_days) = 'object'),
  issuer text check (char_length(issuer) <= 100),
  kind text check (char_length(kind) <= 50),
  member_last4 text check (member_last4 ~ '^[0-9]{4}$'),
  email text check (char_length(email) <= 254),
  card_id uuid references public.cards (id) on delete set null,
  points_expiry date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Photos attached to items (files live in the private storage bucket "item-photos").
create table if not exists public.item_photos (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items (id) on delete cascade,
  path text not null unique check (char_length(path) <= 300),
  thumb_path text not null unique check (char_length(thumb_path) <= 300),
  bytes integer not null default 0 check (bytes >= 0),
  created_at timestamptz not null default now()
);
create index if not exists item_photos_item_id_idx on public.item_photos (item_id);

-- App settings (shortcuts, last backup time, VAPID public key).
create table if not exists public.settings (
  key text primary key check (key ~ '^[a-z_]{1,50}$'),
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- Web Push subscriptions, one per device.
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  endpoint text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 1000),
  p256dh text not null check (char_length(p256dh) <= 200),
  auth text not null check (char_length(auth) <= 100),
  device_label text check (char_length(device_label) <= 100),
  created_at timestamptz not null default now()
);

-- Sent notifications (used by scripts/notify.mjs to avoid duplicates). Service role only.
create table if not exists public.notification_log (
  key text primary key check (char_length(key) <= 200),
  sent_at timestamptz not null default now()
);

-- Change history (append-only; written only by the audit trigger below).
create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  table_name text not null,
  record_id uuid not null,
  record_name text,
  action text not null check (action in ('insert', 'update', 'delete', 'photo_insert', 'photo_delete')),
  actor_member_id uuid references public.members (id) on delete set null,
  actor_name text not null,
  changes jsonb not null default '{}'::jsonb
);
create index if not exists audit_log_record_idx on public.audit_log (table_name, record_id, at desc);

-- Household chores (plan and workload). schedule holds weekdays 0-6 (week), days 1-31 (month) or
-- months 1-12 (year); when it is not empty, times = number of entries (kept in sync by the app).
create table if not exists public.chores (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'closed')),
  category text check (char_length(category) <= 20),
  chore_group text check (char_length(chore_group) <= 20),
  cycle text not null default 'week' check (cycle in ('day', 'week', 'month', 'year', 'adhoc')),
  schedule jsonb not null default '[]'::jsonb check (jsonb_typeof(schedule) = 'array'),
  times numeric(7, 2) check (times > 0 and times <= 1000),
  minutes numeric(7, 1) check (minutes >= 0 and minutes <= 10000),
  adjust numeric(4, 2) not null default 1.0 check (adjust > 0 and adjust <= 5),
  points_override numeric(10, 2) check (points_override >= 0 and points_override <= 1000000),
  assignee_type text not null default 'member' check (assignee_type in ('member', 'all', 'tbd')),
  assignee_id uuid references public.members (id) on delete set null,
  memo text check (char_length(memo) <= 5000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.members (id) on delete set null,
  updated_by uuid references public.members (id) on delete set null
);
create index if not exists chores_assignee_id_idx on public.chores (assignee_id);

-- Shared account deposits (共通口座の入金管理). Each member owes the shared account every month:
--   recurring rules (基本・家賃・dアニ ...) for the months between start_ym and end_ym
--   + one-off charges (管理費・立替 ...; minus = a shared cost the member paid personally)
--   - deposits. The remaining amount is carried over to the next month (computed by the app).
create table if not exists public.shared_rules (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members (id) on delete restrict,
  label text not null check (char_length(label) between 1 and 50),
  amount integer not null check (amount between -10000000 and 10000000 and amount <> 0),
  start_ym text not null check (start_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  end_ym text check (end_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  month_of_year smallint check (month_of_year between 1 and 12),
  contract_id uuid references public.contracts (id) on delete set null,
  memo text check (char_length(memo) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.members (id) on delete set null,
  updated_by uuid references public.members (id) on delete set null,
  check (end_ym is null or end_ym >= start_ym)
);
create index if not exists shared_rules_member_id_idx on public.shared_rules (member_id);

create table if not exists public.shared_entries (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members (id) on delete restrict,
  ym text not null check (ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  kind text not null check (kind in ('charge', 'deposit', 'adjust')),
  label text not null check (char_length(label) between 1 and 50),
  amount integer not null check (amount between -100000000 and 100000000 and amount <> 0),
  memo text check (char_length(memo) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.members (id) on delete set null,
  updated_by uuid references public.members (id) on delete set null,
  check (kind <> 'deposit' or amount > 0)
);
create index if not exists shared_entries_member_ym_idx on public.shared_entries (member_id, ym);

-- Statement lines of the shared account and the cards paid from it, imported from MoneyForward ME CSV
-- (one row per MoneyForward ID, so importing the same period again updates instead of duplicating).
-- Not copied into the history (audit_log): many rows per month, and they come from the bank anyway.
create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  mf_id text not null unique check (char_length(mf_id) between 1 and 100),
  date date not null,
  description text not null check (char_length(description) <= 500),
  amount integer not null check (amount between -1000000000 and 1000000000),
  institution text check (char_length(institution) <= 100),
  account_id uuid references public.accounts (id) on delete set null,
  card_id uuid references public.cards (id) on delete set null,
  category text check (char_length(category) <= 50),
  subcategory text check (char_length(subcategory) <= 50),
  memo text check (char_length(memo) <= 1000),
  counted boolean not null default true,
  transfer boolean not null default false,
  contract_id uuid references public.contracts (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.members (id) on delete set null,
  updated_by uuid references public.members (id) on delete set null
);
create index if not exists transactions_date_idx on public.transactions (date);
create index if not exists transactions_contract_id_idx on public.transactions (contract_id);

-- ---------------------------------------------------------------------------
-- Upgrades for projects created from an older version of this file ("create table if not exists"
-- above does not add columns to an existing table). Safe to run any number of times.
-- ---------------------------------------------------------------------------
alter table public.accounts add column if not exists bank_code text check (bank_code ~ '^[0-9]{4}$');
alter table public.accounts add column if not exists branch_code text check (branch_code ~ '^[0-9]{3}$');
-- Full account number (decided 2026-11-01 when migrating from Google Drive). last4 is derived from it by the app.
alter table public.accounts add column if not exists account_no text check (account_no ~ '^[0-9]{4,14}$');
alter table public.push_subscriptions add column if not exists member_id uuid references public.members (id) on delete set null;
-- Nickname used on screens (holder fields keep the legal name). Added 2026-11-01.
alter table public.members add column if not exists nickname text check (char_length(nickname) between 1 and 30);
create unique index if not exists members_nickname_key on public.members (nickname) where nickname is not null;
-- Card type (credit / debit / ...). Added 2026-11-01 when the ledger was renamed to "カード".
alter table public.cards add column if not exists kind text check (kind in ('クレジット', 'デビット', 'キャッシュ', 'プリペイド', 'その他'));
-- Contracts paid from a personal account for the household (共通の費用) are deducted from the holder's
-- monthly amount for the shared account through a recurring rule kept by the app. Added 2026-11-01.
alter table public.contracts add column if not exists shared_cost boolean not null default false;
alter table public.shared_rules add column if not exists month_of_year smallint check (month_of_year between 1 and 12);
alter table public.shared_rules add column if not exists contract_id uuid references public.contracts (id) on delete set null;
create index if not exists shared_rules_contract_id_idx on public.shared_rules (contract_id);
-- MoneyForward ME import (2026-11-01): the name of the account/card in MoneyForward ("保有金融機関"),
-- and words that identify a contract in the statement ("内容").
alter table public.accounts add column if not exists mf_name text check (char_length(mf_name) <= 100);
alter table public.cards add column if not exists mf_name text check (char_length(mf_name) <= 100);
alter table public.contracts add column if not exists match_keywords text check (char_length(match_keywords) <= 500);
-- Statement lines paid by the shared account but owed by one person (個人負担, 2026-11-01): who owes
-- it, whether it is still being checked, and the one-off charge (臨時の費目) that settled it.
alter table public.transactions add column if not exists personal_member_id uuid references public.members (id) on delete set null;
alter table public.transactions add column if not exists needs_review boolean not null default false;
alter table public.transactions add column if not exists settled_entry_id uuid references public.shared_entries (id) on delete set null;
create index if not exists transactions_personal_idx on public.transactions (personal_member_id) where personal_member_id is not null;
-- Deposits recognised from the statement (2026-11-01): the payer names a member uses at the bank
-- (振込名義, 「、」区切り), the deposit record made from a statement line, and lines whose record was
-- deleted on purpose (so that importing again does not make it again).
alter table public.members add column if not exists transfer_names text check (char_length(transfer_names) <= 300);
-- The person's color in the app (2026-11-01): male = blue, female = red.
alter table public.members add column if not exists gender text check (gender in ('male', 'female'));
-- birth year (2026-11-03): the age group in the wage statistics that set the ratio of the budget
alter table public.members add column if not exists birth_year integer check (birth_year between 1900 and 2100);
-- The hour (Japan time, 0-23) the person gets notifications; null = 8 (2026-11-01).
alter table public.members add column if not exists notify_hour smallint check (notify_hour between 0 and 23);
alter table public.transactions add column if not exists deposit_entry_id uuid references public.shared_entries (id) on delete set null;
alter table public.transactions add column if not exists deposit_ignored boolean not null default false;
-- Contract amounts by period (2026-11-01): [{ amount, from, to }] ('YYYY-MM', to null = current).
alter table public.contracts add column if not exists price_history jsonb not null default '[]'::jsonb check (jsonb_typeof(price_history) = 'array');
-- 立替 by date (2026-11-01): the day it was paid (its month decides the month of the one-off item).
alter table public.shared_entries add column if not exists paid_on date;
-- Written by the app, not by a person (2026-12-17): the 入金 / 受け取り recorded from the bank statement when
-- the MoneyForward statement is imported. They are facts of the bank, so nobody is told about them.
alter table public.shared_entries add column if not exists auto boolean not null default false;
-- 調整 (2026-11-03): a correction of what a person pays (settlements, per-category ratios), either sign;
-- neither 負担額 nor 立替. Only administrators write it (the member policies allow 'charge' only).
alter table public.shared_entries drop constraint if exists shared_entries_kind_check;
alter table public.shared_entries add constraint shared_entries_kind_check check (kind in ('charge', 'deposit', 'adjust'));
alter table public.shared_entries drop constraint if exists shared_entries_check;
alter table public.shared_entries add constraint shared_entries_check check (kind <> 'deposit' or amount > 0);
-- Deposit reports (入金報告, 2026-11-01): what a member says they paid in, with the bank's completion
-- screen. Kept for reference only; the deposit records come from the statement.
create table if not exists public.deposit_reports (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.members (id) on delete restrict,
  paid_on date not null,
  amount integer not null check (amount between 1 and 100000000),
  memo text check (char_length(memo) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.members (id) on delete set null,
  updated_by uuid references public.members (id) on delete set null
);
create index if not exists deposit_reports_member_idx on public.deposit_reports (member_id, paid_on);
-- Balances of an account at the end of a day, from the bank's statement CSV (2026-11-01). Lines come
-- from MoneyForward; only balances are kept here.
create table if not exists public.account_balances (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts (id) on delete cascade,
  date date not null,
  balance bigint not null,
  created_at timestamptz not null default now(),
  unique (account_id, date)
);
-- Budget (予実管理, 2026-11-03): a monthly amount per 費目 (MoneyForward's 大項目) for each year, and
-- per year the monthly savings target and the ratio of the people ({ member id: weight }).
create table if not exists public.budgets (
  id uuid primary key default gen_random_uuid(),
  year integer not null check (year between 2000 and 2100),
  category text not null check (char_length(category) between 1 and 50),
  monthly integer not null default 0 check (monthly between 0 and 100000000),
  memo text check (char_length(memo) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (year, category)
);
create table if not exists public.budget_years (
  id uuid primary key default gen_random_uuid(),
  year integer not null unique check (year between 2000 and 2100),
  savings_monthly integer not null default 0 check (savings_monthly between -100000000 and 100000000),
  ratio jsonb not null default '{}'::jsonb check (jsonb_typeof(ratio) = 'object'),
  ratio_note text check (char_length(ratio_note) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- the monthly income of the year (what the two put in): each person's base = income x ratio,
-- savings = income - spending budget (2026-11-03)
alter table public.budget_years add column if not exists income_monthly integer check (income_monthly between 0 and 100000000);
-- 費目ごとの負担率 (2026-11-03): [{ category, subcategory|null, ratio: { member_id: percent }, from: 'YYYY-MM' }]
alter table public.budget_years add column if not exists category_ratios jsonb not null default '[]'::jsonb check (jsonb_typeof(category_ratios) = 'array');
-- Evidence of a year's budget (the wage statistics the ratio was taken from, 2026-11-03): files in the
-- private storage bucket "evidence".
create table if not exists public.budget_attachments (
  id uuid primary key default gen_random_uuid(),
  year integer not null check (year between 2000 and 2100),
  path text not null unique check (char_length(path) <= 300),
  name text not null check (char_length(name) between 1 and 200),
  content_type text not null check (content_type in ('application/pdf', 'image/jpeg', 'image/png')),
  bytes integer not null default 0 check (bytes between 0 and 5242880),
  created_at timestamptz not null default now(),
  created_by uuid default public.current_member_id() references public.members (id) on delete set null
);
create index if not exists budget_attachments_year_idx on public.budget_attachments (year);
-- Images attached to a one-off item (receipt) or a deposit report (completion screen), stored in the
-- item-photos bucket.
create table if not exists public.shared_attachments (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid references public.shared_entries (id) on delete cascade,
  report_id uuid references public.deposit_reports (id) on delete cascade,
  path text not null unique check (char_length(path) <= 300),
  thumb_path text not null unique check (char_length(thumb_path) <= 300),
  bytes integer not null default 0 check (bytes >= 0),
  created_at timestamptz not null default now(),
  created_by uuid default public.current_member_id() references public.members (id) on delete set null,
  check (num_nonnulls(entry_id, report_id) = 1)
);
create index if not exists shared_attachments_entry_idx on public.shared_attachments (entry_id) where entry_id is not null;
create index if not exists shared_attachments_report_idx on public.shared_attachments (report_id) where report_id is not null;

do $$
declare
  t text;
begin
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships'] loop
    execute format('alter table public.%I add column if not exists holder_id uuid references public.members (id) on delete set null', t);
    execute format('create index if not exists %I on public.%I (holder_id)', t || '_holder_id_idx', t);
  end loop;
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships', 'item_photos'] loop
    execute format('alter table public.%I add column if not exists created_by uuid references public.members (id) on delete set null', t);
    execute format('alter table public.%I add column if not exists updated_by uuid references public.members (id) on delete set null', t);
  end loop;
end;
$$;

-- Migration from the single-owner version (app_owner table, free-text holder, settings "members").
do $$
declare
  t text;
begin
  -- the former owner becomes the first administrator
  if to_regclass('public.app_owner') is not null and not exists (select 1 from public.members where role = 'admin') then
    execute $q$
      insert into public.members (name, email, role)
      select '共通（管理者）', lower(u.email), 'admin'
      from public.app_owner o join auth.users u on u.id = o.user_id
      where u.email is not null
      on conflict do nothing
    $q$;
  end if;
  -- family names registered on the old settings screen become members without login
  insert into public.members (name)
  select distinct trim(x) from public.settings s, jsonb_array_elements_text(s.value) x
  where s.key = 'members' and jsonb_typeof(s.value) = 'array' and trim(x) <> ''
  on conflict do nothing;
  -- free-text holders become members without login and are linked by holder_id
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships'] loop
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = t and column_name = 'holder') then
      execute format($q$
        insert into public.members (name)
        select distinct left(trim(holder), 50) from public.%I where holder is not null and trim(holder) <> ''
        on conflict do nothing
      $q$, t);
      execute format($q$
        update public.%I x set holder_id = m.id from public.members m
        where x.holder_id is null and x.holder is not null and m.name = left(trim(x.holder), 50)
      $q$, t);
    end if;
  end loop;
end;
$$;

create index if not exists cards_debit_account_id_idx on public.cards (debit_account_id);
create index if not exists contracts_pay_card_id_idx on public.contracts (pay_card_id);
create index if not exists contracts_pay_account_id_idx on public.contracts (pay_account_id);
create index if not exists memberships_card_id_idx on public.memberships (card_id);

-- ---------------------------------------------------------------------------
-- Who created / last changed each row, the change history, and the last-admin guard
-- ---------------------------------------------------------------------------
create or replace function public.stamp_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.created_by := public.current_member_id();
    new.updated_by := new.created_by;
  else
    new.created_by := old.created_by;
    new.updated_by := public.current_member_id();
    new.updated_at := now();
  end if;
  return new;
end;
$$;

create or replace function public.audit_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  r jsonb := coalesce(to_jsonb(new), to_jsonb(old));
  diff jsonb := '{}'::jsonb;
  k text;
  ov jsonb;
  nv jsonb;
  actor uuid := public.current_member_id();
  tbl text := tg_table_name;
  rid uuid := (r ->> 'id')::uuid;
  act text := lower(tg_op);
  rname text := coalesce(r ->> 'name', r ->> 'label');
begin
  if tg_table_name = 'item_photos' then
    if tg_op = 'UPDATE' then
      return null;
    end if;
    tbl := 'items';
    rid := (r ->> 'item_id')::uuid;
    act := 'photo_' || lower(tg_op);
    rname := (select name from public.items where id = rid);
  elsif tg_op = 'UPDATE' then
    for k in select jsonb_object_keys(n) loop
      continue when k = any (array['id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'last4']);
      ov := o -> k;
      nv := n -> k;
      continue when ov is not distinct from nv;
      if k = 'account_no' then
        -- the full account number is never copied into the history
        ov := case when jsonb_typeof(ov) = 'string' then to_jsonb('●●●' || right(ov #>> '{}', 4)) else ov end;
        nv := case when jsonb_typeof(nv) = 'string' then to_jsonb('●●●' || right(nv #>> '{}', 4)) else nv end;
      end if;
      diff := diff || jsonb_build_object(k, jsonb_build_array(ov, nv));
    end loop;
    if diff = '{}'::jsonb then
      return null;
    end if;
  end if;
  insert into public.audit_log (table_name, record_id, record_name, action, actor_member_id, actor_name, changes)
  values (
    tbl, rid, rname, act, actor,
    coalesce((select coalesce(nickname, name) from public.members where id = actor),
             case when auth.uid() is null then '管理ツール' else '登録されていないユーザー' end),
    diff
  );
  return null;
end;
$$;

create or replace function public.guard_last_admin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.members where role = 'admin' and active and email is not null) then
    raise exception 'at least one active administrator with a login is required' using errcode = 'HH001';
  end if;
  return null;
end;
$$;

revoke all on function public.stamp_row() from public, anon, authenticated;
revoke all on function public.audit_row() from public, anon, authenticated;
revoke all on function public.guard_last_admin() from public, anon, authenticated;

-- Attachments: the parent record is the logged-in member's own (one-off item or deposit report).
create or replace function public.owns_attachment_parent(p_entry uuid, p_report uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select e.member_id = public.current_member_id() and e.kind = 'charge' from public.shared_entries e where e.id = p_entry),
    (select r.member_id = public.current_member_id() from public.deposit_reports r where r.id = p_report),
    false);
$$;
revoke all on function public.owns_attachment_parent(uuid, uuid) from public, anon;
grant execute on function public.owns_attachment_parent(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Triggers, privileges and row level security
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships', 'chores', 'shared_rules', 'shared_entries', 'transactions', 'deposit_reports'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('drop trigger if exists %I_stamp on public.%I', t, t);
    execute format('create trigger %I_stamp before insert or update on public.%I for each row execute function public.stamp_row()', t, t);
  end loop;
  execute 'drop trigger if exists item_photos_stamp on public.item_photos';
  execute 'create trigger item_photos_stamp before insert or update on public.item_photos for each row execute function public.stamp_row()';
  foreach t in array array['settings', 'members', 'budgets', 'budget_years'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function public.touch_updated_at()', t, t);
  end loop;
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships', 'item_photos', 'members', 'chores', 'shared_rules', 'shared_entries', 'deposit_reports'] loop
    execute format('drop trigger if exists %I_audit on public.%I', t, t);
    execute format('create trigger %I_audit after insert or update or delete on public.%I for each row execute function public.audit_row()', t, t);
  end loop;
  execute 'drop trigger if exists members_guard_last_admin on public.members';
  execute 'create trigger members_guard_last_admin after update or delete on public.members for each statement execute function public.guard_last_admin()';

  foreach t in array array['members', 'accounts', 'cards', 'contracts', 'items', 'memberships',
                           'item_photos', 'settings', 'push_subscriptions', 'notification_log', 'audit_log', 'chores', 'shared_rules', 'shared_entries', 'transactions',
                           'deposit_reports', 'shared_attachments', 'account_balances', 'budgets', 'budget_years', 'budget_attachments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    -- service_role (used only by the daily GitHub Actions job) bypasses RLS but still needs table
    -- privileges when "Automatically expose new tables" is off for the project.
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
    execute format('drop policy if exists owner_all on public.%I', t);
  end loop;

  -- household data: every active member can read and write
  foreach t in array array['push_subscriptions', 'transactions'] loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists member_all on public.%I', t);
    execute format('create policy member_all on public.%I for all to authenticated using (public.is_member()) with check (public.is_member())', t);
  end loop;
  -- 台帳 and 家事 (2026-11-04): everyone reads, administrators add, change and delete
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships', 'item_photos', 'chores'] loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists member_all on public.%I', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('drop policy if exists admin_write on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (public.is_member())', t);
    execute format('create policy admin_write on public.%I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;

  -- shared account ledger (2026-11-01): everyone reads; administrators write everything.
  --   shared_entries: a member adds, changes and deletes only their own one-off items (立替 etc.);
  --                   deposits come from the statement import (administrators).
  --   shared_rules:   recurring items are kept by administrators; rules linked to a contract follow the
  --                   contract, which any member may edit, so those stay writable.
  foreach t in array array['shared_rules', 'shared_entries', 'deposit_reports', 'shared_attachments'] loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists member_all on public.%I', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('drop policy if exists member_write on public.%I', t);
    execute format('drop policy if exists member_insert on public.%I', t);
    execute format('drop policy if exists member_update on public.%I', t);
    execute format('drop policy if exists member_delete on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (public.is_member())', t);
  end loop;
  create policy member_insert on public.shared_entries for insert to authenticated
    with check (public.is_admin() or (public.is_member() and kind = 'charge' and member_id = public.current_member_id()));
  create policy member_update on public.shared_entries for update to authenticated
    using (public.is_admin() or (public.is_member() and kind = 'charge' and member_id = public.current_member_id()))
    with check (public.is_admin() or (public.is_member() and kind = 'charge' and member_id = public.current_member_id()));
  create policy member_delete on public.shared_entries for delete to authenticated
    using (public.is_admin() or (public.is_member() and kind = 'charge' and member_id = public.current_member_id()));
  -- (contracts are kept by administrators since 2026-11-04, so the rules that follow them are too)
  create policy member_insert on public.shared_rules for insert to authenticated with check (public.is_admin());
  create policy member_update on public.shared_rules for update to authenticated using (public.is_admin()) with check (public.is_admin());
  create policy member_delete on public.shared_rules for delete to authenticated using (public.is_admin());
  -- account balances: everyone reads, administrators import
  grant select, insert, update, delete on public.account_balances to authenticated;
  drop policy if exists member_read on public.account_balances;
  drop policy if exists admin_write on public.account_balances;
  create policy member_read on public.account_balances for select to authenticated using (public.is_member());
  create policy admin_write on public.account_balances for all to authenticated using (public.is_admin()) with check (public.is_admin());
  -- budget: everyone reads, administrators set it
  foreach t in array array['budgets', 'budget_years', 'budget_attachments'] loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('drop policy if exists admin_write on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (public.is_member())', t);
    execute format('create policy admin_write on public.%I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
  -- deposit reports: a member reports only their own
  create policy member_insert on public.deposit_reports for insert to authenticated
    with check (public.is_admin() or (public.is_member() and member_id = public.current_member_id()));
  create policy member_update on public.deposit_reports for update to authenticated
    using (public.is_admin() or (public.is_member() and member_id = public.current_member_id()))
    with check (public.is_admin() or (public.is_member() and member_id = public.current_member_id()));
  create policy member_delete on public.deposit_reports for delete to authenticated
    using (public.is_admin() or (public.is_member() and member_id = public.current_member_id()));
  -- attachments follow the record they belong to
  create policy member_insert on public.shared_attachments for insert to authenticated
    with check (public.is_admin() or (public.is_member() and public.owns_attachment_parent(entry_id, report_id)));
  create policy member_update on public.shared_attachments for update to authenticated
    using (public.is_admin()) with check (public.is_admin());
  create policy member_delete on public.shared_attachments for delete to authenticated
    using (public.is_admin() or (public.is_member() and public.owns_attachment_parent(entry_id, report_id)));

  -- user master and settings: members read, administrators write
  -- (exception: everyone may record the last backup time)
  foreach t in array array['members', 'settings'] loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('drop policy if exists admin_insert on public.%I', t);
    execute format('drop policy if exists admin_update on public.%I', t);
    execute format('drop policy if exists admin_delete on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (public.is_member())', t);
    execute format('create policy admin_delete on public.%I for delete to authenticated using (public.is_admin())', t);
  end loop;
  create policy admin_insert on public.members for insert to authenticated with check (public.is_admin());
  create policy admin_update on public.members for update to authenticated using (public.is_admin()) with check (public.is_admin());
  create policy admin_insert on public.settings for insert to authenticated
    with check (public.is_admin() or (public.is_member() and key = 'last_backup_at'));
  create policy admin_update on public.settings for update to authenticated
    using (public.is_admin() or (public.is_member() and key = 'last_backup_at'))
    with check (public.is_admin() or (public.is_member() and key = 'last_backup_at'));

  -- history: read-only for members (rows are added by the audit trigger only)
  grant select on public.audit_log to authenticated;
  drop policy if exists member_read on public.audit_log;
  create policy member_read on public.audit_log for select to authenticated using (public.is_member());
end;
$$;

-- Created by Supabase when "Enable automatic RLS" is turned on in the project settings. It does not need to be
-- callable through the API by anyone (Supabase's security advisor flags it), so close it. Does nothing if the
-- function does not exist.
do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Usage statistics for the settings screen (members only).
-- ---------------------------------------------------------------------------
create or replace function public.usage_stats()
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_member() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return json_build_object(
    'db_bytes', pg_database_size(current_database()),
    'storage_bytes', coalesce((
      select sum((metadata ->> 'size')::bigint) from storage.objects where bucket_id = 'item-photos'
    ), 0),
    'photo_count', (select count(*) from public.item_photos)
  );
end;
$$;

revoke all on function public.usage_stats() from public, anon;
grant execute on function public.usage_stats() to authenticated;

-- Each person sets their own notification hour (the user master is otherwise written by administrators).
create or replace function public.set_my_notify_hour(p_hour integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_member() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_hour is not null and (p_hour < 0 or p_hour > 23) then
    raise exception 'hour must be 0-23' using errcode = '22023';
  end if;
  update public.members set notify_hour = p_hour where id = public.current_member_id();
end;
$$;
revoke all on function public.set_my_notify_hour(integer) from public, anon;
grant execute on function public.set_my_notify_hour(integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Storage: private bucket for item photos (JPEG only, max 10 MB per file).
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('item-photos', 'item-photos', false, 10485760, array['image/jpeg'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists item_photos_owner_select on storage.objects;
drop policy if exists item_photos_owner_insert on storage.objects;
drop policy if exists item_photos_owner_update on storage.objects;
drop policy if exists item_photos_owner_delete on storage.objects;

create policy item_photos_owner_select on storage.objects for select to authenticated
  using (bucket_id = 'item-photos' and public.is_member());
create policy item_photos_owner_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'item-photos' and public.is_member());
create policy item_photos_owner_update on storage.objects for update to authenticated
  using (bucket_id = 'item-photos' and public.is_member())
  with check (bucket_id = 'item-photos' and public.is_member());
create policy item_photos_owner_delete on storage.objects for delete to authenticated
  using (bucket_id = 'item-photos' and public.is_member());

-- Private bucket for evidence of the budget (PDF, JPEG, PNG, max 5 MB): everyone reads, administrators
-- add and remove.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('evidence', 'evidence', false, 5242880, array['application/pdf', 'image/jpeg', 'image/png'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists evidence_read on storage.objects;
drop policy if exists evidence_insert on storage.objects;
drop policy if exists evidence_delete on storage.objects;
create policy evidence_read on storage.objects for select to authenticated
  using (bucket_id = 'evidence' and public.is_member());
create policy evidence_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'evidence' and public.is_admin());
create policy evidence_delete on storage.objects for delete to authenticated
  using (bucket_id = 'evidence' and public.is_admin());

-- ---------------------------------------------------------------------------
-- お知らせ (2026-11-03): what the app sent to devices (kind 'system') and messages people write to each
-- other (kind 'message'), seen by everyone on one page. A message can be scheduled (deliver_at); the
-- GitHub Actions job pushes it to the devices of its recipients and sets delivered_at.
-- to_members: the recipients; empty = everyone. key: one system notice per alert (no duplicates).
-- ---------------------------------------------------------------------------
create table if not exists public.notices (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('system', 'message')),
  key text unique check (char_length(key) <= 200),
  from_member uuid references public.members (id) on delete set null,
  to_members uuid[] not null default '{}',
  title text not null check (char_length(title) between 1 and 100),
  body text not null default '' check (char_length(body) <= 1000),
  url text check (char_length(url) <= 300),
  deliver_at timestamptz not null default now(),
  delivered_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notices_deliver_at_idx on public.notices (deliver_at);
create table if not exists public.notice_reads (
  notice_id uuid not null references public.notices (id) on delete cascade,
  member_id uuid not null references public.members (id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (notice_id, member_id)
);
-- hidden: the person cleared it from their own list (2026-11-03)
alter table public.notice_reads add column if not exists hidden boolean not null default false;
do $$
declare
  t text;
begin
  foreach t in array array['notices', 'notice_reads'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
    execute format('grant select, insert, delete on public.%I to authenticated', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('drop policy if exists member_insert on public.%I', t);
    execute format('drop policy if exists member_delete on public.%I', t);
    execute format('drop policy if exists member_update on public.%I', t);
  end loop;
end;
$$;
grant update on public.notice_reads to authenticated;
-- everyone sees what was delivered; the sender also sees their scheduled messages
create policy member_read on public.notices for select to authenticated
  using (public.is_member() and (deliver_at <= now() or from_member = public.current_member_id()));
-- people only write messages, as themselves; system notices come from the job, and from administrators
-- when a bank statement import finds a low balance
create policy member_insert on public.notices for insert to authenticated
  with check (public.is_member() and (
    (kind = 'message' and from_member = public.current_member_id() and delivered_at is null)
    or (kind = 'system' and from_member is null and public.is_admin())));
-- a scheduled message can be cancelled by its sender until it is delivered
create policy member_delete on public.notices for delete to authenticated
  using (public.is_member() and kind = 'message' and from_member = public.current_member_id() and delivered_at is null);
-- read marks: everyone's are visible; each person adds and removes only their own
create policy member_read on public.notice_reads for select to authenticated using (public.is_member());
create policy member_insert on public.notice_reads for insert to authenticated
  with check (public.is_member() and member_id = public.current_member_id());
create policy member_delete on public.notice_reads for delete to authenticated
  using (public.is_member() and member_id = public.current_member_id());
create policy member_update on public.notice_reads for update to authenticated
  using (public.is_member() and member_id = public.current_member_id())
  with check (public.is_member() and member_id = public.current_member_id());

-- ---------------------------------------------------------------------------
-- 変更の通知と確認 (2026-11-03): a change of the budget, the ratios, the base amounts or the records of the
-- people (調整・立替・入金) becomes an お知らせ of kind 'change' for everyone, made here so that changes
-- made with SQL are not missed. Changes by the same person to the same thing within 10 minutes are one
-- お知らせ (a new line is added and everyone is asked again). Each person confirms it (acked_at); the job
-- reminds those who have not, once a day.
-- ---------------------------------------------------------------------------
alter table public.notices add column if not exists needs_ack boolean not null default false;
alter table public.notices drop constraint if exists notices_kind_check;
alter table public.notices add constraint notices_kind_check check (kind in ('system', 'message', 'change'));
alter table public.notice_reads add column if not exists acked_at timestamptz;

create or replace function public.yen_text(v bigint)
returns text language sql immutable set search_path = public as $$
  select case when v < 0 then '−' else '' end || to_char(abs(v), 'FM999,999,999,990') || '円';
$$;
create or replace function public.ym_text(ym text)
returns text language sql immutable set search_path = public as $$
  select case when ym is null then '' else split_part(ym, '-', 1) || '年' || ltrim(split_part(ym, '-', 2), '0') || '月' end;
$$;
create or replace function public.member_label(p uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select coalesce(nickname, name) from public.members where id = p), '（削除済み）');
$$;
-- the same for a key of a jsonb object (normally a member id)
create or replace function public.member_key_label(k text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select coalesce(nickname, name) from public.members where id::text = k), k);
$$;
-- {category or subcategory} {person} {percent}%・… of a category_ratios array
create or replace function public.category_ratios_text(v jsonb)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(string_agg(coalesce(nullif(r ->> 'subcategory', ''), r ->> 'category') || ' '
    || (select string_agg(public.member_key_label(e.key) || ' ' || e.value || '%', '・' order by e.value::numeric desc) from jsonb_each_text(r -> 'ratio') e)
    || coalesce('（' || public.ym_text(r ->> 'from') || 'から）', ''), '、'), 'なし')
  from jsonb_array_elements(coalesce(v, '[]'::jsonb)) r;
$$;

-- One signature only (2026-12-02: p_ref added): the 5-argument version is removed first, so that a call with 5
-- arguments is never ambiguous while this file runs. This first version is replaced below (変更の回覧).
drop function if exists public.record_change(text, integer, text, text, text);
create or replace function public.record_change(p_group text, p_year integer, p_title text, p_url text, p_line text, p_ref jsonb default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  actor uuid := public.current_member_id();
  k text := format('change:%s:%s:%s:%s', p_group, coalesce(p_year::text, '-'), coalesce(actor::text, 'app'), floor(extract(epoch from now()) / 600)::bigint);
  nid uuid;
begin
  if p_line is null or p_line = '' then return; end if;
  insert into public.notices (kind, key, from_member, to_members, title, body, url, needs_ack, deliver_at)
  values ('change', k, actor, '{}', left(p_title, 100), left(p_line, 1000), p_url, true, now())
  on conflict (key) do update
    set body = left(public.notices.body || E'\n' || excluded.body, 1000), delivered_at = null, deliver_at = now()
  returning id into nid;
  delete from public.notice_reads where notice_id = nid; -- asked again: unread and not confirmed
end;
$$;

create or replace function public.budgets_changed()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  y integer;
  line text;
  title text;
begin
  if tg_op = 'INSERT' then
    y := new.year; line := format('費目「%s」の予算 月%s（新規）', new.category, public.yen_text(new.monthly));
    title := format('%s年 %sの予算を追加 月%s', y, new.category, public.yen_text(new.monthly));
  elsif tg_op = 'DELETE' then
    y := old.year; line := format('費目「%s」の予算 月%s（削除）', old.category, public.yen_text(old.monthly));
    title := format('%s年 %sの予算を削除', y, old.category);
  else
    if new.monthly is not distinct from old.monthly and new.category = old.category then return null; end if;
    y := new.year; line := format('費目「%s」の予算 月%s → %s', new.category, public.yen_text(old.monthly), public.yen_text(new.monthly));
    title := format('%s年 %sの予算を変更 月%s → %s', y, new.category, public.yen_text(old.monthly), public.yen_text(new.monthly));
  end if;
  perform public.record_change('budget', y, '予算と負担率：' || title, format('#/flow/budget/%s', y), line);
  return null;
end;
$$;

create or replace function public.budget_years_changed()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  lines text[] := '{}';
  wage text;
begin
  if tg_op = 'DELETE' then
    perform public.record_change('budget', old.year, format('予算と負担率：%s年の予算・負担率を削除', old.year), format('#/flow/budget/%s', old.year), format('%s年の予算・負担率を削除', old.year));
    return null;
  end if;
  if tg_op = 'INSERT' or new.income_monthly is distinct from old.income_monthly then
    lines := lines || format('二人の負担額の合計 月%s', case when tg_op = 'INSERT' or old.income_monthly is null then coalesce(public.yen_text(new.income_monthly), '未設定')
      else public.yen_text(old.income_monthly) || ' → ' || coalesce(public.yen_text(new.income_monthly), '未設定') end);
  end if;
  if tg_op = 'INSERT' or new.ratio is distinct from old.ratio then
    select string_agg(public.member_key_label(k) || ' ' || coalesce(case when tg_op = 'UPDATE' then old.ratio ->> k end || ' → ', '') || coalesce(new.ratio ->> k, 'なし'), '・')
      into wage
      from (select jsonb_object_keys(coalesce(new.ratio, '{}'::jsonb)) k union select jsonb_object_keys(case when tg_op = 'UPDATE' then coalesce(old.ratio, '{}'::jsonb) else '{}'::jsonb end)) ks;
    if wage is not null then lines := lines || ('負担率のもとの値（賃金・千円）：' || wage); end if;
  end if;
  if (tg_op = 'INSERT' and jsonb_array_length(coalesce(new.category_ratios, '[]'::jsonb)) > 0)
     or (tg_op = 'UPDATE' and new.category_ratios is distinct from old.category_ratios) then
    lines := lines || ('費目ごとの負担率：' || public.category_ratios_text(new.category_ratios));
  end if;
  if array_length(lines, 1) is null then return null; end if;
  perform public.record_change('budget', new.year, format('予算と負担率：%s年の負担額・負担率を%s', new.year, case when tg_op = 'INSERT' then '設定' else '変更' end),
    format('#/flow/budget/%s', new.year), array_to_string(lines, E'\n'));
  return null;
end;
$$;

-- each person's base amount (基本 and other rules not tied to a contract)
create or replace function public.shared_rules_changed()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  r public.shared_rules := coalesce(new, old);
  period text;
  line text;
  y integer;
begin
  if r.contract_id is not null then return null; end if;
  y := split_part(case when tg_op = 'DELETE' then old.start_ym else new.start_ym end, '-', 1)::integer;
  period := public.ym_text(r.start_ym) || '〜' || coalesce(public.ym_text(r.end_ym), '');
  if tg_op = 'INSERT' then
    line := format('%sの%s 月%s（%s）', public.member_label(new.member_id), new.label, public.yen_text(new.amount), period);
  elsif tg_op = 'DELETE' then
    line := format('%sの%s 月%s（%s）を削除', public.member_label(old.member_id), old.label, public.yen_text(old.amount), period);
  else
    if new.amount = old.amount and new.start_ym = old.start_ym and new.end_ym is not distinct from old.end_ym and new.label = old.label and new.member_id = old.member_id then return null; end if;
    line := format('%sの%s 月%s（%s〜%s） → 月%s（%s）', public.member_label(new.member_id), new.label, public.yen_text(old.amount),
      public.ym_text(old.start_ym), coalesce(public.ym_text(old.end_ym), ''), public.yen_text(new.amount), period);
  end if;
  perform public.record_change('budget', y, format('予算と負担率：%sの%sを%s', public.member_label(r.member_id), r.label,
      case tg_op when 'INSERT' then '追加 月' || public.yen_text(new.amount) when 'DELETE' then '削除'
        else '変更 月' || public.yen_text(old.amount) || ' → ' || public.yen_text(new.amount) end),
    format('#/flow/budget/%s', y), line);
  return null;
end;
$$;

-- the records of the people: 調整, 立替 / 臨時の費目, 入金
create or replace function public.shared_entry_text(e public.shared_entries)
returns text language sql stable security definer set search_path = public as $$
  select format('%s %s %s「%s」 %s%s', public.member_label(e.member_id), public.ym_text(e.ym),
    case e.kind when 'deposit' then '入金' when 'adjust' then '調整' else case when e.amount < 0 then '立替' else '臨時の費目' end end,
    e.label, public.yen_text(e.amount), coalesce('（' || left(nullif(e.memo, ''), 40) || case when char_length(e.memo) > 40 then '…' else '' end || '）', ''));
$$;
create or replace function public.shared_entries_changed()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  e public.shared_entries := coalesce(new, old);
  what text := case e.kind when 'deposit' then '入金' when 'adjust' then '調整' else case when e.amount < 0 then '立替' else '臨時の費目' end end;
  line text;
  y integer;
  ym text;
begin
  -- recorded by the app from the bank statement (shared_entries.auto): nobody needs to be told (2026-12-17)
  if tg_op = 'INSERT' and new.auto then return null; end if;
  if tg_op = 'INSERT' then
    line := '追加：' || public.shared_entry_text(new); ym := new.ym;
  elsif tg_op = 'DELETE' then
    line := '削除：' || public.shared_entry_text(old); ym := old.ym;
  else
    if new.amount = old.amount and new.label = old.label and new.ym = old.ym and new.kind = old.kind and new.member_id = old.member_id
       and new.memo is not distinct from old.memo then return null; end if;
    line := '変更：' || public.shared_entry_text(old) || ' → ' || public.shared_entry_text(new); ym := new.ym;
  end if;
  y := split_part(ym, '-', 1)::integer;
  perform public.record_change('entries', y,
    format('個人の入金・立替：%sの%s%sを%s %s %s', public.member_label(e.member_id), what,
      case when e.label = what then '' else '「' || e.label || '」' end,
      case tg_op when 'INSERT' then '追加' when 'DELETE' then '削除' else '変更' end, public.ym_text(e.ym), public.yen_text(e.amount)),
    format('#/flow/member/%s', ym), line,
    jsonb_build_object('table', 'shared_entries', 'id', case when tg_op = 'DELETE' then old.id else new.id end));
  return null;
end;
$$;

-- 入金の報告 (a person says they paid, before the statement shows it): everyone confirms it too
create or replace function public.deposit_reports_changed()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  r public.deposit_reports := coalesce(new, old);
  txt text;
  line text;
begin
  txt := format('%s %s %s%s', public.member_label(r.member_id), to_char(r.paid_on, 'FMMM/FMDD'), public.yen_text(r.amount),
    coalesce('（' || left(nullif(r.memo, ''), 40) || case when char_length(r.memo) > 40 then '…' else '' end || '）', ''));
  if tg_op = 'INSERT' then
    line := '報告：' || txt;
  elsif tg_op = 'DELETE' then
    line := '取り消し：' || txt;
  else
    if new.amount = old.amount and new.paid_on = old.paid_on and new.member_id = old.member_id and new.memo is not distinct from old.memo then return null; end if;
    line := format('変更：%s %s %s → %s %s', public.member_label(old.member_id), to_char(old.paid_on, 'FMMM/FMDD'), public.yen_text(old.amount),
      to_char(new.paid_on, 'FMMM/FMDD'), public.yen_text(new.amount));
  end if;
  -- the お知らせ opens the month of the transfer (p_url); p_ref is the report itself
  perform public.record_change('reports', extract(year from r.paid_on)::integer,
    format('個人の入金・立替：%s %s %s', case tg_op when 'INSERT' then public.member_label(r.member_id) || 'が入金を報告'
        when 'DELETE' then public.member_label(r.member_id) || 'の入金の報告を取り消し' else public.member_label(r.member_id) || 'の入金の報告を変更' end,
      to_char(r.paid_on, 'FMMM/FMDD'), public.yen_text(r.amount)),
    format('#/flow/member/%s', to_char(r.paid_on, 'YYYY-MM')), line, jsonb_build_object('table', 'deposit_reports', 'id', r.id));
  return null;
end;
$$;

revoke all on function public.record_change(text, integer, text, text, text, jsonb) from public, anon, authenticated;
do $$
declare
  t text;
begin
  foreach t in array array['budgets', 'budget_years', 'shared_rules', 'shared_entries', 'deposit_reports'] loop
    execute format('drop trigger if exists %I_notify on public.%I', t, t);
    execute format('create trigger %I_notify after insert or update or delete on public.%I for each row execute function public.%I_changed()', t, t, t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- ワークフロー (2026-11-07): one mechanism for asking others (申請) and their answers (返事).
-- A type says when its content takes effect (timing: 'after' = it already did and people confirm it,
-- 'before' = only once approved), how people answer (reply: 'ack' = 確認しました, 'approve' = 承認・却下),
-- who answers (audience: 'all', 'chosen', 'counterpart' = the other person of the request) and what
-- happens once everyone agreed (action). Generic types (回覧, 相談・申請) change nothing in the app;
-- the others are tied to a feature. Requests are made and answered only through the functions below.
-- ---------------------------------------------------------------------------
create table if not exists public.workflow_types (
  key text primary key check (key ~ '^[a-z_]{1,40}$'),
  name text not null check (char_length(name) between 1 and 50),
  timing text not null check (timing in ('after', 'before')),
  reply text not null check (reply in ('ack', 'approve')),
  audience text not null check (audience in ('all', 'chosen', 'counterpart')),
  action text not null default 'none' check (action in ('none', 'chore_record', 'person_payment')),
  generic boolean not null default false, -- anyone may start one from the screen
  sort smallint not null default 0
);
insert into public.workflow_types (key, name, timing, reply, audience, action, generic, sort) values
  ('circular', '回覧', 'after', 'ack', 'chosen', 'none', true, 1),
  ('proposal', '相談・申請', 'before', 'approve', 'chosen', 'none', true, 2),
  ('chore_done', '家事の実施', 'before', 'approve', 'counterpart', 'chore_record', false, 3),
  ('payment', '個人間の支払い', 'before', 'approve', 'counterpart', 'person_payment', false, 4),
  ('change', '変更の回覧', 'after', 'ack', 'all', 'none', false, 5)
on conflict (key) do update set name = excluded.name, timing = excluded.timing, reply = excluded.reply, audience = excluded.audience,
  action = excluded.action, generic = excluded.generic, sort = excluded.sort;

create table if not exists public.workflow_requests (
  id uuid primary key default gen_random_uuid(),
  type_key text not null references public.workflow_types (key),
  key text unique check (char_length(key) <= 200), -- changes of the same person and thing within 10 minutes
  applicant uuid references public.members (id) on delete set null, -- null: the app (an import, SQL)
  title text not null check (char_length(title) between 1 and 100),
  body text not null default '' check (char_length(body) <= 2000),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  approvers uuid[] not null default '{}',
  status text not null default 'open' check (status in ('open', 'done', 'rejected', 'withdrawn', 'cancelled')),
  url text check (char_length(url) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_at timestamptz,
  pushed_at timestamptz,        -- the people who answer were told
  result_pushed_at timestamptz  -- the applicant was told the result
);
create index if not exists workflow_requests_status_idx on public.workflow_requests (status, created_at);
create table if not exists public.workflow_replies (
  request_id uuid not null references public.workflow_requests (id) on delete cascade,
  member_id uuid not null references public.members (id) on delete cascade,
  reply text not null check (reply in ('approved', 'rejected', 'acked')),
  comment text check (char_length(comment) <= 1000),
  replied_at timestamptz not null default now(),
  primary key (request_id, member_id)
);

-- 申請書 (2026-12-02): as in a general workflow system, each request is a document with a number (申請番号),
-- a history of what was done to it (workflow_events, with comments) and, for 変更の回覧, the records it is
-- about (payload.refs). 差し戻し: an approver sends it back to the applicant with a comment (status
-- 'returned'); the applicant corrects it and sends it again (再申請) or withdraws it.
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'workflow_requests' and column_name = 'seq') then
    alter table public.workflow_requests add column seq bigint;
    update public.workflow_requests r set seq = x.n
      from (select id, row_number() over (order by created_at, id) n from public.workflow_requests) x where x.id = r.id;
    alter table public.workflow_requests alter column seq set not null;
    alter table public.workflow_requests alter column seq add generated by default as identity;
    perform setval(pg_get_serial_sequence('public.workflow_requests', 'seq'), coalesce((select max(seq) from public.workflow_requests), 0) + 1, false);
    alter table public.workflow_requests add constraint workflow_requests_seq_key unique (seq);
  end if;
end;
$$;
alter table public.workflow_requests drop constraint if exists workflow_requests_status_check;
alter table public.workflow_requests add constraint workflow_requests_status_check
  check (status in ('open', 'returned', 'done', 'rejected', 'withdrawn', 'cancelled'));

create table if not exists public.workflow_events (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.workflow_requests (id) on delete cascade,
  member_id uuid references public.members (id) on delete set null, -- who did it (null: the app)
  action text not null check (action in ('submitted', 'resubmitted', 'acked', 'approved', 'rejected', 'returned',
                                         'withdrawn', 'cancelled', 'commented', 'changed')),
  comment text check (char_length(comment) <= 2000),
  created_at timestamptz not null default now(),
  pushed_at timestamptz -- a comment: when the others were told (the other actions are told by their request)
);
create index if not exists workflow_events_request_idx on public.workflow_events (request_id, created_at);

-- the history of the requests made before it (once): sent, the answers, and how it ended
do $$
begin
  if exists (select 1 from public.workflow_events) then return; end if;
  insert into public.workflow_events (request_id, member_id, action, created_at, pushed_at)
    select id, applicant, 'submitted', created_at, created_at from public.workflow_requests;
  insert into public.workflow_events (request_id, member_id, action, comment, created_at, pushed_at)
    select request_id, member_id, reply, comment, replied_at, replied_at from public.workflow_replies;
  insert into public.workflow_events (request_id, member_id, action, created_at, pushed_at)
    select id, applicant, status, coalesce(decided_at, updated_at), coalesce(decided_at, updated_at)
    from public.workflow_requests where status in ('withdrawn', 'cancelled');
end;
$$;

-- 家事の対価: who asks for a chore and pays for it (the assignee does it), and when to ask the assignee
alter table public.chores add column if not exists paid_by uuid references public.members (id) on delete set null;
alter table public.chores add column if not exists prompt_hour smallint check (prompt_hour between 0 and 23);
-- a chore done for its price (made when 家事の実施 is approved); value = the chore's value of one time then
create table if not exists public.chore_records (
  id uuid primary key default gen_random_uuid(),
  chore_id uuid references public.chores (id) on delete set null,
  chore_name text not null check (char_length(chore_name) between 1 and 200),
  member_id uuid not null references public.members (id) on delete restrict, -- did it
  payer_id uuid not null references public.members (id) on delete restrict,  -- pays for it
  done_on date not null,
  value integer not null check (value between 0 and 10000000),
  request_id uuid references public.workflow_requests (id) on delete set null,
  cancelled_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists chore_records_done_on_idx on public.chore_records (done_on);
-- money between two people outside the household (made when 個人間の支払い is approved)
create table if not exists public.person_payments (
  id uuid primary key default gen_random_uuid(),
  from_member uuid not null references public.members (id) on delete restrict,
  to_member uuid not null references public.members (id) on delete restrict,
  paid_on date not null,
  amount integer not null check (amount between 1 and 10000000),
  chore_id uuid references public.chores (id) on delete set null,
  memo text check (char_length(memo) <= 1000),
  request_id uuid references public.workflow_requests (id) on delete set null,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  check (from_member <> to_member)
);
create index if not exists person_payments_paid_on_idx on public.person_payments (paid_on);

do $$
declare
  t text;
begin
  foreach t in array array['workflow_types', 'workflow_requests', 'workflow_replies', 'workflow_events', 'chore_records', 'person_payments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (public.is_member())', t);
  end loop;
end;
$$;

-- The value of one time of a chore in yen (1 hour = 1,000円 × the adjustment), as the screens show it.
create or replace function public.chore_value(c public.chores)
returns integer language sql stable set search_path = public as $$
  select round(case when c.cycle = 'adhoc' then coalesce(c.points_override, 0)
    else coalesce(c.minutes, 0) / 60.0 * 1000 * coalesce(c.adjust, 1) end)::integer;
$$;

-- One line of a request's history (申請書の履歴), as the current member. A comment is pushed to the others
-- by the notify job (pushed_at null); the other actions are told through their request.
create or replace function public.wf_log(p_request uuid, p_action text, p_comment text)
returns void language sql security definer set search_path = public as $$
  -- clock_timestamp: the lines of one transaction (申請 and 「いいえ」, 差し戻し and a comment) keep their order
  insert into public.workflow_events (request_id, member_id, action, comment, created_at, pushed_at)
  values (p_request, public.current_member_id(), p_action, nullif(left(btrim(coalesce(p_comment, '')), 2000), ''),
          clock_timestamp(), case when p_action = 'commented' then null else now() end);
$$;
revoke all on function public.wf_log(uuid, text, text) from public, anon, authenticated;

-- The content of a request of a type, checked and completed (for 申請 and 再申請). p_payload: chore_done
-- {chore_id, date, skip?}; payment {from?, to, amount, paid_on, chore_id?, memo?}; circular / proposal {} with
-- p_approvers (empty = everyone else). p_self: the request sent again (its own day is not "already asked").
create or replace function public.wf_prepare(p_type text, p_title text, p_body text, p_payload jsonb, p_approvers uuid[], p_self uuid,
  out o_title text, out o_body text, out o_payload jsonb, out o_approvers uuid[], out o_status text)
language plpgsql security definer set search_path = public as $$
declare
  me uuid := public.current_member_id();
  t public.workflow_types;
  c public.chores;
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_amount integer;
begin
  o_title := nullif(btrim(coalesce(p_title, '')), '');
  o_body := coalesce(p_body, '');
  o_status := 'open';
  if me is null then raise exception 'not a member' using errcode = '42501'; end if;
  select * into t from public.workflow_types where key = p_type;
  if not found then raise exception 'unknown workflow type %', p_type using errcode = '22023'; end if;
  if t.generic then
    if o_title is null then raise exception 'title required' using errcode = '22023'; end if;
    select coalesce(array_agg(m.id), '{}') into o_approvers from public.members m
      where m.active and m.email is not null and m.id <> me
        and (coalesce(cardinality(p_approvers), 0) = 0 or m.id = any (p_approvers));
    if cardinality(o_approvers) = 0 then raise exception 'no one to ask' using errcode = '22023'; end if;
    o_payload := '{}'::jsonb;
  elsif p_type = 'chore_done' then
    select * into c from public.chores ch where ch.id = (v_payload ->> 'chore_id')::uuid and ch.status = 'active';
    if not found or c.paid_by is null or c.assignee_type <> 'member' or c.assignee_id is null then
      raise exception 'not a chore done for its price' using errcode = '22023';
    end if;
    if c.assignee_id <> me and not public.is_admin() then raise exception 'only the assignee asks' using errcode = '42501'; end if;
    if (v_payload ->> 'date') !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'date required' using errcode = '22023'; end if;
    -- one answer of a chore and day at a time: two answers sent at once (「いいえ」 and a 申請書 in the same
    -- millisecond, 2026-12-08) wait for each other, so the second one sees the first (2026-12-16)
    perform pg_advisory_xact_lock(hashtextextended(format('chore_done:%s:%s', c.id, v_payload ->> 'date'), 0));
    -- one 申請書 a day (waiting, sent back or done) and one 「いいえ」. After a 「いいえ」 a 申請書 for that day
    -- is sent only on purpose (after_skip: 「やっぱりやった」), never by an answer that crossed it (2026-12-16).
    if exists (select 1 from public.workflow_requests r where r.type_key = 'chore_done'
               and r.payload ->> 'chore_id' = c.id::text and r.payload ->> 'date' = v_payload ->> 'date'
               and (p_self is null or r.id <> p_self)
               and (r.status in ('open', 'returned', 'done')
                    or (r.status = 'withdrawn' and (r.payload ->> 'skip')::boolean is true
                        and (coalesce((v_payload ->> 'skip')::boolean, false)
                             or (p_self is null and not coalesce((v_payload ->> 'after_skip')::boolean, false)))))) then
      raise exception 'already answered for this day' using errcode = '23505';
    end if;
    o_payload := jsonb_build_object('chore_id', c.id, 'date', v_payload ->> 'date', 'skip', coalesce((v_payload ->> 'skip')::boolean, false),
      'member_id', c.assignee_id, 'payer_id', c.paid_by, 'value', public.chore_value(c));
    o_approvers := array[c.paid_by];
    -- a day before today (asked afterwards): やりました
    o_title := format('%s「%s」を%s（%s）', public.member_label(c.assignee_id), c.name,
      case when (o_payload ->> 'date')::date < (now() at time zone 'Asia/Tokyo')::date then 'やりました' else 'やります' end,
      to_char((o_payload ->> 'date')::date, 'FMMM/FMDD'));
    if (o_payload ->> 'skip')::boolean then -- 「いいえ」: kept so that no one asks again that day
      o_status := 'withdrawn';
      o_title := format('%s「%s」は今日はやりません（%s）', public.member_label(c.assignee_id), c.name, to_char((o_payload ->> 'date')::date, 'FMMM/FMDD'));
    end if;
  elsif p_type = 'payment' then
    v_amount := (v_payload ->> 'amount')::integer;
    if v_amount is null or v_amount < 1 or v_amount > 10000000 then raise exception 'amount 1-10000000' using errcode = '22023'; end if;
    if (v_payload ->> 'paid_on') !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'paid_on required' using errcode = '22023'; end if;
    if (v_payload ->> 'to') is null or (v_payload ->> 'to')::uuid = me and not public.is_admin() then raise exception 'to required' using errcode = '22023'; end if;
    o_payload := jsonb_build_object('from', coalesce((v_payload ->> 'from')::uuid, me), 'to', (v_payload ->> 'to')::uuid, 'amount', v_amount,
      'paid_on', v_payload ->> 'paid_on', 'chore_id', v_payload -> 'chore_id', 'memo', left(coalesce(v_payload ->> 'memo', ''), 1000));
    if (o_payload ->> 'from')::uuid <> me and not public.is_admin() then raise exception 'only the payer reports' using errcode = '42501'; end if;
    if (o_payload ->> 'from') = (o_payload ->> 'to') then raise exception 'to the same person' using errcode = '22023'; end if;
    o_approvers := array[(o_payload ->> 'to')::uuid];
    o_title := format('%sから%sへ %sを払いました（%s）', public.member_label((o_payload ->> 'from')::uuid), public.member_label((o_payload ->> 'to')::uuid),
      public.yen_text(v_amount), to_char((o_payload ->> 'paid_on')::date, 'FMMM/FMDD'));
    o_body := coalesce(nullif(o_payload ->> 'memo', ''), o_body);
  else
    raise exception 'this type is not started by hand' using errcode = '42501';
  end if;
end;
$$;
revoke all on function public.wf_prepare(text, text, text, jsonb, uuid[], uuid) from public, anon, authenticated;

-- 申請: returns the new request's id (see wf_prepare for the arguments).
create or replace function public.wf_submit(p_type text, p_title text, p_body text, p_payload jsonb, p_approvers uuid[])
returns uuid language plpgsql security definer set search_path = public as $$
declare
  p record;
  rid uuid;
begin
  select * into p from public.wf_prepare(p_type, p_title, p_body, p_payload, p_approvers, null);
  insert into public.workflow_requests (type_key, applicant, title, body, payload, approvers, status, url, decided_at)
  values (p_type, public.current_member_id(), left(p.o_title, 100), left(p.o_body, 2000), p.o_payload, p.o_approvers, p.o_status, '#/workflow',
          case when p.o_status = 'open' then null else now() end)
  returning id into rid;
  perform public.wf_log(rid, 'submitted', null);
  if p.o_status = 'withdrawn' then perform public.wf_log(rid, 'withdrawn', null); end if;
  return rid;
end;
$$;

-- 再申請: the applicant (or an administrator) corrects a request that was sent back and sends it again; everyone
-- answers again (the earlier answers stay in the history).
create or replace function public.wf_resubmit(p_request uuid, p_title text, p_body text, p_payload jsonb, p_comment text)
returns void language plpgsql security definer set search_path = public as $$
declare
  me uuid := public.current_member_id();
  r public.workflow_requests;
  p record;
begin
  select * into r from public.workflow_requests where id = p_request for update;
  if not found then raise exception 'no such request' using errcode = '22023'; end if;
  if me is null or (r.applicant is distinct from me and not public.is_admin()) then raise exception 'not yours' using errcode = '42501'; end if;
  if r.status <> 'returned' then raise exception 'not sent back' using errcode = '22023'; end if;
  select * into p from public.wf_prepare(r.type_key, p_title, p_body, p_payload, r.approvers, r.id);
  if p.o_status <> 'open' then raise exception 'cannot send this again' using errcode = '22023'; end if;
  update public.workflow_requests
    set title = left(p.o_title, 100), body = left(p.o_body, 2000), payload = p.o_payload, approvers = p.o_approvers,
        status = 'open', decided_at = null, pushed_at = null, result_pushed_at = null, updated_at = now()
    where id = r.id;
  delete from public.workflow_replies where request_id = r.id;
  perform public.wf_log(r.id, 'resubmitted', p_comment);
end;
$$;

-- コメント: the applicant, those who answer it, or an administrator; pushed to the others.
create or replace function public.wf_comment(p_request uuid, p_comment text)
returns void language plpgsql security definer set search_path = public as $$
declare
  me uuid := public.current_member_id();
  r public.workflow_requests;
  v_comment text := btrim(coalesce(p_comment, ''));
begin
  select * into r from public.workflow_requests where id = p_request;
  if not found then raise exception 'no such request' using errcode = '22023'; end if;
  if me is null or not (r.applicant is not distinct from me or me = any (r.approvers) or public.is_admin()) then
    raise exception 'not asked' using errcode = '42501';
  end if;
  if v_comment = '' then raise exception 'comment required' using errcode = '22023'; end if;
  if char_length(v_comment) > 1000 then raise exception 'comment too long' using errcode = '22023'; end if;
  perform public.wf_log(r.id, 'commented', v_comment);
end;
$$;

-- 返事: p_reply 'approved' | 'rejected' | 'returned' | 'acked'. Once everyone agreed the request is done and
-- its action runs; one 却下 ends it; 差し戻し (with a comment) gives it back to the applicant.
create or replace function public.wf_reply(p_request uuid, p_reply text, p_comment text)
returns text language plpgsql security definer set search_path = public as $$
declare
  me uuid := public.current_member_id();
  r public.workflow_requests;
  t public.workflow_types;
  answered integer;
begin
  select * into r from public.workflow_requests where id = p_request for update;
  if not found then raise exception 'no such request' using errcode = '22023'; end if;
  select * into t from public.workflow_types where key = r.type_key;
  if me is null or not (me = any (r.approvers)) then raise exception 'not asked' using errcode = '42501'; end if;
  if r.status <> 'open' then raise exception 'already decided' using errcode = '22023'; end if;
  if (t.reply = 'ack' and p_reply <> 'acked') or (t.reply = 'approve' and p_reply not in ('approved', 'rejected', 'returned')) then
    raise exception 'reply % not for this type', p_reply using errcode = '22023';
  end if;
  -- 差し戻し and 却下 tell why (2026-12-16: a 却下 without a reason left the applicant guessing)
  if p_reply in ('returned', 'rejected') and btrim(coalesce(p_comment, '')) = '' then raise exception 'comment required' using errcode = '22023'; end if;
  if p_reply = 'returned' then
    update public.workflow_requests set status = 'returned', updated_at = now(), result_pushed_at = null where id = r.id;
    perform public.wf_log(r.id, 'returned', left(p_comment, 1000));
    return 'returned';
  end if;
  insert into public.workflow_replies (request_id, member_id, reply, comment) values (r.id, me, p_reply, nullif(left(btrim(coalesce(p_comment, '')), 1000), ''))
  on conflict (request_id, member_id) do update set reply = excluded.reply, comment = excluded.comment, replied_at = now();
  perform public.wf_log(r.id, p_reply, left(p_comment, 1000));
  if p_reply = 'rejected' then
    update public.workflow_requests set status = 'rejected', decided_at = now(), updated_at = now() where id = r.id;
    return 'rejected';
  end if;
  select count(*) into answered from public.workflow_replies where request_id = r.id and member_id = any (r.approvers) and reply in ('approved', 'acked');
  if answered < cardinality(r.approvers) then return 'open'; end if;
  update public.workflow_requests set status = 'done', decided_at = now(), updated_at = now() where id = r.id;
  if t.action = 'chore_record' then
    insert into public.chore_records (chore_id, chore_name, member_id, payer_id, done_on, value, request_id)
    select (r.payload ->> 'chore_id')::uuid, coalesce((select name from public.chores where id = (r.payload ->> 'chore_id')::uuid), '（削除された家事）'),
      (r.payload ->> 'member_id')::uuid, (r.payload ->> 'payer_id')::uuid, (r.payload ->> 'date')::date, (r.payload ->> 'value')::integer, r.id;
  elsif t.action = 'person_payment' then
    insert into public.person_payments (from_member, to_member, paid_on, amount, chore_id, memo, request_id)
    values ((r.payload ->> 'from')::uuid, (r.payload ->> 'to')::uuid, (r.payload ->> 'paid_on')::date, (r.payload ->> 'amount')::integer,
      nullif(r.payload ->> 'chore_id', '')::uuid, nullif(r.payload ->> 'memo', ''), r.id);
  end if;
  return 'done';
end;
$$;

-- 取り下げ (the applicant, while it waits or was sent back) and 取り消し (a done 家事の実施 or 支払い: the
-- applicant or an administrator; what it made no longer counts).
create or replace function public.wf_withdraw(p_request uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  me uuid := public.current_member_id();
  r public.workflow_requests;
begin
  select * into r from public.workflow_requests where id = p_request for update;
  if not found then raise exception 'no such request' using errcode = '22023'; end if;
  if me is null or (r.applicant is distinct from me and not public.is_admin()) then raise exception 'not yours' using errcode = '42501'; end if;
  if r.status in ('open', 'returned') then
    update public.workflow_requests set status = 'withdrawn', decided_at = now(), updated_at = now(), result_pushed_at = now() where id = r.id;
    perform public.wf_log(r.id, 'withdrawn', null);
  elsif r.status = 'done' and r.type_key in ('chore_done', 'payment') then
    update public.workflow_requests set status = 'cancelled', decided_at = now(), updated_at = now(), result_pushed_at = null where id = r.id;
    update public.chore_records set cancelled_at = now() where request_id = r.id;
    update public.person_payments set cancelled_at = now() where request_id = r.id;
    perform public.wf_log(r.id, 'cancelled', null);
  else
    raise exception 'cannot withdraw' using errcode = '22023';
  end if;
end;
$$;
revoke all on function public.wf_submit(text, text, text, jsonb, uuid[]) from public, anon;
revoke all on function public.wf_reply(uuid, text, text) from public, anon;
revoke all on function public.wf_withdraw(uuid) from public, anon;
revoke all on function public.wf_resubmit(uuid, text, text, jsonb, text) from public, anon;
revoke all on function public.wf_comment(uuid, text) from public, anon;
grant execute on function public.wf_submit(text, text, text, jsonb, uuid[]) to authenticated;
grant execute on function public.wf_reply(uuid, text, text) to authenticated;
grant execute on function public.wf_withdraw(uuid) to authenticated;
grant execute on function public.wf_resubmit(uuid, text, text, jsonb, text) to authenticated;
grant execute on function public.wf_comment(uuid, text) to authenticated;

-- Attachments of a workflow request (2026-11-15; e.g. the transfer screen of 個人間の支払い): images in the
-- item-photos bucket. Everyone reads; the one who sent the request adds or removes them while it waits
-- (administrators always), up to 3 per request.
create table if not exists public.workflow_attachments (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.workflow_requests (id) on delete cascade,
  path text not null unique check (char_length(path) <= 300),
  thumb_path text not null unique check (char_length(thumb_path) <= 300),
  bytes integer not null default 0 check (bytes >= 0),
  created_at timestamptz not null default now(),
  created_by uuid default public.current_member_id() references public.members (id) on delete set null
);
create index if not exists workflow_attachments_request_idx on public.workflow_attachments (request_id);

-- whether the current member sent this request and it still waits (or was sent back to be corrected)
create or replace function public.owns_open_request(p_request uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select r.applicant = public.current_member_id() and r.status in ('open', 'returned')
                   from public.workflow_requests r where r.id = p_request), false);
$$;
revoke all on function public.owns_open_request(uuid) from public, anon;
grant execute on function public.owns_open_request(uuid) to authenticated;

alter table public.workflow_attachments enable row level security;
revoke all on public.workflow_attachments from anon, authenticated;
grant select, insert, delete on public.workflow_attachments to authenticated;
grant select, insert, update, delete on public.workflow_attachments to service_role;
drop policy if exists member_read on public.workflow_attachments;
drop policy if exists member_insert on public.workflow_attachments;
drop policy if exists member_delete on public.workflow_attachments;
create policy member_read on public.workflow_attachments for select to authenticated
  using (public.is_member());
create policy member_insert on public.workflow_attachments for insert to authenticated
  with check ((public.is_admin() or (public.is_member() and public.owns_open_request(request_id)))
    and (select count(*) from public.workflow_attachments a where a.request_id = workflow_attachments.request_id) < 3);
create policy member_delete on public.workflow_attachments for delete to authenticated
  using (public.is_admin() or (public.is_member() and public.owns_open_request(request_id)));

-- 変更のお知らせ (2026-12-17): a change made directly (by a person or SQL) becomes an お知らせ of kind 'change' for
-- the others (public.change_checkers), with nothing to answer: it already took effect, people only need to know.
-- The title starts with the screen (「予算と負担率：」「個人の入金・立替：」) and says what changed; changes of the same
-- person and thing within 10 minutes are one お知らせ (「…：3件の変更」, a line each, unread again).
-- Until then (2026-12-02 .. 12-16) they were a request of type 'change' (変更の回覧) that everyone confirmed;
-- those requests stay as history. Before that (2026-11-03) an お知らせ that needed a confirmation (needs_ack).
-- p_ref (2026-12-02): the record changed, {table, id}; the 変更の回覧 kept it to open the record, the お知らせ links
-- the screen (p_url) instead. Who is told (2026-12-16, public.change_checkers): the others, people only. Not who
-- made the change (they know it), and not the administrator's account, which nobody opens.
create or replace function public.change_checkers(p_actor uuid)
returns uuid[] language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(m.id order by m.created_at), '{}') from public.members m
    where m.active and m.email is not null and m.id is distinct from p_actor
      and (m.role <> 'admin' or not exists (select 1 from public.members x where x.active and x.email is not null and x.role <> 'admin' and x.id is distinct from p_actor));
$$;
revoke all on function public.change_checkers(uuid) from public, anon, authenticated;

create or replace function public.record_change(p_group text, p_year integer, p_title text, p_url text, p_line text, p_ref jsonb default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  actor uuid := public.current_member_id();
  k text := format('change:%s:%s:%s:%s', p_group, coalesce(p_year::text, '-'), coalesce(actor::text, 'app'), floor(extract(epoch from now()) / 600)::bigint);
  others uuid[] := public.change_checkers(actor);
  nid uuid;
begin
  if p_line is null or p_line = '' or cardinality(others) = 0 then return; end if;
  insert into public.notices (kind, key, from_member, to_members, title, body, url, needs_ack, deliver_at, delivered_at)
  values ('change', k, actor, others, left(p_title, 100), left(p_line, 1000), p_url, false, now(), now())
  on conflict (key) do update
    set title = left(split_part(public.notices.title, '：', 1) || '：'
                     || (cardinality(string_to_array(public.notices.body, E'\n')) + cardinality(string_to_array(excluded.body, E'\n'))) || '件の変更', 100),
        body = left(public.notices.body || E'\n' || excluded.body, 1000), to_members = excluded.to_members,
        deliver_at = now(), delivered_at = now()
  returning id into nid;
  delete from public.notice_reads where notice_id = nid; -- unread again
end;
$$;
revoke all on function public.record_change(text, integer, text, text, text, jsonb) from public, anon, authenticated;

-- the 変更の回覧 still waiting (2026-12-16): asked only of public.change_checkers; done when they all confirmed
do $$
declare
  r public.workflow_requests;
  who uuid[];
begin
  for r in select * from public.workflow_requests where type_key = 'change' and status = 'open' loop
    who := public.change_checkers(r.applicant);
    if who is distinct from r.approvers then
      update public.workflow_requests set approvers = who where id = r.id;
    end if;
    if (select count(*) from public.workflow_replies x where x.request_id = r.id and x.member_id = any (who) and x.reply = 'acked') >= cardinality(who) then
      update public.workflow_requests set status = 'done', decided_at = now(), updated_at = now(), result_pushed_at = now() where id = r.id;
    end if;
  end loop;
end;
$$;

-- the 確認待ち of the お知らせ move to 変更の回覧 (once; the お知らせ of kind 'change' are removed)
do $$
declare
  n public.notices;
  rid uuid;
  everyone uuid[];
begin
  select coalesce(array_agg(id), '{}') into everyone from public.members where active and email is not null;
  for n in select * from public.notices where kind = 'change' and needs_ack loop
    insert into public.workflow_requests (type_key, key, applicant, title, body, approvers, url, created_at, pushed_at,
      status, decided_at)
    values ('change', n.key, n.from_member, n.title, n.body, everyone, n.url, n.created_at, coalesce(n.delivered_at, now()),
      case when (select count(*) from public.notice_reads x where x.notice_id = n.id and x.acked_at is not null and x.member_id = any (everyone)) >= cardinality(everyone) then 'done' else 'open' end,
      case when (select count(*) from public.notice_reads x where x.notice_id = n.id and x.acked_at is not null and x.member_id = any (everyone)) >= cardinality(everyone) then now() end)
    on conflict (key) do nothing
    returning id into rid;
    if rid is not null then
      insert into public.workflow_replies (request_id, member_id, reply, replied_at)
      select rid, x.member_id, 'acked', x.acked_at from public.notice_reads x where x.notice_id = n.id and x.acked_at is not null
      on conflict do nothing;
    end if;
    delete from public.notices where id = n.id;
  end loop;
end;
$$;

-- 変更の回覧 ends (2026-12-17): the ones still waiting are cancelled, with nothing pushed (result_pushed_at), so
-- nobody is asked to confirm them any more. They stay as history in 申請 → すべて.
do $$
declare
  r public.workflow_requests;
begin
  for r in select * from public.workflow_requests where type_key = 'change' and status = 'open' loop
    update public.workflow_requests set status = 'cancelled', decided_at = now(), updated_at = now(), result_pushed_at = now() where id = r.id;
    perform public.wf_log(r.id, 'cancelled', '変更の回覧をやめ、確認のいらないお知らせに変えたため');
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Removal of the single-owner version. Run this section only after logging in with the new
-- version has been confirmed (on a new project it does nothing).
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['accounts', 'cards', 'contracts', 'items', 'memberships'] loop
    execute format('alter table public.%I drop column if exists holder', t);
  end loop;
end;
$$;
delete from public.settings where key = 'members';
drop function if exists public.is_app_owner();
drop table if exists public.app_owner;
