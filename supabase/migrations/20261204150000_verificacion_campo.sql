-- Evidencia de campo para la verificación: foto, posición GPS y hora de la observación.
-- Ejecútese en el editor SQL de Supabase DESPUÉS de 20261203180000_verificacion.sql
-- (SQL → New query → pegar todo → Run). Se puede ejecutar más de una vez.
--
-- Quién ve qué:
--   · Los visitantes siguen viendo el estado, la nota y el historial, como antes.
--   · La foto, la posición y la hora de campo solo las ven las cuentas con rol
--     (coordinador o funcionario): dicen dónde estuvo una persona y cuándo.
--
-- Cada observación se guarda aparte y no se puede editar ni borrar desde el mapa:
-- es el registro de lo que se vio en el sitio.

-- ---------------------------------------------------------------- funciones
create or replace function public.tiene_rol()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and rol in ('coordinador', 'funcionario')
  );
$$;

comment on function public.tiene_rol() is
  'Verdadero si la sesión actual es de un coordinador o de un funcionario.';

-- ---------------------------------------------------------------- observaciones
create table if not exists public.alert_observacion (
  id bigint generated always as identity primary key,
  -- La genera el teléfono: si el envío se repite (sin conexión, reintento), no se duplica.
  cliente_id uuid not null unique,
  alert_id text not null references public.alert_status (alert_id),
  actor_id uuid not null,
  actor_nombre text,
  -- Estado y resultado del foco justo después de guardar; los copia el servidor.
  estado text not null,
  resultado text,
  foto_path text,
  lat double precision,
  lon double precision,
  precision_m real,
  gps_en timestamptz,
  -- Cuándo se observó en el sitio (puede ser anterior al envío si no había conexión).
  observado_en timestamptz not null,
  creado_en timestamptz not null default now(),
  constraint alert_observacion_gps_chk check (
    (lat is null and lon is null and precision_m is null and gps_en is null)
    or (
      lat is not null and lon is not null and precision_m is not null and gps_en is not null
      and lat between -90 and 90
      and lon between -180 and 180
      and precision_m >= 0 and precision_m <= 50000
    )
  ),
  constraint alert_observacion_foto_chk check (
    foto_path is null
    or foto_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|webp)$'
  )
);

create index if not exists alert_observacion_alert_idx
  on public.alert_observacion (alert_id, observado_en desc);

comment on table public.alert_observacion is
  'Observación en el sitio: foto, posición GPS y hora. Solo la ven las cuentas con rol.';

-- Rellena quién y el estado, y comprueba horas y foto. Corre con los permisos de quien
-- guarda: la foto tiene que poder verla esa persona (políticas del almacenamiento).
create or replace function forestalert_privado.validar_observacion()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Entre para registrar la observación';
  end if;
  new.actor_id := v_uid;
  new.creado_en := now();
  new.actor_nombre := (select p.nombre from public.profiles p where p.id = v_uid);

  select s.estado, s.resultado into new.estado, new.resultado
  from public.alert_status s where s.alert_id = new.alert_id;
  if not found then
    raise exception 'La alerta no tiene estado todavía';
  end if;

  if new.observado_en is null then
    raise exception 'Falta la hora de la observación';
  end if;
  if new.observado_en > now() + interval '10 minutes'
     or new.observado_en < now() - interval '30 days' then
    raise exception 'La hora de la observación no es válida (futura o de hace más de 30 días)';
  end if;
  if new.gps_en is not null and (
       new.gps_en > now() + interval '10 minutes'
       or new.gps_en < now() - interval '30 days') then
    raise exception 'La hora de la posición GPS no es válida (futura o de hace más de 30 días)';
  end if;

  if new.foto_path is not null then
    if split_part(new.foto_path, '/', 1) <> v_uid::text then
      raise exception 'La foto debe estar en la carpeta de quien la sube';
    end if;
    if not exists (
      select 1 from storage.objects o
      where o.bucket_id = 'verificacion-fotos' and o.name = new.foto_path
    ) then
      raise exception 'La foto no está en el almacenamiento: vuelva a enviarla';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists alert_observacion_validar on public.alert_observacion;
create trigger alert_observacion_validar
  before insert on public.alert_observacion
  for each row execute function forestalert_privado.validar_observacion();

-- Guarda el estado y, si llega, la observación, en una sola transacción. Corre con los
-- permisos de quien llama: las mismas políticas de antes deciden si puede.
create or replace function public.registrar_verificacion(
  p_alert_id text,
  p_estado text,
  p_resultado text default null,
  p_asignado_a uuid default null,
  p_nota text default null,
  p_obs jsonb default null
) returns public.alert_status
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_row public.alert_status;
  v_intentos int := 0;
