-- Comprueba las políticas de verificación contra un Postgres local.
-- El arnés de pytest inserta aquí la migración (marcador de abajo).
-- No se ejecuta en Supabase.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end $$;

create schema if not exists auth;

create table if not exists public._jwt (
  id int primary key,
  sub text,
  role text
);
insert into public._jwt (id, sub, role) values (1, '', 'anon')
on conflict (id) do update set sub = '', role = 'anon';

create or replace function public._as(p_sub text, p_role text)
returns void
language sql
security definer
set search_path = public
as $$
  update public._jwt set sub = coalesce(p_sub, ''), role = p_role where id = 1;
$$;
revoke all on function public._as(text, text) from public;

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(sub, '')::uuid from public._jwt where id = 1;
$$;

create or replace function auth.role()
returns text
language sql
stable
as $$
  select role from public._jwt where id = 1;
$$;

create table if not exists auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
grant execute on function auth.role() to anon, authenticated;
grant select on public._jwt to anon, authenticated;

-- Igual que Supabase: las funciones nuevas en public quedan ejecutables por
-- anon y authenticated aunque luego se revoque PUBLIC.
create schema if not exists forestalert_privado;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
alter default privileges in schema forestalert_privado grant execute on functions to anon, authenticated, service_role;

-- @@MIGRATION@@

create or replace function public._expect_error(p_sql text, p_fragment text)
returns void
language plpgsql
as $$
begin
  begin
    execute p_sql;
    raise exception 'No falló, y debía fallar (%): %', p_fragment, p_sql;
  exception
    when others then
      if sqlerrm like 'No falló%' then
        raise;
      end if;
      if position(p_fragment in sqlerrm) = 0 then
        raise exception 'Se buscaba "%" y llegó: % [%]', p_fragment, sqlerrm, sqlstate;
      end if;
  end;
end;
$$;

-- Invitación antes del alta, y alta antes de la invitación.
select public.preparar_cuenta_inicial('ana@forestalert.test');
select public.preparar_cuenta_inicial('maria@forestalert.test', 'funcionario');

insert into auth.users (id, email, raw_user_meta_data) values
  ('11111111-1111-4111-8111-111111111111', 'Ana@Forestalert.test', '{"nombre":"Ana"}'),
  ('22222222-2222-4222-8222-222222222222', 'Luis@Forestalert.test', '{"nombre":"Luis"}'),
  ('33333333-3333-4333-8333-333333333333', 'Maria@Forestalert.test', '{"nombre":"María"}'),
  ('44444444-4444-4444-8444-444444444444', 'nadie@forestalert.test', '{}');

select public.preparar_cuenta_inicial('luis@forestalert.test', 'funcionario');

do $$
begin
  if (select rol from public.profiles where email = 'ana@forestalert.test') is distinct from 'coordinador' then
    raise exception 'Ana debería ser coordinadora';
  end if;
  if (select nombre from public.profiles where email = 'ana@forestalert.test') is distinct from 'Ana' then
    raise exception 'Ana no recibió su nombre';
  end if;
  if (select rol from public.profiles where email = 'luis@forestalert.test') is distinct from 'funcionario' then
    raise exception 'Luis debería ser funcionario';
  end if;
  if (select rol from public.profiles where email = 'maria@forestalert.test') is distinct from 'funcionario' then
    raise exception 'María debería ser funcionaria';
  end if;
  if (select rol from public.profiles where email = 'nadie@forestalert.test') is not null then
    raise exception 'Una cuenta sin invitación no debe tener rol';
  end if;
end $$;

-- Anónimo: lee estados e historial, no ve correos ni escribe.
select public._as('', 'anon');
set role anon;
select count(*) from public.alert_status;
select count(*) from public.alert_status_history;
select public._expect_error('select count(*) from public.profiles', 'permission denied');
select public._expect_error(
  $$insert into public.alert_status (alert_id, estado) values ('firms|2026-12-03|9.7000|-83.7000', 'pendiente')$$,
  'permission denied'
);
select public._expect_error(
  $$select public.preparar_cuenta('ana@forestalert.test', 'coordinador')$$,
  'permission denied'
);
reset role;

