/**
 * Dialog "Patterns" aus dem Menü ☰ der Übersichtsseite: die Patterns aus den Leadsheets aller Songs, die häufigsten
 * zuerst, zum Ansehen und Drucken.
 */

import {escapeHtml} from '../lib/format.js';
import {loadPatterns} from '../lib/api.js';
import {openOverlay} from '../ui/overlay.js';

/** So viele Songs nennt der Tooltip eines Patterns höchstens, danach "und … weitere …". */
const TOOLTIP_SONGS = 15;

/**
 * Tooltip eines Patterns: die Songs, die es verwenden, je Zeile einer; bei mehr als TOOLTIP_SONGS der Rest gezählt.
 * @param {string[]} songs Titel der Songs
 * @returns {string}
 */
function songsTooltip(songs) {
    const rest = songs.length - TOOLTIP_SONGS;
    return (rest > 1 ? [...songs.slice(0, TOOLTIP_SONGS), `und ${rest} weitere …`] : songs).join('\n');
}

/**
 * Zeigt die Patterns aller Songs (Strumming und Picking Patterns, api/patterns.php) zum Ansehen und Drucken, analog
 * zu den Griffbildern. Je Pattern nur das Raster, als SVG wie im Leadsheet; die Titel der Songs, die es verwenden,
 * stehen im Tooltip.
 * @returns {Promise<void>}
 */
export async function showPatternCatalog() {
    openOverlay(`
        <h2>Patterns</h2>
        <p class="ov-meta">Strumming und Picking Patterns aus den Leadsheets der Songs</p>
        <div class="ov-tools">
            <div class="controls pattern-filter" id="patternFilter" hidden>
                <select id="patGenreSel" aria-label="Nach Genre filtern"><option value="">Alle Genres</option></select>
            </div>
            <button class="btn" type="button" id="toggleChords">Alle zuklappen</button>
            <button class="btn" type="button" id="printChords">Drucken</button>
        </div>
        <div class="catalog-list" id="catalogList"><p class="empty">wird geladen &hellip;</p></div>
    `, false, false, true);
    document.getElementById('printChords').addEventListener('click', () => window.print());
    const list = document.getElementById('catalogList');
    const toggle = document.getElementById('toggleChords');
    const groupsOf = () => [...list.querySelectorAll('details.chord-root')];
    const updateToggle = () => {
        toggle.textContent = groupsOf().some(d => d.open) ? 'Alle zuklappen' : 'Alle aufklappen';
    };
    toggle.addEventListener('click', () => {
        const open = !groupsOf().some(d => d.open);
        for (const group of groupsOf()) group.open = open;
        updateToggle();
    });
    list.addEventListener('toggle', updateToggle, true);
    try {
        const loadingPatterns = import('../lib/patterns.js');
        const loadingSheetView = import('../ui/sheetview.js');
        const {TECHNIQUES} = await loadingPatterns;
        const {gridToSvg, patternGridHtml} = await loadingSheetView;
        const {patterns} = await loadPatterns();
        // Filter für das Genre: nur Werte, die es gibt.
        const genreSel = /** @type {HTMLSelectElement} */ (document.getElementById('patGenreSel'));
        const genres = [...new Set(patterns.flatMap(p => p.genres))].sort((a, b) => a.localeCompare(b, 'de'));
        genreSel.innerHTML = '<option value="">Alle Genres</option>' + genres.map(g =>
            `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');
        document.getElementById('patternFilter').hidden = !genres.length;
        const signatures = [...new Set(patterns.map(p => p.timeSignature))]
            .sort((a, b) => a.localeCompare(b, 'de', {numeric: true}));
        const draw = () => {
            const shown = patterns.filter(p => !genreSel.value || p.genres.includes(genreSel.value));
            // Je Taktart eine Gruppe, darin erst die Strumming, dann die Picking Patterns.
            list.innerHTML = signatures.map(ts => {
                const parts = Object.entries(TECHNIQUES).map(([technique, label]) => {
                    // Die Reihenfolge des Servers bleibt: die häufigsten zuerst.
                    const group = shown.filter(p => p.timeSignature === ts && p.technique === technique);
                    if (!group.length) return '';
                    // Je Bauart eine Zeile, damit Patterns mit einer Zeile mehr (beide Bässe beim Picking Pattern)
                    // nicht neben Patterns ohne stehen; in der Zeile gleich hohe Karten, das Raster unten, sodass die
                    // Zählzeiten auf einer Höhe liegen. Strumming Patterns halten immer Platz für die Betonung frei.

                    /** @type {Map<boolean, typeof group>} */
                    const byRow = new Map();
                    for (const p of group) {
                        const key = technique === 'picking' && /p/i.test(p.steps ?? '') && /q/i.test(p.steps ?? '');
                        byRow.set(key, [...(byRow.get(key) ?? []), p]);
                    }
                    return `<h3 class="pattern-technique">${escapeHtml(label)}s</h3>
                        ${[...byRow].map(([both, row]) => `<div class="chord-root-list pattern-list">${row.map(p => `
                        <section class="chord-group pattern-card ls-size" title="${escapeHtml(songsTooltip(p.songs))}">
                            ${patternGridHtml(p, false, technique === 'strumming' || both)}
                        </section>`).join('')}</div>`).join('')}`;
                }).join('');
                return parts ? `
                    <details class="chord-root" open>
                        <summary>${escapeHtml(ts)}</summary>
                        ${parts}
                    </details>
                ` : '';
            }).join('') || `<p class="empty">${patterns.length ? 'Kein Pattern passt zu diesem Filter.'
                : 'Noch kein Leadsheet hat Patterns (Leadsheet-Editor, Reiter „Strumming“ bzw. „Picking“).'}</p>`;
            // Die Raster als SVG wie im Leadsheet (gesetzt sind sie jetzt; alle Gruppen offen).
            for (const table of list.querySelectorAll('table.pgrid')) gridToSvg(/** @type {HTMLTableElement} */ (table));
            updateToggle();
        };
        genreSel.addEventListener('change', draw);
        draw();
    } catch (err) {
        list.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
    }
}