begin
  if auth.uid() is null then
    raise exception 'Entre para guardar la verificación';
  end if;

  loop
    update public.alert_status
       set estado = p_estado, resultado = p_resultado, asignado_a = p_asignado_a, nota = p_nota
     where alert_id = p_alert_id
    returning * into v_row;
    exit when found;
    begin
      insert into public.alert_status (alert_id, estado, resultado, asignado_a, nota)
      values (p_alert_id, p_estado, p_resultado, p_asignado_a, p_nota)
      returning * into v_row;
      exit;
    exception when unique_violation then
      -- Otra sesión la creó a la vez: se vuelve a intentar como actualización.
      v_intentos := v_intentos + 1;
      if v_intentos > 1 then
        raise;
      end if;
    end;
  end loop;

  if p_obs is not null then
    if coalesce(p_obs ->> 'cliente_id', '') = '' then
      raise exception 'Falta el identificador de la observación';
    end if;
    insert into public.alert_observacion (
      cliente_id, alert_id, estado, foto_path, lat, lon, precision_m, gps_en, observado_en
    ) values (
      (p_obs ->> 'cliente_id')::uuid,
      p_alert_id,
      v_row.estado,
      nullif(p_obs ->> 'foto_path', ''),
      (p_obs ->> 'lat')::double precision,
      (p_obs ->> 'lon')::double precision,
      (p_obs ->> 'precision_m')::real,
      (p_obs ->> 'gps_en')::timestamptz,
      coalesce((p_obs ->> 'observado_en')::timestamptz, now())
    )
    on conflict (cliente_id) do nothing;
  end if;
  return v_row;
end;
$$;

comment on function public.registrar_verificacion(text, text, text, uuid, text, jsonb) is
  'Cambia el estado de un foco y, opcionalmente, registra la observación de campo.';

revoke all on function public.tiene_rol() from public, anon, authenticated;
revoke all on function public.registrar_verificacion(text, text, text, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function forestalert_privado.validar_observacion() from public, anon, authenticated;
grant execute on function public.tiene_rol() to authenticated;
grant execute on function public.registrar_verificacion(text, text, text, uuid, text, jsonb) to authenticated;
grant execute on function forestalert_privado.validar_observacion() to authenticated;

-- ---------------------------------------------------------------- permisos
revoke all on table public.alert_observacion from public, anon, authenticated;
grant select, insert on public.alert_observacion to authenticated;

alter table public.alert_observacion enable row level security;

drop policy if exists alert_observacion_select on public.alert_observacion;
create policy alert_observacion_select on public.alert_observacion
  for select to authenticated
  using (public.tiene_rol());

-- El coordinador, en cualquier foco; el funcionario, solo en los que tiene asignados.
drop policy if exists alert_observacion_insert on public.alert_observacion;
create policy alert_observacion_insert on public.alert_observacion
  for insert to authenticated
  with check (
    actor_id = auth.uid()
    and public.tiene_rol()
    and (
      public.es_coordinador()
      or exists (
        select 1 from public.alert_status s
        where s.alert_id = alert_observacion.alert_id and s.asignado_a = auth.uid()
      )
    )
  );

-- ---------------------------------------------------------------- fotos
-- Depósito privado: no hay enlaces públicos; el mapa pide enlaces firmados de una hora.
-- Hasta 2 MB por foto (el teléfono la reduce antes de subirla), JPEG o WebP.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('verificacion-fotos', 'verificacion-fotos', false, 2097152, array['image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Cada cuenta con rol sube solo a su carpeta (<id de la cuenta>/...).
drop policy if exists verificacion_fotos_insert on storage.objects;
create policy verificacion_fotos_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'verificacion-fotos'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
    and public.tiene_rol()
  );

drop policy if exists verificacion_fotos_select on storage.objects;
create policy verificacion_fotos_select on storage.objects
  for select to authenticated
  using (bucket_id = 'verificacion-fotos' and public.tiene_rol());

-- Solo se borran fotos que ninguna observación usa (un envío que se descartó):
-- las propias o, si es coordinador, las de cualquiera.
drop policy if exists verificacion_fotos_delete on storage.objects;
create policy verificacion_fotos_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'verificacion-fotos'
    and public.tiene_rol()
    and not exists (
      select 1 from public.alert_observacion o where o.foto_path = objects.name
    )
    and (
      public.es_coordinador()
      or (storage.foldername(name))[1] = (select auth.uid()::text)
    )
  );

-- Avisa a la API de Supabase para que vea la tabla y la función nuevas.
do $$
begin
  perform pg_notify('pgrst', 'reload schema');
exception when others then
  null;
end;
$$;
