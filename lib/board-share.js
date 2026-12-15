'use strict';

// Teilen-Link für ein Board (RL-033): Token-Format, Antwortaufbau und Header
// der öffentlichen Seite. Liegt in lib/, nicht api/ (Vercel-Limit für Functions).

// buildInviteToken: 32 Zufallsbytes als base64url, also genau 43 Zeichen.
// Alles andere ist kein Token und kommt nie in die Datenbank.
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isShareToken(value) {
  return typeof value === 'string' && SHARE_TOKEN_PATTERN.test(value);
}

// Die einzige Stelle, die festlegt, was ein Teilen-Link zeigt. Jedes Feld wird
// einzeln gesetzt: Eine neue Spalte in der Abfrage gelangt so nicht nach außen.
function buildSharedBoard({ name, tickets }) {
  return {
    board: { name: String(name) },
    tickets: tickets.map((ticket) => ({
      ticketNumber: ticket.ticketNumber ?? null,
      type: ticket.type,
      title: ticket.title,
      description: ticket.description ?? '',
      status: ticket.status,
      priority: ticket.priority ?? null,
      release: ticket.release ?? null,
      // Das Datum, nach dem das Board die letzten Erledigten ordnet und kürzt.
      createdAt: new Date(ticket.createdAt).toISOString(),
      tagUpdatedAt: ticket.tagUpdatedAt ? new Date(ticket.tagUpdatedAt).toISOString() : null,
    })),
  };
}

// Header für Seite und Daten: nichts im Cache, nichts in Suchmaschinen, kein
// Referer an Dritte (der Token steht in der Adresse), nicht einbettbar.
function applyShareHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

const SHARE_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function applySharePageHeaders(res) {
  applyShareHeaders(res);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', SHARE_PAGE_CSP);
}

module.exports = {
  SHARE_TOKEN_PATTERN, isShareToken, buildSharedBoard, applyShareHeaders, applySharePageHeaders,
};
