create table if not exists public.form_kv (
  cle    text not null,
  champ  text not null default '',
  valeur text not null,
  primary key (cle, champ)
);

-- Personne n'accède à la table avec la clé publique ; seul le serveur y a droit.
alter table public.form_kv enable row level security;
revoke all on public.form_kv from anon, authenticated;
grant select, insert, update, delete on public.form_kv to service_role;