-- Quien entró sin rol no crea estados.
select public._as('44444444-4444-4444-8444-444444444444', 'authenticated');
set role authenticated;
select public._expect_error(
  $$insert into public.alert_status (alert_id, estado) values ('firms|2026-12-03|9.7000|-83.7000', 'pendiente')$$,
  'row-level security'
);
reset role;

-- El funcionario no asigna.
select public._as('22222222-2222-4222-8222-222222222222', 'authenticated');
set role authenticated;
select public._expect_error(
  $$insert into public.alert_status (alert_id, estado, asignado_a)
    values ('firms|2026-12-03|9.7000|-83.7000', 'en_proceso', '22222222-2222-4222-8222-222222222222')$$,
  'row-level security'
);
select public._expect_error(
  $$select public.preparar_cuenta('otra@forestalert.test', 'funcionario')$$,
  'Solo un coordinador puede preparar cuentas'
);
reset role;

-- La coordinadora asigna. No puede asignarse el trabajo de campo a sí misma.
select public._as('11111111-1111-4111-8111-111111111111', 'authenticated');
set role authenticated;
select public._expect_error(
  $$insert into public.alert_status (alert_id, estado, asignado_a)
    values ('firms|2026-12-03|9.7100|-83.7100', 'en_proceso', '11111111-1111-4111-8111-111111111111')$$,
  'Solo se puede asignar a un funcionario'
);
insert into public.alert_status (alert_id, estado, asignado_a, nota)
values ('firms|2026-12-03|9.7000|-83.7000', 'en_proceso', '22222222-2222-4222-8222-222222222222', 'Revisar el lindero');
select public._expect_error(
  $$select public.preparar_cuenta('ana@forestalert.test', 'funcionario')$$,
  'al menos un coordinador'
);
select public._expect_error(
  $$update public.profiles set rol = 'coordinador' where email = 'luis@forestalert.test'$$,
  'Solo un coordinador puede cambiar el rol'
);
reset role;

do $$
declare
  r public.alert_status%rowtype;
  h public.alert_status_history%rowtype;
begin
  select * into r from public.alert_status where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
  if r.estado is distinct from 'en_proceso' or r.asignado_nombre is distinct from 'Luis' or r.nota is distinct from 'Revisar el lindero' then
    raise exception 'El estado asignado no quedó bien: %', r;
  end if;
  select * into h from public.alert_status_history where alert_id = r.alert_id order by id desc limit 1;
  if h.actor_rol is distinct from 'coordinador' or h.actor_nombre is distinct from 'Ana' then
    raise exception 'El historial no apunta a Ana: %', h;
  end if;
end $$;

-- María no modifica lo de Luis. Luis no reabre ni reasigna; sí verifica.
select public._as('33333333-3333-4333-8333-333333333333', 'authenticated');
set role authenticated;
do $$
declare
  n int;
begin
  update public.alert_status set nota = 'intrusa'
  where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
  get diagnostics n = row_count;
  if n <> 0 then
    raise exception 'María modificó una alerta que no es suya';
  end if;
end $$;
reset role;

select public._as('22222222-2222-4222-8222-222222222222', 'authenticated');
set role authenticated;
select public._expect_error(
  $$update public.alert_status set estado = 'pendiente'
    where alert_id = 'firms|2026-12-03|9.7000|-83.7000'$$,
  'row-level security'
);
select public._expect_error(
  $$update public.alert_status
    set estado = 'verificado', resultado = 'falsa_alarma', asignado_a = '33333333-3333-4333-8333-333333333333'
    where alert_id = 'firms|2026-12-03|9.7000|-83.7000'$$,
  'row-level security'
);
update public.alert_status
set estado = 'verificado', resultado = 'falsa_alarma', nota = 'Era un techo'
where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
update public.alert_status
set estado = 'verificado', resultado = 'otro_fuego', nota = 'Quema de potrero'
where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
update public.alert_status
set estado = 'verificado', resultado = 'incendio_forestal', nota = 'Sigue el frente'
where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
select public._expect_error(
  $$update public.alert_status_history set nota = 'borrado'$$,
  'permission denied'
);
select public._expect_error(
  $$update public.profiles set rol = 'coordinador' where id = '22222222-2222-4222-8222-222222222222'$$,
  'Solo un coordinador puede cambiar el rol'
);
reset role;

do $$
declare
  n int;
  ultimo text;
