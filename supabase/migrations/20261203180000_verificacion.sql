-- Verificación en campo de focos de calor (ForestAlert).
-- Péguese entero en el editor SQL de Supabase (SQL → New query → Run).
-- Luego nombre al primer coordinador con la orden del final de SETUP-SUPABASE.md.
--
-- La clave anónima del sitio solo puede leer. Quién escribe lo deciden estas
-- políticas (RLS), no el navegador.

create schema if not exists forestalert_privado;
revoke all on schema forestalert_privado from public;

-- ---------------------------------------------------------------- perfiles
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null unique,
  nombre text,
  rol text check (rol in ('coordinador', 'funcionario')),
  creado_en timestamptz not null default now()
);

comment on table public.profiles is
  'Cuenta del mapa. rol nulo = puede ver, no puede cambiar estados.';

-- Invitación previa al primer inicio de sesión. El correo va en minúsculas.
create table if not exists public.invitaciones (
  email text primary key check (
    email = lower(email)
    and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  ),
  rol text not null check (rol in ('coordinador', 'funcionario')),
  creado_por uuid,
  creado_en timestamptz not null default now()
);

comment on table public.invitaciones is
  'Quien se registre con este correo recibe el rol. Sin fila, entra sin rol.';

-- ---------------------------------------------------------------- estados
-- alert_id lo calcula el mapa: firms|YYYY-MM-DD|lat 4 decimales|lon 4 decimales.
-- Así el estado sobrevive a que el JSON de alertas se vuelva a generar.
create table if not exists public.alert_status (
  alert_id text primary key check (
    char_length(alert_id) between 12 and 160
    and alert_id ~ '^[a-z0-9_|.-]+$'
  ),
  estado text not null,
  resultado text,
  asignado_a uuid,
  asignado_nombre text,
  nota text,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  constraint alert_status_forma_chk check (
    (nota is null or char_length(nota) <= 500)
    and (
      (estado = 'pendiente' and resultado is null and asignado_a is null)
      or (estado = 'en_proceso' and resultado is null and asignado_a is not null)
      or (
        estado = 'verificado'
        and resultado in ('falsa_alarma', 'otro_fuego', 'incendio_forestal')
      )
    )
  )
);

comment on table public.alert_status is
  'Estado actual de un foco de calor. Si no hay fila, el mapa lo muestra Pendiente.';

create table if not exists public.alert_status_history (
  id bigint generated always as identity primary key,
  alert_id text not null references public.alert_status (alert_id),
  estado text not null,
  resultado text,
  asignado_a uuid,
  asignado_nombre text,
  actor_id uuid,
  actor_nombre text,
  actor_rol text,
  nota text,
  creado_en timestamptz not null default now()
);

create index if not exists alert_status_history_alert_idx
  on public.alert_status_history (alert_id, creado_en desc);

comment on table public.alert_status_history is
  'Cada cambio de estado: quién, cuándo, a qué quedó y la nota opcional.';

-- ---------------------------------------------------------------- funciones
create or replace function public.es_coordinador()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and rol = 'coordinador'
  );
$$;

comment on function public.es_coordinador() is
  'Verdadero si la sesión actual es de un coordinador.';

-- Alta automática al registrarse. El rol sale de invitaciones, si la hay.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(new.email, ''));
  v_rol text;
  v_nombre text;
begin
  if v_email = '' then
    return new;
  end if;
  select i.rol into v_rol from public.invitaciones i where i.email = v_email;
  v_nombre := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'nombre', '')), '');
  if v_nombre is null then
    v_nombre := split_part(v_email, '@', 1);
  end if;
  if char_length(v_nombre) > 80 then
    v_nombre := left(v_nombre, 80);
  end if;
  insert into public.profiles (id, email, nombre, rol)
  values (new.id, v_email, v_nombre, v_rol)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Normaliza la fila y rellena quién y cuándo. No decide el permiso: eso es RLS.
