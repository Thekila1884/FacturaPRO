create table if not exists public.facturapro_admin (
    id boolean primary key default true check (id = true),
    username text not null unique,
    salt text not null,
    password_hash text not null,
    created_at timestamptz not null default now()
);

create table if not exists public.facturapro_companies (
    id text primary key,
    name text not null,
    plan text not null default 'basic' check (plan in ('basic', 'professional', 'enterprise')),
    created_at timestamptz not null default now()
);

create table if not exists public.facturapro_settings (
    key text primary key,
    value jsonb not null
);

create table if not exists public.facturapro_invoices (
    id text primary key,
    number text not null,
    payload jsonb not null,
    updated_at timestamptz not null default now()
);

create table if not exists public.facturapro_invoice_sequences (
    empresa_id text primary key references public.facturapro_companies(id) on delete cascade,
    last_value bigint not null default 0 check (last_value >= 0)
);

create table if not exists public.facturapro_sessions (
    token_hash text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
);

create table if not exists public.facturapro_login_attempts (
    attempt_key text primary key check (attempt_key ~ '^[0-9a-f]{64}$'),
    failures integer not null default 0,
    window_started_at timestamptz not null,
    blocked_until timestamptz
);

create table if not exists public.facturapro_memberships (
    user_id uuid not null references auth.users(id) on delete cascade,
    empresa_id text not null references public.facturapro_companies(id) on delete cascade,
    email text not null,
    role text not null check (role in ('owner', 'admin', 'member')),
    created_at timestamptz not null default now(),
    primary key (user_id, empresa_id)
);

insert into public.facturapro_companies (id, name)
select 'legacy-company', coalesce(
    (select value->>'name' from public.facturapro_settings where key = 'issuer' limit 1),
    'Empresa migrada'
)
where exists (select 1 from public.facturapro_admin)
   or exists (select 1 from public.facturapro_settings)
   or exists (select 1 from public.facturapro_invoices)
on conflict (id) do nothing;

alter table public.facturapro_companies
    add column if not exists plan text not null default 'basic';
alter table public.facturapro_companies
    drop constraint if exists facturapro_companies_plan_check;
alter table public.facturapro_companies
    add constraint facturapro_companies_plan_check
    check (plan in ('basic', 'professional', 'enterprise'));
alter table public.facturapro_memberships add column if not exists email text;
update public.facturapro_memberships
set email = auth.users.email
from auth.users
where facturapro_memberships.user_id = auth.users.id
  and facturapro_memberships.email is null;
alter table public.facturapro_memberships alter column email set not null;

alter table public.facturapro_settings add column if not exists empresa_id text;
update public.facturapro_settings set empresa_id = 'legacy-company' where empresa_id is null;
alter table public.facturapro_settings alter column empresa_id set not null;
alter table public.facturapro_settings drop constraint if exists facturapro_settings_pkey;
alter table public.facturapro_settings
    add constraint facturapro_settings_pkey primary key (empresa_id, key);
alter table public.facturapro_settings
    drop constraint if exists facturapro_settings_empresa_id_fkey;
alter table public.facturapro_settings
    add constraint facturapro_settings_empresa_id_fkey
    foreign key (empresa_id) references public.facturapro_companies(id) on delete cascade;

alter table public.facturapro_invoices add column if not exists empresa_id text;
update public.facturapro_invoices set empresa_id = 'legacy-company' where empresa_id is null;
alter table public.facturapro_invoices alter column empresa_id set not null;
alter table public.facturapro_invoices drop constraint if exists facturapro_invoices_pkey;
alter table public.facturapro_invoices
    add constraint facturapro_invoices_pkey primary key (empresa_id, id);
alter table public.facturapro_invoices
    drop constraint if exists facturapro_invoices_empresa_id_fkey;
alter table public.facturapro_invoices
    add constraint facturapro_invoices_empresa_id_fkey
    foreign key (empresa_id) references public.facturapro_companies(id) on delete cascade;

alter table public.facturapro_invoice_sequences enable row level security;

drop index if exists public.facturapro_invoices_updated_at_idx;
create index if not exists facturapro_invoices_updated_at_idx
    on public.facturapro_invoices (empresa_id, updated_at desc);
create index if not exists facturapro_sessions_expires_at_idx
    on public.facturapro_sessions (expires_at);

alter table public.facturapro_admin enable row level security;
alter table public.facturapro_companies enable row level security;
alter table public.facturapro_memberships enable row level security;
alter table public.facturapro_settings enable row level security;
alter table public.facturapro_invoices enable row level security;
alter table public.facturapro_invoice_sequences enable row level security;
alter table public.facturapro_sessions enable row level security;
alter table public.facturapro_login_attempts enable row level security;

