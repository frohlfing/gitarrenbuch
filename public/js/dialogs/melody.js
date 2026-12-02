/**
 * Dialog "Melodie ableiten" (Knopf im Dialog "Spuren").
 */

import * as edit from '../lib/notation.js';
import {lyricsTrack, trackName} from '../lib/notation.js';
import {closeOverlay, isOverlayOpen, openOverlay, openStackedOverlay} from '../ui/overlay.js';
import {escapeHtml} from '../lib/format.js';

/** @typedef {import('../pages/editor.js').NoteEditor} NoteEditor */

/**
 * Dialog "Melodie ableiten" (Knopf im Dialog "Spuren", über ihm geöffnet): Hinweis, dass die höchsten Töne mit
 * Liedtext übernommen werden, der Schalter "Tonhöhe mithilfe der Audiospur korrigieren" (aus; gesperrt, wenn der
 * Song keine Audiospur mit Sync-Punkten hat, der Grund im Tooltip), "Notenwerte vereinfachen" (nicht / auf
 * Sechzehntel / auf Achtel, vorgewählt: nicht) mit dem Schalter "Triolen auflösen" (aus; siehe simplifyRhythm() in
 * notation.js) und wie bei "Rhythmus ableiten" die Radiobuttons "Spur neu anlegen" / "Spur überschreiben".
 * @param {NoteEditor} editor Bearbeitungsseite
 * @param {number} index Spur, aus der die Melodie kommt
 * @returns {void}
 */
export function openMelodyDialog(editor, index) {
    if (!lyricsTrack(editor.score)) {
        editor.toast('Der Song hat keinen Liedtext: Die Melodie richtet sich nach den Silben.');
        return;
    }
    const synced = editor.player.hasAudio && edit.playbackSyncPoints(editor.alphaTab, editor.score).length > 0;
    const why = !editor.player.hasAudio ? 'Keine Audiospur vorhanden.'
        : !synced ? 'Die Audiospur ist noch nicht mit den Noten synchronisiert.' : '';
    const html = `
        <h2>Melodie ableiten aus „${escapeHtml(trackName(editor.score.tracks[index]))}“</h2>
        <p class="rh-hint">Höchste Töne mit Liedtext werden übernommen.</p>
        <label class="rh-switch md-switch" title="${escapeHtml(why)}">
            <input type="checkbox" role="switch" class="switch" id="mdAudio" ${synced ? '' : 'disabled'}> Tonhöhe mithilfe der Audiospur korrigieren
        </label>
        <div class="rh-target" role="radiogroup" aria-label="Notenwerte vereinfachen"
             title="Einsätze und Enden der Noten rücken auf das Raster (höchstens ein halbes Raster weit)">
            <span>Notenwerte vereinfachen:</span>
            <label><input type="radio" name="mdGrid" value="0" checked> nicht verändern</label>
            <label><input type="radio" name="mdGrid" value="16"> auf Sechzehntel</label>
            <label><input type="radio" name="mdGrid" value="8"> auf Achtel</label>
        </div>
        <label class="rh-switch md-switch" title="Triolenviertel + Triolenachtel werden zwei Achtel, drei Triolenachtel Achtel und zwei Sechzehntel">
            <input type="checkbox" role="switch" class="switch" id="mdTriplets"> Triolen auflösen
        </label>
        <div class="rh-target" role="radiogroup" aria-label="Wohin die Melodie kommt">
            <label><input type="radio" name="mdTarget" value="new" checked> Spur neu anlegen</label>
            <label><input type="radio" name="mdTarget" value="overwrite"> Spur überschreiben</label>
        </div>
        <div class="struct-actions">
            <button class="btn btn-primary" type="button" id="mdApply">Übernehmen</button>
            <button class="btn" type="button" id="mdCancel">Abbrechen</button>
        </div>
    `;
    if (isOverlayOpen()) openStackedOverlay(html);
    else openOverlay(html);
    document.getElementById('mdCancel').addEventListener('click', closeOverlay);
    document.getElementById('mdApply').addEventListener('click', () => {
        const audio = (/** @type {HTMLInputElement} */ (document.getElementById('mdAudio'))).checked;
        const grid = Number((/** @type {HTMLInputElement} */ (document.querySelector('input[name="mdGrid"]:checked'))).value);
        const triplets = (/** @type {HTMLInputElement} */ (document.getElementById('mdTriplets'))).checked;
        const overwrite = (/** @type {?HTMLInputElement} */ (document.querySelector('input[name="mdTarget"]:checked')))
            ?.value === 'overwrite';
        closeOverlay();
        void editor.deriveMelody(index, audio, overwrite, {grid: /** @type {0|8|16} */ (grid), triplets});
    });
}
