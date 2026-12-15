'use strict';

// Repository für board_share_links (RL-033): ein schreibgeschützter Teilen-Link
// je Board eines privaten Workspaces. Nur der Hash des Tokens liegt in der
// Datenbank; keine Funktion hier liefert ihn zurück.
const { query } = require('./pool');
const { HIDDEN_STATUSES } = require('../public/board-model');

// Stand je Board für die Konsole: nur, ob und seit wann geteilt wird.
async function listByTenant(tenantId) {
  const { rows } = await query(
    'select app_id, created_at from board_share_links where tenant_id = $1',
    [tenantId]
  );
  return rows.map((row) => ({ appId: row.app_id, sharedSince: row.created_at }));
}

// Legt den Link an oder ersetzt den alten, in einem Schritt. Gehört das Board
// nicht zum Workspace, schreibt das Statement nichts und liefert null.
async function replace({ appId, tenantId, tokenHash, createdBy = null }) {
  const { rows } = await query(
    `insert into board_share_links (app_id, tenant_id, token_hash, created_by)
     select id, tenant_id, $3, $4 from apps where id = $1 and tenant_id = $2
     on conflict (app_id) do update
       set token_hash = excluded.token_hash,
           created_at = now(),
           created_by = excluded.created_by
     returning created_at`,
    [appId, tenantId, tokenHash, createdBy]
  );
  return rows[0] ? { sharedSince: rows[0].created_at } : null;
}

async function remove(appId, tenantId) {
  const { rowCount } = await query(
    'delete from board_share_links where app_id = $1 and tenant_id = $2',
    [appId, tenantId]
  );
  return rowCount > 0;
}

// Öffentliches Lesen, allein über den Token-Hash. Der Workspace muss `private`
// sein: Ein gesperrter Workspace gibt nichts mehr heraus. Die Felder werden
// einzeln benannt, damit keine Spalte unbemerkt mitwandert.
async function readByTokenHash(tokenHash) {
  const { rows: boards } = await query(
    `select a.id as app_id, a.tenant_id, a.name
       from board_share_links l
       join apps a on a.id = l.app_id and a.tenant_id = l.tenant_id
       join tenants t on t.id = l.tenant_id and t.status = 'private'
      where l.token_hash = $1`,
    [tokenHash]
  );
  const board = boards[0];
  if (!board) return null;

  const { rows } = await query(
    `select s.ticket_number, s.type, s.title, s.description, s.status, s.priority,
            s.created_at, s.tag_updated_at, r.title as release_title
       from suggestions s
       left join releases r
         on r.id = s.release_id and r.app_id = s.app_id and r.tenant_id = s.tenant_id
      where s.app_id = $1 and s.tenant_id = $2
        and s.approved = true
        and s.status <> all($3::text[])`,
    [board.app_id, board.tenant_id, HIDDEN_STATUSES]
  );
  return {
    name: board.name,
    tickets: rows.map((row) => ({
      ticketNumber: row.ticket_number,
      type: row.type,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      release: row.release_title || null,
      createdAt: row.created_at,
      tagUpdatedAt: row.tag_updated_at,
    })),
  };
}

module.exports = { listByTenant, replace, remove, readByTokenHash };