begin
  select count(*) into n from public.alert_status_history
  where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
  if n < 4 then
    raise exception 'El historial debería tener la asignación y las verificaciones, hay %', n;
  end if;
  select resultado into ultimo from public.alert_status
  where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
  if ultimo is distinct from 'incendio_forestal' then
    raise exception 'Luis no dejó el incendio forestal, quedó %', ultimo;
  end if;
  if (select nota from public.alert_status where alert_id = 'firms|2026-12-03|9.7000|-83.7000') is distinct from 'Sigue el frente' then
    raise exception 'La nota de María no debió guardarse, ni perderse la de Luis';
  end if;
end $$;

-- El visitante ve el resultado y el historial.
select public._as('', 'anon');
set role anon;
do $$
declare
  n int;
begin
  select count(*) into n from public.alert_status
  where alert_id = 'firms|2026-12-03|9.7000|-83.7000' and resultado = 'incendio_forestal';
  if n <> 1 then
    raise exception 'El visitante no ve el estado verificado';
  end if;
  select count(*) into n from public.alert_status_history
  where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
  if n < 4 then
    raise exception 'El visitante no ve el historial';
  end if;
end $$;
reset role;

-- La coordinadora reabre, invita y no alarga la nota de más.
select public._as('11111111-1111-4111-8111-111111111111', 'authenticated');
set role authenticated;
update public.alert_status
set estado = 'pendiente', resultado = null, asignado_a = null, nota = null
where alert_id = 'firms|2026-12-03|9.7000|-83.7000';
select public._expect_error(
  $$update public.alert_status set estado = 'verificado', resultado = 'incendio_forestal', nota = repeat('a', 501)
    where alert_id = 'firms|2026-12-03|9.7000|-83.7000'$$,
  '500'
);
insert into public.alert_status (alert_id, estado, resultado, nota)
values ('firms|2026-12-03|9.8000|-83.8000', 'verificado', 'incendio_forestal', 'Lo vio la coordinación');
select public.preparar_cuenta('nuevo@forestalert.test', 'funcionario');
update public.profiles set nombre = 'Luis Pérez' where email = 'luis@forestalert.test';
reset role;

do $$
begin
  if (select estado from public.alert_status where alert_id = 'firms|2026-12-03|9.7000|-83.7000') is distinct from 'pendiente' then
    raise exception 'Ana no pudo devolver la alerta a pendiente';
  end if;
  if (select asignado_a from public.alert_status where alert_id = 'firms|2026-12-03|9.7000|-83.7000') is not null then
    raise exception 'Pendiente no debe conservar la asignación';
  end if;
  if (select asignado_a from public.alert_status where alert_id = 'firms|2026-12-03|9.8000|-83.8000') is not null then
    raise exception 'Una verificación directa no debía exigir funcionario';
  end if;
  if (select nombre from public.profiles where email = 'luis@forestalert.test') is distinct from 'Luis Pérez' then
    raise exception 'Ana no pudo corregir el nombre';
  end if;
  if (select rol from public.profiles where email = 'luis@forestalert.test') is distinct from 'funcionario' then
    raise exception 'Corregir el nombre no debe cambiar el rol';
  end if;
end $$;

insert into auth.users (id, email) values
  ('55555555-5555-4555-8555-555555555555', 'nuevo@forestalert.test');

do $$
begin
  if (select rol from public.profiles where email = 'nuevo@forestalert.test') is distinct from 'funcionario' then
    raise exception 'La invitación no aplicó el rol al registrarse';
  end if;
end $$;

-- Ni el visitante ni una sesión normal pueden nombrar al primer coordinador,
-- aunque Supabase les haya dado EXECUTE al crear la función.
select public._as('', 'anon');
set role anon;
select public._expect_error(
  $$select public.preparar_cuenta_inicial('intruso@forestalert.test')$$,
  'permission denied'
);
select public._expect_error(
  $$select forestalert_privado.aplicar_rol('intruso@forestalert.test', 'coordinador', null)$$,
  'permission denied'
);
reset role;

select public._as('11111111-1111-4111-8111-111111111111', 'authenticated');
set role authenticated;
select public._expect_error(
  $$select public.preparar_cuenta_inicial('otra@forestalert.test')$$,
  'permission denied'
);
reset role;

\echo RLS OK
