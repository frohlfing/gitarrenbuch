/**
 * Dialog "Notenwerte prüfen" (Menü "Bereinigen"): Takte mit Notenwerten, die für Anfänger schwer zu lesen sind.
 */

import {closeOverlay, openOverlay} from '../ui/overlay.js';
import {escapeHtml} from '../lib/format.js';
import {durationProblems, trackName} from '../lib/notation.js';

/** @typedef {import('../pages/editor.js').NoteEditor} NoteEditor */

/**
 * Bezeichnung der Arten von durationProblems() im Dialog.
 * @type {Object<string, string>}
 */
const KIND_LABELS = {
    short: 'Kürzer als 16tel',
    dotted16: 'Punktierte 16tel',
    tuplet: 'Triolen',
    sixteenth: '16tel',
};

/**
 * Höchstens so viele Taktnummern je Zeile; dahinter steht die Anzahl aller Takte.
 * @type {number}
 */
const MAX_BAR_LINKS = 40;

/**
 * Menü "Bereinigen", Eintrag "Notenwerte prüfen": zeigt je Spur, in welchen Takten Notenwerte kürzer als eine
 * Sechzehntel, punktierte Sechzehntel, Triolen und (außer in der Melodie) Sechzehntel stehen (durationProblems() in
 * notation.js). "Ändern": passt nicht ins Raster der Patterns (Achtel, Sechzehntel); "wenn möglich vermeiden":
 * Triolen in der Melodie (Spur mit dem Text, Fingerstyle), Sechzehntel außerhalb der Melodie. Ein Klick auf eine Taktzahl setzt den Cursor in dieser Spur dorthin.
 * @param {NoteEditor} editor Bearbeitungsseite
 * @returns {void}
 */
export function checkDurations(editor) {
    const problems = durationProblems(editor.score);
    if (!problems.length) {
        editor.toast('Alle Notenwerte passen: keine Triolen, nichts kürzer als 16tel und keine 16tel in der Begleitung.');
        return;
    }
    const rows = problems.map(p => {
        const links = p.bars.slice(0, MAX_BAR_LINKS).map(b => (
            `<button type="button" data-check-track="${p.track.index}" data-check-bar="${b}" title="Zu Takt ${b + 1}">${b + 1}</button>`
        )).join(' ');
        const more = p.bars.length > MAX_BAR_LINKS ? ` … (${p.bars.length} Takte)` : '';
        return `
            <tr>
                <td>${escapeHtml(trackName(p.track))}</td>
                <td>${KIND_LABELS[p.kind]}</td>
                <td>${p.avoid ? 'ändern' : 'wenn möglich vermeiden'}</td>
                <td class="check-bars">${links}${more}</td>
            </tr>
        `;
    }).join('');
    openOverlay(`
        <h2>Notenwerte prüfen</h2>
        <p>Die Patterns kennen nur Achtel und 16tel. Was nicht in dieses Raster passt, muss geändert werden.
            Ausnahme: In der Melodie und in Fingerstyle sind 16tel in Ordnung und Triolen erlaubt, aber wenn möglich
            zu vermeiden. In der Begleitung sind 16tel wenn möglich zu vermeiden; Triolen-Feeling dort als Achtel mit
            Shuffle schreiben.</p>
        <table class="ebar-table check-table"><thead><tr><th>Spur</th><th>Notenwert</th><th></th><th>Takte</th></tr>
            </thead><tbody>${rows}</tbody>
        </table>
        <div class="struct-actions">
            <button class="btn" type="button" id="checkClose">Schließen</button>
        </div>
    `);
    document.getElementById('checkClose').addEventListener('click', closeOverlay);
    for (const link of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-check-bar]'))) {
        link.addEventListener('click', () => {
            closeOverlay();
            editor.pos = {...editor.pos, track: Number(link.dataset.checkTrack)};
            editor.moveTo({bar: Number(link.dataset.checkBar), beat: 0});
        });
    }
}
