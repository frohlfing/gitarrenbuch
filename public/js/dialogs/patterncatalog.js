/**
 * Dialog "Patterns" aus dem Menü ☰ der Übersichtsseite: die Patterns aus den Leadsheets aller Songs, die häufigsten
 * zuerst, zum Ansehen und Drucken.
 */

import {escapeHtml} from '../lib/format.js';
import {loadPatterns} from '../lib/api.js';
import {openOverlay} from '../ui/overlay.js';

/**
 * Zeigt die Patterns aller Songs (Strumming und Picking Patterns, api/patterns.php) zum Ansehen und Drucken, analog
 * zu den Griffbildern. Je Pattern die Zahl der Songs, die es verwenden, und deren Titel im Tooltip.
 * @returns {Promise<void>}
 */
export async function showPatternCatalog() {
    openOverlay(`
        <h2>Patterns</h2>
        <p class="ov-meta">Strumming und Picking Patterns aus den Leadsheets der Songs</p>
        <div class="ov-tools">
            <div class="controls pattern-filter" id="patternFilter" hidden>
                <select id="patTsSel" aria-label="Nach Taktart filtern"><option value="">Alle Taktarten</option></select>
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
        const {patternGridHtml} = await loadingSheetView;
        const {patterns} = await loadPatterns();
        // Filter für Taktart und Genre: nur Werte, die es gibt.
        const fill = (select, values, all) => {
            select.innerHTML = `<option value="">${all}</option>` + values.map(v =>
                `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
        };
        const tsSel = /** @type {HTMLSelectElement} */ (document.getElementById('patTsSel'));
        const genreSel = /** @type {HTMLSelectElement} */ (document.getElementById('patGenreSel'));
        fill(tsSel, [...new Set(patterns.map(p => p.timeSignature))].sort((a, b) => a.localeCompare(b, 'de', {numeric: true})),
            'Alle Taktarten');
        const genres = [...new Set(patterns.flatMap(p => p.genres))].sort((a, b) => a.localeCompare(b, 'de'));
        fill(genreSel, genres, 'Alle Genres');
        genreSel.hidden = !genres.length;
        document.getElementById('patternFilter').hidden = false;
        const draw = () => {
            const shown = patterns.filter(p => (!tsSel.value || p.timeSignature === tsSel.value)
                && (!genreSel.value || p.genres.includes(genreSel.value)));
            list.innerHTML = Object.entries(TECHNIQUES).map(([technique, label]) => {
                // Die Reihenfolge des Servers bleibt: die häufigsten zuerst.
                const group = shown.filter(p => p.technique === technique);
                if (!group.length) return '';
                // Je Bauart eine Zeile, damit Patterns mit einer Zeile mehr (beide Bässe beim Picking Pattern) nicht
                // neben Patterns ohne stehen; in der Zeile gleich hohe Karten, das Raster unten, sodass Titel und
                // Zählzeiten auf einer Höhe liegen. Strumming Patterns halten immer Platz für die Betonung frei.

                /** @type {Map<boolean, typeof group>} */
                const byRow = new Map();
                for (const p of group) {
                    const key = technique === 'picking' && /p/i.test(p.steps ?? '') && /q/i.test(p.steps ?? '');
                    byRow.set(key, [...(byRow.get(key) ?? []), p]);
                }
                return `
                    <details class="chord-root" open>
                        <summary>${escapeHtml(label)}s</summary>
                        ${[...byRow].map(([both, row]) => `<div class="chord-root-list pattern-list">${row.map(p => `
                        <section class="chord-group pattern-card" title="${escapeHtml(p.songs.join('\n'))}">
                            <!-- Das Raster steht nur dabei, wenn es nicht der Normalfall (Achtel) ist. -->
                            <h3>${p.count} Song${p.count === 1 ? '' : 's'}</h3>
                            <div class="pattern-meta">${escapeHtml(p.timeSignature)}${p.grid === 16 ? ' · Sechzehntel' : ''}</div>
                            ${p.genres.length ? `<div class="pattern-meta">${escapeHtml(p.genres.join(', '))}</div>` : ''}
                            ${patternGridHtml(p, false, technique === 'strumming' || both)}
                        </section>`).join('')}</div>`).join('')}
                    </details>
                `;
            }).join('') || `<p class="empty">${patterns.length ? 'Kein Pattern passt zu diesem Filter.'
                : 'Noch kein Leadsheet hat Patterns (Leadsheet-Editor, Reiter „Strumming“ bzw. „Picking“).'}</p>`;
            updateToggle();
        };
        tsSel.addEventListener('change', draw);
        genreSel.addEventListener('change', draw);
        draw();
    } catch (err) {
        list.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
    }
}