create or replace function public.facturapro_has_company_access(p_empresa_id text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (
        select 1
        from public.facturapro_memberships
        where user_id = auth.uid()
          and empresa_id = p_empresa_id
    );
$$;

create or replace function public.facturapro_next_contract_invoice_number(p_empresa_id text)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    next_number bigint;
begin
    if coalesce(auth.role(), '') <> 'service_role'
        and not public.facturapro_has_company_access(p_empresa_id) then
        raise exception 'Company access denied' using errcode = '42501';
    end if;

    insert into public.facturapro_invoice_sequences (empresa_id, last_value)
    select p_empresa_id, greatest(
        coalesce(max((substring(number from '^C-FAC-([0-9]+)-'))::bigint), 0) + 1,
        1
    )
    from public.facturapro_invoices
    where empresa_id = p_empresa_id
    on conflict (empresa_id) do update
        set last_value = greatest(
            public.facturapro_invoice_sequences.last_value,
            excluded.last_value
        ) + 1
    returning last_value into next_number;

    return next_number;
end;
$$;

create or replace function public.facturapro_has_company_role(p_empresa_id text, p_roles text[])
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (
        select 1
        from public.facturapro_memberships
        where user_id = auth.uid()
          and empresa_id = p_empresa_id
          and role = any(p_roles)
    );
$$;

drop policy if exists facturapro_companies_member_select on public.facturapro_companies;
create policy facturapro_companies_member_select
    on public.facturapro_companies for select to authenticated
    using (public.facturapro_has_company_access(id));

drop policy if exists facturapro_memberships_company_select on public.facturapro_memberships;
create policy facturapro_memberships_company_select
    on public.facturapro_memberships for select to authenticated
    using (
        user_id = auth.uid()
        or public.facturapro_has_company_role(empresa_id, array['owner', 'admin'])
    );

drop policy if exists facturapro_settings_company_access on public.facturapro_settings;
create policy facturapro_settings_company_access
    on public.facturapro_settings for all to authenticated
    using (public.facturapro_has_company_access(empresa_id))
    with check (public.facturapro_has_company_access(empresa_id));

drop policy if exists facturapro_invoices_company_access on public.facturapro_invoices;
create policy facturapro_invoices_company_access
    on public.facturapro_invoices for all to authenticated
    using (public.facturapro_has_company_access(empresa_id))
    with check (public.facturapro_has_company_access(empresa_id));

revoke all on public.facturapro_admin, public.facturapro_settings, public.facturapro_invoices,
    public.facturapro_sessions, public.facturapro_login_attempts
    from public, anon, authenticated;
revoke all on public.facturapro_invoice_sequences from public, anon, authenticated;
revoke all on public.facturapro_companies, public.facturapro_memberships
    from public, anon, authenticated;
grant select on public.facturapro_companies, public.facturapro_memberships to authenticated;
grant select, insert, update, delete on public.facturapro_settings, public.facturapro_invoices
    to authenticated;
grant all on public.facturapro_admin, public.facturapro_settings, public.facturapro_invoices,
    public.facturapro_sessions, public.facturapro_login_attempts,
    public.facturapro_companies, public.facturapro_memberships, public.facturapro_invoice_sequences
    to service_role;
revoke all on function public.facturapro_has_company_access(text) from public, anon;
revoke all on function public.facturapro_has_company_role(text, text[]) from public, anon;
revoke all on function public.facturapro_next_contract_invoice_number(text) from public, anon;
grant execute on function public.facturapro_has_company_access(text) to authenticated;
grant execute on function public.facturapro_has_company_role(text, text[]) to authenticated;
grant execute on function public.facturapro_next_contract_invoice_number(text) to authenticated, service_role;

create or replace function public.facturapro_login_is_blocked(p_attempt_key text)
returns boolean
language sql
security definer
set search_path = public, pg_temp
as $$
    select coalesce((
        select blocked_until > now()
        from public.facturapro_login_attempts
        where attempt_key = p_attempt_key
    ), false);
$$;

create or replace function public.facturapro_login_failure(p_attempt_key text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    current_attempt public.facturapro_login_attempts%rowtype;
begin
    insert into public.facturapro_login_attempts (attempt_key, failures, window_started_at)
    values (p_attempt_key, 0, now())
    on conflict (attempt_key) do nothing;

    select * into current_attempt
    from public.facturapro_login_attempts
    where attempt_key = p_attempt_key
    for update;

    if current_attempt.window_started_at <= now() - interval '15 minutes' then
        update public.facturapro_login_attempts
        set failures = 1, window_started_at = now(), blocked_until = null
        where attempt_key = p_attempt_key;
    else
        update public.facturapro_login_attempts
        set failures = current_attempt.failures + 1,
            blocked_until = case
                when current_attempt.failures + 1 >= 5 then now() + interval '15 minutes'
                else current_attempt.blocked_until
            end
        where attempt_key = p_attempt_key;
    end if;
end;
$$;

create or replace function public.facturapro_login_success(p_attempt_key text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
    delete from public.facturapro_login_attempts where attempt_key = p_attempt_key;
$$;

revoke all on function public.facturapro_login_is_blocked(text) from public, anon, authenticated;
revoke all on function public.facturapro_login_failure(text) from public, anon, authenticated;
revoke all on function public.facturapro_login_success(text) from public, anon, authenticated;
grant execute on function public.facturapro_login_is_blocked(text) to service_role;
grant execute on function public.facturapro_login_failure(text) to service_role;
grant execute on function public.facturapro_login_success(text) to service_role;

notify pgrst, 'reload schema';
