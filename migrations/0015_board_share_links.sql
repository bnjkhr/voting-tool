-- RL-033: Teilen-Link, mit dem ein Board eines privaten Workspaces nur lesend
-- gezeigt wird. Höchstens ein Link je Board (app_id ist der Schlüssel): Ein
-- neuer Link ersetzt den alten, Beenden löscht die Zeile. Gespeichert wird nur
-- der Hash des Tokens. Rein additiv: Ältere Code-Stände kennen die Tabelle nicht.

create table board_share_links (
  app_id     text primary key references apps(id) on delete cascade,
  tenant_id  text not null references tenants(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  created_by text references users(id) on delete set null
);

create index board_share_links_tenant_idx on board_share_links (tenant_id);
