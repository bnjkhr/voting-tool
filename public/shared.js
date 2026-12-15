(function initSharedBoard(globalScope) {
    // Teilen-Link (RL-033): zeigt ein Board nur lesend. Der Token steht in der
    // Adresse, die Daten kommen aus /api/shared/:token. Alle Texte aus dem Board
    // gehen über textContent, nie als Markup in die Seite.

    const TOKEN_PATH = /^\/t\/([A-Za-z0-9_-]{43})\/?$/;
    // Diese Spalten zählen als offen; fertig und zurückgestellt nicht.
    const OPEN_COLUMNS = ['offen', 'arbeit', 'test', 'wartet'];
    // So viele Karten gehören auf eine Spalte der Breite 1, 2 oder 3.
    const CARDS_PER_UNIT = 6;
    const MIN_UNIT_WIDTH = 180;
    // Zurück in den Tab holt höchstens alle 5 Sekunden neu.
    const REFRESH_AFTER_MS = 5000;

    // --- reine Funktionen (getestet in tests/board-share.test.js) ---

    function openCount(board) {
        return OPEN_COLUMNS.reduce((sum, key) => sum + board.columns[key].total, 0);
    }

    const pad = number => String(number).padStart(2, '0');

    // „10:05 Uhr“, bei einem Stand von einem früheren Tag mit Datum: „14.12. 10:05 Uhr“.
    function standLabel(loadedAt, now = new Date()) {
        const time = `${pad(loadedAt.getHours())}:${pad(loadedAt.getMinutes())} Uhr`;
        const sameDay = loadedAt.getFullYear() === now.getFullYear()
            && loadedAt.getMonth() === now.getMonth() && loadedAt.getDate() === now.getDate();
        return sameDay ? time : `${pad(loadedAt.getDate())}.${pad(loadedAt.getMonth() + 1)}. ${time}`;
    }

    function subtitle(count, hasTickets, loadedAt, now = new Date()) {
        const stand = `Nur zum Lesen, Stand ${standLabel(loadedAt, now)}.`;
        if (!hasTickets) return stand;
        const open = count === 0
            ? 'Keine offenen Aufgaben.'
            : `${count} ${count === 1 ? 'offene Aufgabe' : 'offene Aufgaben'}.`;
        return `${open} ${stand}`;
    }

    // Je mehr Spalten, desto schmaler dürfen die einzelnen werden: Bei fünf oder
    // mehr bleibt jede bei einer Karte Breite.
    function maxUnitsFor(columnCount) {
        if (columnCount <= 2) return 3;
        return columnCount <= 4 ? 2 : 1;
    }

    // Wie viele Kartenbreiten eine Spalte bekommt (1 bis 3).
    function unitsFor(cardCount, columnCount) {
        return Math.min(maxUnitsFor(columnCount), Math.max(1, Math.ceil(cardCount / CARDS_PER_UNIT)));
    }

    function layoutFor(counts) {
        const units = counts.map(count => unitsFor(count, counts.length));
        return {
            units,
            total: units.reduce((sum, unit) => sum + unit, 0),
            template: units.map(unit => `minmax(${unit * MIN_UNIT_WIDTH}px, ${unit}fr)`).join(' '),
        };
    }

    function cardKey(ticket) {
        return ticket.ticketNumber || `t:${ticket.title}`;
    }

    function toItems(tickets) {
        // Der Server liefert nur freigegebene Tickets; das Modell verlangt das Feld.
        return tickets.map(ticket => ({ ...ticket, approved: true, appId: '', labels: [] }));
    }

    const api = { openCount, standLabel, subtitle, unitsFor, layoutFor, cardKey, toItems };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (typeof document === 'undefined') return;

    // --- Seite ---

    const Model = globalScope.BoardModel;
    const $ = id => document.getElementById(id);
    const token = (globalScope.location.pathname.match(TOKEN_PATH) || [])[1] || '';
    const state = { raw: '', board: null, loadedAt: null, rateLimited: false, items: [], column: '', openKeys: new Set(), fetchedAt: 0, busy: false };

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function show(which) {
        ['shareLoading', 'shareInvalid', 'shareError', 'shareEmpty'].forEach(id => { $(id).hidden = id !== which; });
        const board = which === null;
        $('shareHead').hidden = !(board || which === 'shareEmpty');
        $('shareColumns').hidden = !board;
        if (!board) $('shareSwitcher').hidden = true;
        $('shareMain').setAttribute('aria-busy', String(which === 'shareLoading'));
    }

    function setNotice(text) {
        const notice = $('shareNotice');
        notice.textContent = '';
        notice.hidden = !text;
        if (!text) return;
        notice.append(text, ' ');
        const retry = el('button', '', 'Erneut versuchen');
        retry.type = 'button';
        retry.addEventListener('click', () => refresh(true));
        notice.append(retry);
    }

    function renderCard(ticket) {
        const key = cardKey(ticket);
        const card = el('article', 'board-card');
        const details = el('details', 'board-card-details');
        details.dataset.key = key;
        details.open = state.openKeys.has(key);

        const summary = el('summary');
        summary.dataset.focus = `card:${key}`;
        summary.append(el('span', 'board-card-title', ticket.title));

        const badges = el('span', 'board-badges');
        if (ticket.ticketNumber) badges.append(el('span', 'board-badge', ticket.ticketNumber));
        if (ticket.priority) {
            const known = ticket.priority === 'kritisch' || ticket.priority === 'hoch';
            badges.append(el('span', `board-badge${known ? ` board-priority-${ticket.priority}` : ''}`, ticket.priority));
        }
        if (ticket.release) badges.append(el('span', 'board-badge', ticket.release));
        summary.append(badges);

        details.append(summary, el('p', 'board-card-description', ticket.description || 'Keine Beschreibung.'));
        card.append(details);
        return card;
    }

    function shownColumns() {
        return Model.columnsFor(true).filter(({ key }) => state.board.columns[key].total > 0);
    }

    // Nur der Text; die Karten bleiben unberührt, wenn sich die Daten nicht geändert haben.
    function renderSubtitle() {
        if (!state.board || !state.loadedAt) return;
        $('shareSubtitle').textContent = subtitle(openCount(state.board), shownColumns().length > 0, state.loadedAt);
    }

    function renderBoard() {
        const board = state.board;
        const shown = shownColumns();
        $('shareTitle').textContent = state.name;
        renderSubtitle();
        document.title = `${state.name} – Roadlight`;

        if (shown.length === 0) {
            show('shareEmpty');
            return;
        }
        if (!shown.some(({ key }) => key === state.column)) state.column = shown[0].key;

        const switcher = $('shareSwitcher');
        switcher.replaceChildren(...shown.map(({ key, label }) => {
            const button = el('button', 'board-switch');
            button.type = 'button';
            button.dataset.column = key;
            button.dataset.focus = `switch:${key}`;
            button.append(el('span', '', label), el('strong', '', String(board.columns[key].total)));
            return button;
        }));
        switcher.hidden = false;

        const layout = layoutFor(shown.map(({ key }) => board.columns[key].items.length));
        const columns = $('shareColumns');
        columns.style.setProperty('--share-columns', layout.template);
        columns.style.setProperty('--share-units', String(layout.total));
        columns.replaceChildren(...shown.map(({ key, label }, index) => {
            const { items, total } = board.columns[key];
            const section = el('section', 'board-column');
            section.dataset.column = key;
            section.setAttribute('aria-label', label);
            const head = el('h2', 'board-column-head');
            head.append(el('span', '', label), el('span', 'board-column-count', String(total)));

            const cards = el('div', 'board-cards');
            cards.style.setProperty('--sub', String(layout.units[index]));
            cards.append(...items.map(renderCard));
            section.append(head, cards);
            if (total > items.length) {
                section.append(el('p', 'board-column-note', `Zu sehen sind die letzten ${items.length}.`));
            }
            return section;
        }));
        applyColumn();
        show(null);
    }

    function applyColumn() {
        document.querySelectorAll('.board-switch').forEach(button => {
            const active = button.dataset.column === state.column;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        document.querySelectorAll('.board-column').forEach(section => {
            section.classList.toggle('is-current', section.dataset.column === state.column);
        });
    }

    function findFocus(focusKey) {
        return [...document.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focusKey);
    }

    function accept(data) {
        const raw = JSON.stringify(data);
        setNotice('');
        state.loadedAt = new Date();
        // Unverändert: nur den Stand aktualisieren, die Karten nicht neu zeichnen,
        // damit Fokus und Auswahl ruhig bleiben.
        if (raw === state.raw && state.board) {
            renderSubtitle();
            return;
        }
        state.raw = raw;
        state.name = data.board.name;
        state.items = toItems(data.tickets);
        state.board = Model.buildBoard(state.items);
        const focusKey = document.activeElement?.dataset?.focus;
        renderBoard();
        if (focusKey) findFocus(focusKey)?.focus();
    }

    async function refresh(force = false) {
        if (!token || state.busy) return;
        if (!force && Date.now() - state.fetchedAt < REFRESH_AFTER_MS) return;
        state.busy = true;
        try {
            const response = await fetch(`/api/shared/${token}`, {
                cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
            });
            if (response.status === 404) {
                state.board = null;
                state.raw = '';
                setNotice('');
                show('shareInvalid');
                return;
            }
            if (response.status === 429) {
                state.rateLimited = true;
                throw new Error('Status 429');
            }
            if (!response.ok) throw new Error(`Status ${response.status}`);
            accept(await response.json());
            state.fetchedAt = Date.now();
        } catch {
            const wait = state.rateLimited;
            state.rateLimited = false;
            if (state.board) setNotice(wait ? 'Gerade zu viele Abrufe. Warte kurz und versuche es dann erneut.' : 'Aktualisieren hat nicht geklappt.');
            else {
                $('shareErrorTitle').textContent = wait ? 'Gerade zu viele Abrufe.' : 'Das Board ließ sich nicht laden.';
                $('shareErrorText').textContent = wait
                    ? 'Warte kurz und versuche es dann erneut.'
                    : 'Prüfe deine Verbindung und versuche es noch einmal.';
                show('shareError');
            }
        } finally {
            state.busy = false;
        }
    }

    function init() {
        if (!token) {
            show('shareInvalid');
            return;
        }
        $('shareRetry').addEventListener('click', () => {
            show('shareLoading');
            refresh(true);
        });
        $('shareSwitcher').addEventListener('click', event => {
            const button = event.target.closest('.board-switch');
            if (!button) return;
            state.column = button.dataset.column;
            applyColumn();
        });
        // `toggle` bubbelt nicht: im Capture-Schritt abfangen.
        $('shareColumns').addEventListener('toggle', event => {
            const key = event.target.dataset?.key;
            if (key === undefined) return;
            if (event.target.open) state.openKeys.add(key);
            else state.openKeys.delete(key);
        }, true);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            renderSubtitle();
            refresh();
        });
        globalScope.addEventListener('online', () => refresh(true));
        refresh(true);
    }

    init();
})(typeof window !== 'undefined' ? window : globalThis);
