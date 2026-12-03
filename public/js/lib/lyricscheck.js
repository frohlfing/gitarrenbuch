/**
 * Prüfungen im Panel "Liedtext" (je ein Knopf): suchen im Liedtext fragwürdige Stellen und schlagen eine Korrektur
 * vor. Deutsch und Englisch; die Sprache erkennt detectLanguage() an häufigen Wörtern.
 *
 * - Silben prüfen: Trennmuster (hyphen, wie TeX), nur für Wörter aus dem Wörterbuch: Hat ein Wort mehr Silben als im
 *   Text getrennt, kommt die Trennung als Vorschlag; reichen die freien Noten dahinter nicht, schafft das Übernehmen
 *   Platz in den Noten (makeSyllableRoom() in notation.js). Gleich viele Silben, nur anders getrennt: die richtige
 *   Trennung.
 * - Rechtschreibung prüfen: Wörterbuch (nspell mit Hunspell-Wörterbüchern), deutsche zusammengesetzte Wörter gelten,
 *   wenn ihre Teile im Wörterbuch stehen (compoundKnown()).
 * - Silben auf Pausen: In der Melodie fehlt dort eine Note (kein Vorschlag, der Text kann das nicht lösen).
 *
 * Bibliotheken und Wörterbücher liegen unter vendor/hyphen und vendor/nspell und werden erst beim ersten Prüfen
 * geladen.
 */

/**
 * Prüfung: Silbentrennung, Rechtschreibung oder Silben auf Pausen.
 * @typedef {'syllables'|'spelling'|'rests'} LyricsCheck
 */

/**
 * Sprache des Liedtexts.
 * @typedef {'de'|'en'} LyricsLanguage
 */

/**
 * Werkzeuge einer Sprache.
 * @typedef {Object} LanguageTools
 * @property {LyricsLanguage} lang Sprache
 * @property {function(string): string[]} hyphenate Silben eines Worts
 * @property {function(string): boolean} known ob ein Wort richtig geschrieben ist
 * @property {function(string): string[]} suggest Vorschläge für ein falsch geschriebenes Wort, die besten zuerst
 */

/**
 * Silbe im Liedtext-Feld mit ihrem Schlag.
 * @typedef {Object} PlacedSyllable
 * @property {number} from Anfang im Text
 * @property {number} to Ende im Text
 * @property {number} bar Takt (Index)
 * @property {boolean} rest ob der Schlag eine Pause ist
 * @property {number} free freie Noten (ohne Silbe) danach bis zur nächsten Silbe im selben Abschnitt
 */

/**
 * Fragwürdige Stelle.
 * @typedef {Object} LyricsIssue
 * @property {'rest'|'spelling'|'split'|'hyphen'} kind Art
 * @property {number} from Anfang des Worts im Text
 * @property {number} to Ende des Worts im Text
 * @property {string} word Wort, wie es im Text steht
 * @property {number} bar Takt der ersten Silbe (Index)
 * @property {string} message Erklärung
 * @property {string[]} suggestions Ersatz für das Wort (leer: nur überspringen)
 * @property {string} key Kennung für "Überspringen": Prüfung und Wort (klein, ohne Trennung und Satzzeichen), bei
 *   Pausen Prüfung und Stelle
 */

/** Häufige Wörter je Sprache für detectLanguage(). */
const COMMON = {
    de: new Set(('der die das und ich du er sie es wir ihr nicht ist bin bist sind ein eine einen mit auf für von zu '
        + 'dass den dem des im in wie was wenn aber auch noch nur so mir mich dir dich uns mein dein hat hab habe '
        + 'kein keine war wird schon doch mal').split(' ')),
    en: new Set(('the and you i me my your to of a in is it that be on for with this all are was have not but '
        + 'what so can do don\'t know love we they she he will just when oh no up down like get got there').split(' ')),
};