create or replace function forestalert_privado.validar_estado()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.nota is not null then
    new.nota := nullif(btrim(new.nota), '');
  end if;
  if new.nota is not null and char_length(new.nota) > 500 then
    raise exception 'La nota admite hasta 500 caracteres';
  end if;

  if new.estado = 'pendiente' then
    new.resultado := null;
    new.asignado_a := null;
  elsif new.estado = 'en_proceso' then
    new.resultado := null;
    if new.asignado_a is null then
      raise exception 'En proceso requiere un funcionario asignado';
    end if;
  elsif new.estado = 'verificado' then
    if new.resultado is null
       or new.resultado not in ('falsa_alarma', 'otro_fuego', 'incendio_forestal') then
      raise exception 'Resultado de verificación no válido';
    end if;
  else
    raise exception 'Estado no válido';
  end if;

  if new.asignado_a is not null and not exists (
    select 1 from public.profiles p
    where p.id = new.asignado_a and p.rol = 'funcionario'
  ) then
    raise exception 'Solo se puede asignar a un funcionario';
  end if;

  new.updated_at := now();
  new.updated_by := auth.uid();
  new.asignado_nombre := (
    select p.nombre from public.profiles p where p.id = new.asignado_a
  );
  return new;
end;
$$;

create or replace function forestalert_privado.registrar_historial()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_nombre text;
  v_rol text;
begin
  if tg_op = 'UPDATE'
     and new.estado is not distinct from old.estado
     and new.resultado is not distinct from old.resultado
     and new.asignado_a is not distinct from old.asignado_a
     and new.nota is not distinct from old.nota then
    return new;
  end if;
  select p.nombre, p.rol into v_nombre, v_rol
  from public.profiles p where p.id = auth.uid();
  insert into public.alert_status_history (
    alert_id, estado, resultado, asignado_a, asignado_nombre,
    actor_id, actor_nombre, actor_rol, nota
  ) values (
    new.alert_id, new.estado, new.resultado, new.asignado_a, new.asignado_nombre,
    auth.uid(), v_nombre, v_rol, new.nota
  );
  return new;
end;
$$;

-- El rol solo cambia dentro de aplicar_rol, que pone esta variable de transacción.
create or replace function forestalert_privado.proteger_perfil()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  new.id := old.id;
  new.email := old.email;
  new.creado_en := old.creado_en;
  if new.nombre is not null then
    new.nombre := nullif(btrim(new.nombre), '');
    if new.nombre is not null and char_length(new.nombre) > 80 then
      raise exception 'El nombre admite hasta 80 caracteres';
    end if;
  end if;
  if new.rol is distinct from old.rol
     and coalesce(current_setting('forestalert.cambiar_rol', true), '') <> '1' then
    raise exception 'Solo un coordinador puede cambiar el rol';
  end if;
  return new;
end;
$$;

drop trigger if exists alert_status_validar on public.alert_status;
create trigger alert_status_validar
  before insert or update on public.alert_status
  for each row execute function forestalert_privado.validar_estado();

drop trigger if exists alert_status_historial on public.alert_status;
create trigger alert_status_historial
  after insert or update on public.alert_status
  for each row execute function forestalert_privado.registrar_historial();

drop trigger if exists profiles_proteger on public.profiles;
create trigger profiles_proteger
  before update on public.profiles
  for each row execute function forestalert_privado.proteger_perfil();

