-- VCall: penyimpanan data di Supabase (satu baris JSON berisi pengguna, teman, dan perangkat).
-- Hanya perlu bila server tidak punya disk tetap (mis. Render gratis). Versi Docker tidak membutuhkannya.
-- Jalankan sekali di Supabase: SQL Editor, New query, tempel, Run.
--
-- Tabel tidak bisa dibaca atau ditulis langsung lewat API Supabase. Server VCall hanya memakai dua fungsi di bawah,
-- dan keduanya menolak permintaan tanpa kunci VCALL_DB_KEY yang benar.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.vcall_state (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.vcall_keys (
  key_hash bytea primary key,
  note text,
  created_at timestamptz not null default now()
);

alter table public.vcall_state enable row level security;
alter table public.vcall_keys enable row level security;
revoke all on public.vcall_state, public.vcall_keys from anon, authenticated;

create or replace function public.vcall_load(p_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_key is null or not exists (
    select 1 from public.vcall_keys k where k.key_hash = extensions.digest(p_key, 'sha256')
  ) then
    raise exception 'denied' using errcode = '42501';
  end if;
  return (select s.data from public.vcall_state s where s.id = 'main');
end;
$$;

create or replace function public.vcall_save(p_key text, p_data jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_key is null or not exists (
    select 1 from public.vcall_keys k where k.key_hash = extensions.digest(p_key, 'sha256')
  ) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' or octet_length(p_data::text) > 1000000 then
    raise exception 'invalid data' using errcode = '22023';
  end if;
  insert into public.vcall_state (id, data, updated_at)
  values ('main', p_data, now())
  on conflict (id) do update set data = excluded.data, updated_at = excluded.updated_at;
end;
$$;

revoke execute on function public.vcall_load(text), public.vcall_save(text, jsonb) from public, anon, authenticated;
grant execute on function public.vcall_load(text), public.vcall_save(text, jsonb) to anon;

comment on table public.vcall_state is '[VCall] Data aplikasi video call VCall: satu baris JSON (pengguna, teman, perangkat). Hanya diakses lewat vcall_load dan vcall_save.';
comment on table public.vcall_keys is '[VCall] Hash SHA-256 dari VCALL_DB_KEY yang boleh memakai vcall_load dan vcall_save.';
comment on function public.vcall_load(text) is '[VCall] Membaca data VCall. Butuh VCALL_DB_KEY.';
comment on function public.vcall_save(text, jsonb) is '[VCall] Menyimpan data VCall. Butuh VCALL_DB_KEY.';

-- Kunci: buat teks acak yang panjang, mis. dengan perintah:  openssl rand -base64 32
-- Simpan teks itu sebagai VCALL_DB_KEY di hosting, lalu jalankan baris ini dengan teks yang sama:
-- insert into public.vcall_keys (key_hash, note) values (extensions.digest('TEMPEL_VCALL_DB_KEY_DI_SINI', 'sha256'), 'server VCall');