/** Satzzeichen vor und nach einem Wort. */
const LEADING = /^[("'„“‚‘»«¿¡]+/;
const TRAILING = /[.,!?;:)"'“”‘’…»«]+$/;

/**
 * Erkennt die Sprache eines Liedtexts an häufigen Wörtern (bei Gleichstand Deutsch).
 * @param {string} text Liedtext
 * @returns {LyricsLanguage}
 */
export function detectLanguage(text) {
    const count = {de: 0, en: 0};
    for (const raw of text.toLowerCase().replace(/-/g, '').split(/[^\p{L}']+/u)) {
        if (COMMON.de.has(raw)) count.de++;
        if (COMMON.en.has(raw)) count.en++;
    }
    return count.en > count.de ? 'en' : 'de';
}

/** Geladene Werkzeuge je Sprache. @type {Map<LyricsLanguage, Promise<LanguageTools>>} */
const loaded = new Map();

/**
 * Lädt Trennmuster und Wörterbuch einer Sprache (einmal je Seite).
 * @param {LyricsLanguage} lang Sprache
 * @returns {Promise<LanguageTools>}
 * @throws {Error} wenn eine Datei nicht zu laden ist
 */
export function loadLanguage(lang) {
    if (!loaded.has(lang)) {
        const promise = (async () => {
            const url = name => new URL(`../../vendor/${name}`, import.meta.url).href;
            const fetchText = async name => {
                const response = await fetch(url(name));
                if (!response.ok) throw new Error(`${name} nicht gefunden`);
                return response.text();
            };
            const [{default: createHyphenator}, {default: nspell}, patterns, aff, dic] = await Promise.all([
                import('../../vendor/hyphen/hyphen.mjs'),
                import('../../vendor/nspell/nspell.mjs'),
                fetchText(`hyphen/${lang === 'de' ? 'de-1996' : 'en-us'}.json`),
                fetchText(`nspell/${lang}.aff`),
                fetchText(`nspell/${lang}.dic`),
            ]);
            const hyphenator = createHyphenator(JSON.parse(patterns), {hyphenChar: '-'});
            const speller = nspell({aff, dic});
            const variants = word => [...new Set([word, word.toLowerCase(),
                word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()])];
            const direct = word => variants(word).some(w => speller.correct(w));
            return {
                lang,
                hyphenate: word => hyphenator(word).split('-').filter(Boolean),
                known: word => direct(word) || (lang === 'de' && compoundKnown(word, direct)),
                suggest: word => speller.suggest(word).slice(0, 3),
            };
        })();
        // Beim nächsten Versuch neu laden, wenn es nicht ging.
        promise.catch(() => loaded.delete(lang));
        loaded.set(lang, promise);
    }
    return /** @type {Promise<LanguageTools>} */ (loaded.get(lang));
}

/**
 * Ob ein deutsches Wort aus bekannten Wörtern zusammengesetzt ist (höchstens drei Teile, je mindestens drei
 * Buchstaben, mit Fugen-s/-n/-es/-en am ersten Teil oder einem Verbstamm als erstem Teil), z. B. "Machoschwein",
 * "stinkbesoffenes".
 * @param {string} word Wort
 * @param {function(string): boolean} direct ob ein Wort im Wörterbuch steht (auch klein bzw. groß geschrieben)
 * @param {number} [depth] erlaubte weitere Teile
 * @returns {boolean}
 */
function compoundKnown(word, direct, depth = 2) {
    for (let i = 3; i <= word.length - 3; i++) {
        const head = word.slice(0, i);
        const tail = word.slice(i);
        const heads = [head, ...['s', 'n', 'es', 'en'].filter(f => head.length > f.length + 2 && head.endsWith(f))
            .map(f => head.slice(0, -f.length))];
        if (!heads.some(direct) && !direct(`${head}en`)) continue;
        if (direct(tail) || (depth > 1 && compoundKnown(tail, direct, depth - 1))) return true;
    }
    return false;
}

/**
 * Wörter eines Liedtexts mit Stelle (ohne Abschnittszeilen und "_").
 * @param {string} text Liedtext
 * @returns {{from: number, to: number, text: string}[]}
 */
function words(text) {
    const out = [];
    let offset = 0;
    for (const line of text.split('\n')) {
        if (!/^\s*\[[^\]]*]\s*$/.test(line)) {
            for (const m of line.matchAll(/\S+/g)) {
                if (m[0] !== '_') out.push({from: offset + m.index, to: offset + m.index + m[0].length, text: m[0]});
            }
        }
        offset += line.length + 1;
    }
    return out;
}

/**
 * Setzt ein Wort aus Silben zusammen, mit den Satzzeichen des alten davor und dahinter.
 * @param {string} lead Satzzeichen davor
 * @param {string[]} parts Silben
 * @param {string} trail Satzzeichen dahinter
 * @returns {string}
 */
const compose = (lead, parts, trail) => lead + parts.join('-') + trail;

/**
 * Fragwürdige Stellen eines Liedtexts für eine Prüfung, in der Reihenfolge des Texts:
 * - "syllables": Wörter aus dem Wörterbuch mit mehr Silben als im Text getrennt ("split") oder anders getrennt
 *   ("hyphen"); unbekannte Wörter zählen nicht (dafür ist die Rechtschreibung da).
 * - "spelling": Wörter, die nicht im Wörterbuch stehen.
 * - "rests": Wörter mit einer Silbe auf einer Pause (braucht keine Werkzeuge).
 * @param {LyricsCheck} check Prüfung
 * @param {string} text Liedtext im Feld
 * @param {PlacedSyllable[]} syllables Silben mit ihrem Schlag
 * @param {?LanguageTools} tools Werkzeuge der Sprache (nicht für "rests")
 * @param {Set<string>} ignored übersprungene Stellen (LyricsIssue.key)
 * @returns {LyricsIssue[]}
 */
export function findIssues(check, text, syllables, tools, ignored) {
    /** @type {LyricsIssue[]} */
    const issues = [];
    for (const w of words(text)) {
        const placed = syllables.filter(s => s.from >= w.from && s.to <= w.to);
        if (!placed.length) continue;
        const lead = w.text.match(LEADING)?.[0] ?? '';
        const trail = w.text.slice(lead.length).match(TRAILING)?.[0] ?? '';
        const core = w.text.slice(lead.length, w.text.length - trail.length);
        const parts = core.split('-').filter(Boolean);
        const plain = parts.join('');
        const base = {from: w.from, to: w.to, word: w.text, bar: placed[0].bar};
        if (check === 'rests') {
            const key = `rests:${w.from}`;
            if (placed.some(s => s.rest) && !ignored.has(key)) {
                issues.push({...base, kind: 'rest', key, suggestions: [], message: `„${w.text}“ steht auf einer Pause`});
            }
            continue;
        }
        const key = `${check}:${plain.toLowerCase()}`;
        // Nur Wörter aus Buchstaben (mit Apostroph), keine Zahlen, "_"-Verbindungen oder einzelne Buchstaben.
        if (!tools || ignored.has(key) || plain.length < 2 || !/^[\p{L}']+$/u.test(plain)) continue;
        const known = tools.known(plain);
        if (check === 'spelling') {
            if (known) continue;
            const suggestions = tools.suggest(plain).map(s => compose(lead, parts.length > 1 ? tools.hyphenate(s) : [s], trail));
            issues.push({...base, kind: 'spelling', key, suggestions, message: `„${plain}“ steht nicht im Wörterbuch`});
            continue;
        }
        if (!known) continue;
        const hyphenated = tools.hyphenate(plain);
        if (hyphenated.length > parts.length) {
            issues.push({
                ...base, kind: 'split', key, suggestions: [compose(lead, hyphenated, trail)],
                message: `„${plain}“ hat ${hyphenated.length} Silben`
            });
        } else if (hyphenated.length === parts.length && parts.length > 1
            && hyphenated.join('-').toLowerCase() !== parts.join('-').toLowerCase()) {
            issues.push({
                ...base, kind: 'hyphen', key, suggestions: [compose(lead, hyphenated, trail)],
                message: `„${core}“ wird anders getrennt`
            });
        }
    }
    return issues;
}