create or replace function forestalert_privado.aplicar_rol(
  p_email text,
  p_rol text,
  p_actor uuid
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_coords int;
begin
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Escriba un correo válido';
  end if;
  if p_rol not in ('coordinador', 'funcionario') then
    raise exception 'El rol debe ser coordinador o funcionario';
  end if;
  if p_rol <> 'coordinador' and exists (
    select 1 from public.profiles where email = v_email and rol = 'coordinador'
  ) then
    select count(*) into v_coords from public.profiles where rol = 'coordinador';
    if v_coords <= 1 then
      raise exception 'Tiene que quedar al menos un coordinador';
    end if;
  end if;

  insert into public.invitaciones (email, rol, creado_por)
  values (v_email, p_rol, p_actor)
  on conflict (email) do update
    set rol = excluded.rol, creado_por = excluded.creado_por, creado_en = now();

  perform set_config('forestalert.cambiar_rol', '1', true);
  update public.profiles set rol = p_rol where email = v_email;
  perform set_config('forestalert.cambiar_rol', '', true);
  return 'Listo: ' || v_email || ' queda como ' || p_rol;
end;
$$;

-- La usa el coordinador desde el mapa para invitar.
create or replace function public.preparar_cuenta(p_email text, p_rol text)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.es_coordinador() then
    raise exception 'Solo un coordinador puede preparar cuentas';
  end if;
  return forestalert_privado.aplicar_rol(p_email, p_rol, auth.uid());
end;
$$;

-- Solo el editor SQL (dueño de la función). La API no puede llamarla.
create or replace function public.preparar_cuenta_inicial(
  p_email text,
  p_rol text default 'coordinador'
) returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  return forestalert_privado.aplicar_rol(p_email, p_rol, null);
end;
$$;

comment on function public.preparar_cuenta_inicial(text, text) is
  'Nombra al primer coordinador. Ejecutar una vez en el editor SQL.';

-- En Supabase, anon y authenticated reciben EXECUTE por privilegios por
-- defecto, aparte de PUBLIC. Revocar solo PUBLIC no se lo quita.
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.preparar_cuenta(text, text) from public, anon, authenticated;
revoke all on function public.preparar_cuenta_inicial(text, text) from public, anon, authenticated;
revoke all on function forestalert_privado.validar_estado() from public, anon, authenticated;
revoke all on function forestalert_privado.registrar_historial() from public, anon, authenticated;
revoke all on function forestalert_privado.proteger_perfil() from public, anon, authenticated;
revoke all on function forestalert_privado.aplicar_rol(text, text, uuid) from public, anon, authenticated;

grant execute on function public.preparar_cuenta(text, text) to authenticated;
grant usage on schema forestalert_privado to authenticated;
grant execute on function forestalert_privado.validar_estado() to authenticated;
grant execute on function forestalert_privado.registrar_historial() to authenticated;
grant execute on function forestalert_privado.proteger_perfil() to authenticated;

do $$
declare
  r text;
begin
  foreach r in array array['supabase_auth_admin', 'supabase_admin', 'authenticator']
  loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('grant execute on function public.handle_new_user() to %I', r);
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------- permisos
revoke all on table public.profiles from public, anon, authenticated;
revoke all on table public.invitaciones from public, anon, authenticated;
revoke all on table public.alert_status from public, anon, authenticated;
revoke all on table public.alert_status_history from public, anon, authenticated;

grant usage on schema public to anon, authenticated;

grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.invitaciones to authenticated;
grant select on public.alert_status to anon, authenticated;
grant insert, update on public.alert_status to authenticated;
grant select on public.alert_status_history to anon, authenticated;

alter table public.profiles enable row level security;
alter table public.invitaciones enable row level security;
alter table public.alert_status enable row level security;
alter table public.alert_status_history enable row level security;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.es_coordinador());

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.es_coordinador())
  with check (id = auth.uid() or public.es_coordinador());

drop policy if exists invitaciones_coord on public.invitaciones;
create policy invitaciones_coord on public.invitaciones
  for all to authenticated
  using (public.es_coordinador())
  with check (public.es_coordinador());

drop policy if exists alert_status_select on public.alert_status;
create policy alert_status_select on public.alert_status
  for select to anon, authenticated
  using (true);

-- Crear o reasignar: solo el coordinador.
drop policy if exists alert_status_insert on public.alert_status;
create policy alert_status_insert on public.alert_status
  for insert to authenticated
  with check (public.es_coordinador());

drop policy if exists alert_status_update_coord on public.alert_status;
create policy alert_status_update_coord on public.alert_status
  for update to authenticated
  using (public.es_coordinador())
  with check (public.es_coordinador());

-- El funcionario solo cierra (verifica) lo que ya está a su nombre.
drop policy if exists alert_status_update_func on public.alert_status;
create policy alert_status_update_func on public.alert_status
  for update to authenticated
  using (
    asignado_a = auth.uid()
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.rol = 'funcionario'
    )
  )
  with check (
    asignado_a = auth.uid()
    and estado = 'verificado'
    and resultado in ('falsa_alarma', 'otro_fuego', 'incendio_forestal')
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.rol = 'funcionario'
    )
  );

drop policy if exists alert_history_select on public.alert_status_history;
create policy alert_history_select on public.alert_status_history
  for select to anon, authenticated
  using (true);

-- Avisa a la API de Supabase para que vea las tablas y funciones nuevas.
do $$
begin
  perform pg_notify('pgrst', 'reload schema');
exception when others then
  null;
end;
$$;
