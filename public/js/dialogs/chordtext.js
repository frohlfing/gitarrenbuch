/**
 * Dialog "Liedtext mit Akkorden einfügen" auf der Bearbeitungsseite: Text im Format ChordPro oder "Akkorde über Text"
 * hineinkopieren (z. B. von einer Tab-Seite). Eine kurze Prüfung (chordTextFormat()) zeigt, welches Format erkannt ist;
 * nur dann lässt sich der Text übernehmen (NoteEditor.insertChordText()).
 */

import {chordTextFormat} from '../lib/chordfile.js';
import {closeOverlay, openOverlay} from '../ui/overlay.js';

/** @typedef {import('../pages/editor.js').NoteEditor} NoteEditor */

/** Namen der Formate für den Hinweis unter dem Feld. */
const FORMAT_NAMES = {chordpro: 'ChordPro', chordsOverText: 'Akkorde über Text'};

/**
 * Hinweis zum Inhalt des Feldes: erkanntes Format mit Zahl der Akkorde oder, warum der Text nicht passt.
 * @param {string} content Inhalt des Feldes
 * @returns {{ok: boolean, text: string}} ok: Text lässt sich übernehmen; text leer bei leerem Feld
 */
function check(content) {
    if (!content.trim()) return {ok: false, text: ''};
    const {format, chords} = chordTextFormat(content);
    if (!format) {
        return {
            ok: false,
            text: 'Weder ChordPro noch Akkorde über Text: keine Akkorde in eckigen Klammern im Text und keine '
                + 'Akkordzeile über einer Textzeile.'
        };
    }
    return {ok: true, text: `Erkannt: ${FORMAT_NAMES[format]}, ${chords} ${chords === 1 ? 'Akkord' : 'Akkorde'}.`};
}

/**
 * Öffnet den Dialog.
 * @param {NoteEditor} editor Bearbeitungsseite
 * @returns {void}
 */
export function openChordText(editor) {
    openOverlay(`
        <h2>Liedtext mit Akkorden einfügen</h2>
        <div class="form-field">
            <label for="chordTextInput" class="chordtext-label">Text im ChordPro-Format ([Am]Text) oder „Akkorde über Text“</label>
            <textarea id="chordTextInput" class="chordtext-input" spellcheck="false" autocomplete="off"></textarea>
            <div class="hint" id="chordTextHint" aria-live="polite"></div>
        </div>
        <div class="btn-row">
            <button class="btn btn-primary" id="chordTextOk" type="button" disabled>Übernehmen</button>
            <button class="btn" id="chordTextCancel" type="button">Abbrechen</button>
        </div>
    `);
    const input = /** @type {HTMLTextAreaElement} */ (document.getElementById('chordTextInput'));
    const hint = document.getElementById('chordTextHint');
    const ok = /** @type {HTMLButtonElement} */ (document.getElementById('chordTextOk'));
    const update = () => {
        const result = check(input.value);
        hint.textContent = result.text;
        hint.classList.toggle('hint-warn', !result.ok);
        ok.disabled = !result.ok;
    };
    input.addEventListener('input', update);
    update();
    ok.addEventListener('click', () => {
        const text = input.value;
        closeOverlay();
        void editor.insertChordText(text);
    });
    document.getElementById('chordTextCancel').addEventListener('click', closeOverlay);
    input.focus();
}
