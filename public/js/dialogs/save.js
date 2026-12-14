/**
 * Dialoge zum Speichern auf der Bearbeitungsseite: "Speichern" mit Änderungsnotiz (Strg+S), "Änderungen
 * speichern?" beim Beenden, "Speichern nicht möglich" bei Takten mit falscher Länge.
 */

import {closeOverlay, openOverlay} from '../ui/overlay.js';
import {escapeHtml} from '../lib/format.js';
import {loadScoreHistory} from '../lib/api.js';

/** @typedef {import('../pages/editor.js').NoteEditor} NoteEditor */

/** Höchstlänge der Notiz beim Speichern (wie NOTE_MAX in api/lib/file_store.php). */
const NOTE_MAX = 200;

/**
 * Feld für die Änderungsnotiz (Dialoge "Speichern" und "Änderungen speichern?"); vorbelegt wird es danach von
 * fillLastNote().
 * @returns {string} HTML
 */
function noteFieldHtml() {
    return `
        <div class="form-field">
            <input type="text" id="saveNote" maxlength="${NOTE_MAX}" autocomplete="off" placeholder="Änderungsnotiz" aria-label="Änderungsnotiz">
        </div>
    `;
}

/**
 * Belegt das Feld noteFieldHtml() mit der letzten Notiz aus dem Verlauf des Songs vor, solange darin noch nichts
 * steht. Ohne Verlauf oder wenn er nicht lädt, bleibt das Feld leer.
 * @param {string} slug Slug des Songs
 * @returns {Promise<void>}
 */
async function fillLastNote(slug) {
    let note = '';
    try {
        note = (await loadScoreHistory(slug)).find(v => v.note)?.note ?? '';
    } catch (err) {
        return;
    }
    const input = /** @type {?HTMLInputElement} */ (document.getElementById('saveNote'));
    if (!note || !input || input.value) return;
    input.value = note;
    input.select();
}

/**
 * Notiz aus dem Feld noteFieldHtml().
 * @returns {string} ohne Leerraum am Rand, leer ohne Feld
 */
function noteValue() {
    return (/** @type {?HTMLInputElement} */ (document.getElementById('saveNote')))?.value.trim() ?? '';
}

/**
 * Bindet das Feld noteFieldHtml() an: Enter speichert (wie der Knopf).
 * @param {function(): void} save Speichern
 * @returns {void}
 */
function bindNoteField(save) {
    const input = document.getElementById('saveNote');
    input?.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        save();
    });
}

/**
 * Speichern aus der Leiste (Strg+S): Legt es einen Stand in den Verlauf, fragt erst ein Dialog, was sich geändert hat
 * (optional, steht dann im Verlauf).
 * @param {NoteEditor} editor Bearbeitungsseite
 * @returns {void}
 */
export function askSave(editor) {
    if (!editor.dirty || !editor.keepsHistory()) {
        void editor.save();
        return;
    }
    openOverlay(`
        <h2>Speichern</h2>
        ${noteFieldHtml()}
        <div class="struct-actions">
            <button class="btn btn-primary" type="button" id="saveOk">Speichern</button>
            <button class="btn" type="button" id="saveCancel">Abbrechen</button>
        </div>
    `, true);
    const ok = () => {
        const note = noteValue();
        closeOverlay();
        void editor.save(note);
    };
    document.getElementById('saveOk').addEventListener('click', ok);
    document.getElementById('saveCancel').addEventListener('click', closeOverlay);
    bindNoteField(ok);
    document.getElementById('saveNote').focus();
    void fillLastNote(editor.player.slug);
}

/**
 * X-Button verlässt die Bearbeitungsseite; bei ungespeicherten Änderungen fragt ein Dialog, ob sie gespeichert werden.
 * @param {NoteEditor} editor Bearbeitungsseite
 * @returns {void}
 */
export function finish(editor) {
    if (!editor.dirty) {
        editor.onClose(editor.saved);
        return;
    }
    openOverlay(`
        <h2>Änderungen speichern?</h2>
        <p>Möchtest du die Änderungen speichern?</p>
        ${editor.keepsHistory() ? noteFieldHtml() : ''}
        <div class="struct-actions">
            <button class="btn btn-primary" type="button" id="finishSave">Ja, speichern</button>
            <button class="btn" type="button" id="finishDiscard">Nein, verwerfen</button>
        </div>
    `, true);
    if (editor.keepsHistory()) void fillLastNote(editor.player.slug);
    document.getElementById('finishDiscard').addEventListener('click', () => {
        closeOverlay();
        editor.onClose(editor.saved);
    });
    const finishSave = async () => {
        const note = noteValue();
        closeOverlay();
        await editor.save(note);
        // Misslang das Speichern (Meldung unten), bleibt die Bearbeitungsseite offen.
        if (!editor.dirty) editor.onClose(editor.saved);
    };
    document.getElementById('finishSave').addEventListener('click', () => void finishSave());
    bindNoteField(() => void finishSave());
}

/**
 * Dialog statt Speichern: Takte, deren Länge nicht zur Taktart passt, werden so nicht gespeichert. Genannt wird der
 * erste dieser Takte, mit einem Knopf dorthin.
 * @param {NoteEditor} editor Bearbeitungsseite
 * @param {import('../lib/notation.js').BarLengthProblem[]} problems Takte mit falscher Länge (barLengthProblems())
 * @returns {void}
 */
export function refuseSave(editor, problems) {
    const bars = [...new Set(problems.map(p => p.bar.index))].sort((a, b) => a - b);
    const first = problems.find(p => p.bar.index === bars[0]);
    openOverlay(`
        <h2>Speichern nicht möglich</h2>
        <p>In Takt ${bars[0] + 1} passt die Länge nicht zur Taktart (${escapeHtml(first.text)}).</p>
        <div class="struct-actions">
            <button class="btn" type="button" id="refuseGo">Zu Takt ${bars[0] + 1}</button>
            <button class="btn btn-primary" type="button" id="refuseCancel">Abbrechen</button>
        </div>
    `, true);
    document.getElementById('refuseCancel').addEventListener('click', closeOverlay);
    document.getElementById('refuseGo').addEventListener('click', () => {
        closeOverlay();
        const track = first.bar.staff.track.index;
        editor.moveTo(editor.trackIndexes.includes(track) ? {track, bar: bars[0], beat: 0} : {bar: bars[0], beat: 0});
    });
}
