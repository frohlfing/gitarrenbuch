<?php

require_once __DIR__ . '/slug.php';
require_once __DIR__ . '/youtubeinfo.php';

/** Eingaben eines Songs sind ungültig; $errors enthält die einzelnen Meldungen. */
class ValidationException extends RuntimeException
{
    /**
     * @param string[] $errors Fehlermeldungen
     */
    public function __construct(public readonly array $errors)
    {
        parent::__construct(implode('; ', $errors));
    }
}

/** Song-Slug existiert nicht. */
class NotFoundException extends RuntimeException
{
}

/** Ziel-Slug beim Rename ist bereits belegt. */
class ConflictException extends RuntimeException
{
}

/**
 * Erlaubte Schlüssel in sources (Herkunft des Rohmaterials).
 * @var string[]
 */
const SONG_SOURCES = ['youtube'];

/**
 * Weitere Angaben aus der GP-Datei, beim Import 1:1 übernommen und in song.json als eigene Felder vor notes
 * gespeichert (die Noten enthalten keine Angaben; beim GP-Export werden sie wieder eingesetzt). Das Gitarrenbuch nutzt
 * sie vorerst nicht, das Formular "Song bearbeiten" lässt sie unverändert.
 * @var array<string, string> Feld in song.json => Bezeichnung in Guitar Pro
 */
const SONG_INFO_FIELDS = [
    'subtitle' => 'Untertitel',
    'album' => 'Album',
    'words' => 'Text',
    'music' => 'Musik',
    'copyright' => 'Copyright',
    'tab' => 'Tab-Autor',
    'instructions' => 'Anweisungen',
];

/**
 * Einstufungen eines Songs (Feld level in song.json): kann ich, übe ich gerade, kann ich nicht. Ohne Einstufung
 * fehlt das Feld. Gesetzt wird sie wie der Favorit (Feld favorite) im Formular "Stammdaten" (update_song()); die
 * Bezeichnungen stehen in js/lib/api.js.
 * @var string[]
 */
const SONG_LEVELS = ['can', 'practice', 'cannot'];

/**
 * Höchstlänge des Grunds einer Baustelle (Feld wip.reason in song.json).
 * @var int
 */
const SONG_WIP_REASON_MAX = 5000;


/**
 * Höchstlänge der Hinweise zur Spielweise auf dem Leadsheet (leadsheet.instructions, siehe api/leadsheet.php).
 * @var int
 */
const LEADSHEET_TEXT_MAX = 5000;

/**
 * Dateien im Songordner, deren Vorhandensein die API als "files" mitliefert (Liste der Schlüssel der vorhandenen
 * Dateien). Wird bei jedem Lesen aus dem Dateisystem bestimmt und nicht in song.json gespeichert, damit es nicht
 * veralten kann.
 * @var array<string, string> Schlüssel in files => Dateiname
 */
const SONG_FILES = [
    'score' => 'score.atex',
    'audio' => 'audio.mp3',
    'cover' => 'cover.jpg',
];

/**
 * Absoluter Pfad zum Ordner eines Songs (existiert nicht zwingend).
 * @param string $slug Slug des Songs
 * @return string Ordnerpfad ohne "/" am Ende
 */
function song_dir(string $slug): string
{
    return SONGS_DIR . '/' . $slug;
}

/**
 * Absoluter Pfad zum Ordner mit dem hochgeladenen Rohmaterial eines Songs (data/songs/<slug>/upload, existiert nicht
 * zwingend). Quelle und Beschreibung der Dateien stehen im Feld uploads von song.json (siehe api/lib/uploadstore.php).
 * @param string $slug Slug des Songs
 * @return string Ordnerpfad ohne "/" am Ende
 */
function upload_dir(string $slug): string
{
    return song_dir($slug) . '/upload';
}

/**
 * Liest und dekodiert song.json eines Songs.
 * @param string $slug Slug des Songs
 * @return array|null Inhalt von song.json; null, fals Slug ungültig, Ordner/Datei fehlt oder JSON ungültig ist
 */
function read_song_json(string $slug): ?array
{
    if (!is_valid_slug($slug)) {
        return null;
    }
    $path = song_dir($slug) . '/song.json';
    if (!is_file($path)) {
        return null;
    }
    $data = json_decode(file_get_contents($path), true);
    return is_array($data) ? $data : null;
}

/**
 * Schreibt $song als song.json (überschreibt eine vorhandene Datei vollständig). Die berechneten Felder files und
 * tracks werden nicht gespeichert, die Angaben für das Leadsheet stehen in score.json (write_leadsheet()).
 * @param string $slug Slug des Songs, der Ordner muss existieren
 * @param array $song zu speichernde Felder
 * @return void
 */
function write_song_json(string $slug, array $song): void
{
    unset($song['files'], $song['tracks'], $song['lyrics'], $song['saved'], $song['leadsheet']);
    // Leeres sources muss als {} statt [] gespeichert werden (json_decode() liefert dafür ein leeres Array).
    $song['sources'] = (object)($song['sources'] ?? []);
    file_put_contents(
        song_dir($slug) . '/song.json',
        json_encode($song, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT) . "\n"
    );
}

/**
 * Pfad der Angaben für das Leadsheet eines Songs (score.json neben score.atex, Aufbau siehe api/leadsheet.php).
 * @param string $slug Slug des Songs
 * @return string Pfad der Datei (existiert nicht zwingend)
 */
function leadsheet_path(string $slug): string
{
    return song_dir($slug) . '/score.json';
}

/**
 * Angaben für das Leadsheet eines Songs (score.json).
 * @param string $slug Slug des Songs
 * @return array Angaben; leer ohne
 */
function read_leadsheet(string $slug): array
{
    $path = leadsheet_path($slug);
    $data = is_file($path) ? json_decode((string)file_get_contents($path), true) : null;
    return is_array($data) ? $data : [];
}

/**
 * Schreibt die Angaben für das Leadsheet eines Songs (score.json); ohne Angaben fällt die Datei weg.
 * @param string $slug Slug des Songs, der Ordner muss existieren
 * @param array $data Angaben
 * @return void
 * @throws RuntimeException wenn die Datei nicht geschrieben werden kann
 */
function write_leadsheet(string $slug, array $data): void
{
    $path = leadsheet_path($slug);
    if (!$data) {
        @unlink($path);
        return;
    }
    // Leeres chords muss als {} statt [] gespeichert werden.
    if (array_key_exists('chords', $data)) {
        $data['chords'] = (object)$data['chords'];
    }
    $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT) . "\n";
    if (file_put_contents($path, $json) === false) {
        throw new RuntimeException('Die Angaben für das Leadsheet konnten nicht gespeichert werden');
    }
}

/**
 * Alle Unterordner von SONGS_DIR (= alle Slugs), unsortiert.
 * @return string[] Slugs; leer, falls SONGS_DIR noch gar nicht existiert (frische Installation, bevor das erste
 *                  Song angelegt wurde)
 */
function list_song_slugs(): array
{
    if (!is_dir(SONGS_DIR)) {
        return [];
    }
    $slugs = [];
    foreach (scandir(SONGS_DIR) ?: [] as $entry) {
        if ($entry !== '.' && $entry !== '..' && is_dir(SONGS_DIR . '/' . $entry)) {
            $slugs[] = $entry;
        }
    }
    return $slugs;
}

/**
 * Namen der Spuren aus score.atex, in der Reihenfolge der Partitur (z. B. aus `\track ("Guitar" "Guitar")` der
 * erste Name).
 * @param string $slug Slug des Songs
 * @return string[] Spurnamen; leer, wenn es keine Partitur gibt
 */
function read_track_names(string $slug): array
{
    $path = song_dir($slug) . '/' . SONG_FILES['score'];
    if (!is_file($path)) {
        return [];
    }
    preg_match_all('/\\\\track\s*\(?\s*"((?:[^"\\\\]|\\\\.)*)"/', file_get_contents($path), $matches);
    return array_map('stripslashes', $matches[1]);
}

/**
 * Ob score.atex Liedtext hat: mindestens eine Silbe mit einem Buchstaben oder einer Ziffer (alphaTex `lyrics "Hap-"`
 * bzw. `lyrics (0 "Hap-")`; leere Strophen aus Guitar Pro zählen nicht).
 * @param string $slug Slug des Songs
 * @return bool false auch, wenn es keine Partitur gibt
 */
function score_has_lyrics(string $slug): bool
{
    $path = song_dir($slug) . '/' . SONG_FILES['score'];
    if (!is_file($path)) {
        return false;
    }
    $syllable = '/\blyrics\s*(?:\(\s*\d+\s+)?"(?:[^"\\\\]|\\\\.)*?[\p{L}\p{N}]/u';
    return preg_match($syllable, file_get_contents($path)) === 1;
}

/**
 * Muster einer Kennung im Verlauf: "score-" und der Zeitpunkt des Speicherns, z. B. "score-20261031-224255".
 * @var string
 */
const HISTORY_ID_PATTERN = '/^score-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?$/';

/**
 * Kennung der aktuellen Fassung im Verlauf: die neueste Notiz ohne Noten daneben (siehe keep_score_history()). Ohne
 * eine (importierte Noten, noch nie gespeichert) der Zeitpunkt der letzten Änderung von score.atex.
 * @param string $slug Slug des Songs
 * @return string Kennung, z. B. "score-20261031-224255"
 */
function current_history_id(string $slug): string
{
    $dir = song_dir($slug) . '/history';
    $notes = glob("$dir/score-*.txt") ?: [];
    rsort($notes);
    foreach ($notes as $note) {
        if (!is_file(substr($note, 0, -4) . '.atex')) {
            return basename($note, '.txt');
        }
    }
    return 'score-' . date('Ymd-His', (int)filemtime(song_dir($slug) . '/' . SONG_FILES['score']));
}

/**
 * Zeitpunkt, zu dem die aktuelle Fassung der Noten gespeichert wurde (wie im Verlauf, aus current_history_id()).
 * @param string $slug Slug des Songs
 * @return string|null z. B. "2026-10-31 22:42:55"; null ohne score.atex
 */
function score_saved_time(string $slug): ?string
{
    if (!is_file(song_dir($slug) . '/' . SONG_FILES['score'])
        || !preg_match(HISTORY_ID_PATTERN, current_history_id($slug), $m)) {
        return null;
    }
    return "$m[1]-$m[2]-$m[3] $m[4]:$m[5]:$m[6]";
}

/**
 * Ergänzt $song um die berechneten Felder files (welche Dateien im Songordner vorhanden sind), tracks, lyrics und
 * saved.
 * @param string $slug Slug des Songs
 * @param array $song Inhalt von song.json
 * @return array $song mit files (Liste der Schlüssel aus SONG_FILES, deren Datei vorhanden ist, z. B.
 *               ["score", "audio", "cover"]), tracks (Spurnamen, siehe read_track_names()), lyrics (ob es Liedtext
 *               gibt, siehe score_has_lyrics()), saved (Zeitpunkt der aktuellen Fassung der Noten, siehe
 *               score_saved_time(); fehlt ohne Noten) und sources als Objekt
 */
function with_file_flags(string $slug, array $song): array
{
    $dir = song_dir($slug);
    $song['sources'] = (object)($song['sources'] ?? []);
    $song['files'] = array_keys(array_filter(SONG_FILES, fn(string $name) => is_file($dir . '/' . $name)));
    $song['tracks'] = read_track_names($slug);
    $song['lyrics'] = score_has_lyrics($slug);
    $saved = score_saved_time($slug);
    if ($saved !== null) {
        $song['saved'] = $saved;
    } else {
        unset($song['saved']);
    }
    // Die Angaben für das Leadsheet aus score.json, z. B. die Takte pro Zeile für den Player.
    $leadsheet = read_leadsheet($slug);
    if ($leadsheet) {
        $song['leadsheet'] = $leadsheet;
    } else {
        unset($song['leadsheet']);
    }
    // Die Angaben zu den Uploads liefert api/uploads.php.
    unset($song['uploads']);
    return $song;
}

/**
 * Liest einen einzelnen Song inkl. files.
 * @param string $slug Slug des Songs
 * @return array|null der Song; null, wenn nicht gefunden
 */
function get_song(string $slug): ?array
{
    $song = read_song_json($slug);
    return $song === null ? null : with_file_flags($slug, $song);
}

/**
 * Liest alle Songs inkl. files.
 * @return array[] alphabetisch nach Titel sortiert (das Frontend sortiert clientseitig ggf. um)
 */
function list_songs(): array
{
    $songs = [];
    foreach (list_song_slugs() as $slug) {
        $song = get_song($slug);
        if ($song !== null) {
            $songs[] = $song;
        }
    }
    usort($songs, fn(array $a, array $b) => strcasecmp((string)$a['title'], (string)$b['title']));
    return $songs;
}

/**
 * Vergleichsschlüssel für Interpret + Titel (case-insensitiv, Leerraum am Rand ignoriert).
 * @param string $artist Interpret
 * @param string $title Titel
 * @return string Schlüssel für den Vergleich
 */
function song_identity(string $artist, string $title): string
{
    return mb_strtolower(trim($artist)) . "\n" . mb_strtolower(trim($title));
}

/**
 * Prüft, ob es Interpret + Titel schon gibt.
 * @param string $artist Interpret
 * @param string $title Titel
 * @param string|null $excludeSlug schließt den eigenen Song beim Update aus
 * @return bool true, wenn ein anderer Song mit Interpret + Titel existiert
 */
function song_exists(string $artist, string $title, ?string $excludeSlug = null): bool
{
    $needle = song_identity($artist, $title);
    foreach (list_song_slugs() as $slug) {
        if ($slug === $excludeSlug) {
            continue;
        }
        $s = read_song_json($slug);
        if ($s !== null && song_identity((string)($s['artist'] ?? ''), (string)$s['title']) === $needle) {
            return true;
        }
    }
    return false;
}

/**
 * Prüft die rohen Request-Daten eines Songs.
 * @param array $data Request-Daten (siehe PUT api/songs.php bzw. meta von api/import.php)
 * @return string[] Fehlermeldungen, leer wenn valide
 */
function validate_song_input(array $data): array
{
    $errors = [];

    if (trim((string)($data['title'] ?? '')) === '') {
        $errors[] = 'title ist erforderlich';
    }
    foreach (['artist', 'notes', ...array_keys(SONG_INFO_FIELDS)] as $field) {
        if (isset($data[$field]) && !is_string($data[$field])) {
            $errors[] = "$field muss ein Text sein";
        }
    }
    if (isset($data['tags']) && !is_array($data['tags'])) {
        $errors[] = 'tags muss ein Array sein';
    }
    if (isset($data['sources']) && !is_array($data['sources'])) {
        $errors[] = 'sources muss ein Objekt sein';
    }
    if (isset($data['youtubeSeconds']) && (!is_int($data['youtubeSeconds']) || $data['youtubeSeconds'] < 0)) {
        $errors[] = 'youtubeSeconds muss eine ganze Zahl ab 0 sein';
    }
    if (isset($data['favorite']) && !is_bool($data['favorite'])) {
        $errors[] = 'favorite muss true oder false sein';
    }
    if (isset($data['level']) && !in_array($data['level'], SONG_LEVELS, true)) {
        $errors[] = 'level muss ' . implode(', ', SONG_LEVELS) . ' oder null sein';
    }
    if (isset($data['wip'])) {
        $wip = $data['wip'];
        if (!is_array($wip) || !is_string($wip['reason'] ?? '') || mb_strlen($wip['reason'] ?? '') > SONG_WIP_REASON_MAX
            || !is_array($wip['tracks'] ?? []) || !array_is_list($wip['tracks'] ?? [])
            || array_filter($wip['tracks'] ?? [], fn($t) => !is_string($t)) || !is_bool($wip['audio'] ?? false)) {
            $errors[] = 'wip muss {reason: Text bis ' . SONG_WIP_REASON_MAX
                . ' Zeichen, tracks: Spurnamen, audio: true/false} oder null sein';
        }
    }

    return $errors;
}

/**
 * Baut aus rohen Request-Daten die vom Store verwalteten Felder, mit Defaults/Typumwandlung. Tonart, Capo,
 * Tuning und Tempo gehören nicht dazu: Sie stehen nur in den Noten. Eine YouTube-Quelle wird auf
 * "https://www.youtube.com/watch?v=<ID>" gekürzt (siehe youtube_watch_url()). youtubeSeconds ist die Länge dieses
 * Clips; das Formular ermittelt sie nur, wenn sich die URL ändert, und speichert sie hier, damit YouTube nicht bei
 * jedem Öffnen abgefragt wird. Ohne YouTube-Quelle ist sie null.
 * @param array $data bereits validierte Request-Daten (siehe validate_song_input())
 * @return array title, artist, tags, die Felder aus SONG_INFO_FIELDS, notes, sources, youtubeSeconds
 */
function normalize_song_fields(array $data): array
{
    $optionalText = fn(string $field) => trim((string)($data[$field] ?? '')) ?: null;

    $tags = array_map(fn($t) => trim((string)$t), $data['tags'] ?? []);
    $tags = array_values(array_unique(array_filter($tags, fn(string $t) => $t !== '')));

    $sources = [];
    foreach (SONG_SOURCES as $key) {
        $url = trim((string)($data['sources'][$key] ?? ''));
        if ($key === 'youtube') {
            $url = youtube_watch_url($url);
        }
        if ($url !== '') {
            $sources[$key] = $url;
        }
    }

    $info = [];
    foreach (array_keys(SONG_INFO_FIELDS) as $field) {
        $info[$field] = $optionalText($field);
    }

    return [
        'title' => trim((string)($data['title'] ?? '')),
        'artist' => $optionalText('artist'),
        'tags' => $tags,
        ...$info,
        'notes' => $optionalText('notes'),
        'sources' => (object)$sources,
        'youtubeSeconds' => isset($sources['youtube']) && isset($data['youtubeSeconds'])
            ? (int)$data['youtubeSeconds'] : null,
    ];
}

/**
 * Bildet den Slug aus Interpret + Titel.
 * @param array $fields normalisierte Felder (siehe normalize_song_fields())
 * @return string Slug, z. B. "cat-stevens-father-and-son"
 * @throws ValidationException wenn sich daraus kein gültiger Ordnername ergibt
 */
function song_base_slug(array $fields): string
{
    $baseSlug = slugify(trim(($fields['artist'] ?? '') . ' ' . $fields['title']));
    if ($baseSlug === '') {
        throw new ValidationException(['Titel ergibt keinen gültigen Ordnernamen']);
    }
    return $baseSlug;
}

/**
 * Übernimmt die Baustelle aus dem Request in einen Song: Grund, betroffene Spuren (Namen) und ob die Audiospur dazugehört
 * (nur gespeichert, wenn ja). null löscht sie; fehlt das Feld, bleibt die gespeicherte.
 * @param array<string, mixed> $song Song
 * @param array<string, mixed> $data geprüfte Request-Daten (validate_song_input())
 * @return array<string, mixed> Song mit Baustelle
 */
function apply_song_wip(array $song, array $data): array
{
    if (!array_key_exists('wip', $data)) {
        return $song;
    }
    if (is_array($data['wip'])) {
        $song['wip'] = [
            'reason' => trim((string)($data['wip']['reason'] ?? '')),
            'tracks' => array_values(array_unique(array_filter(array_map('trim', $data['wip']['tracks'] ?? [])))),
        ];
        if (($data['wip']['audio'] ?? false) === true) {
            $song['wip']['audio'] = true;
        }
    } else {
        unset($song['wip']);
    }

    return $song;
}

/**
 * Legt einen neuen Song an: validiert, vergibt Slug/created, erstellt den Ordner und schreibt song.json.
 * @param array $data Request-Daten (siehe PUT api/songs.php bzw. meta von api/import.php)
 * @return array der neue Song inkl. files
 * @throws ValidationException|RuntimeException
 */
function create_song(array $data): array
{
    $errors = validate_song_input($data);
    if ($errors) {
        throw new ValidationException($errors);
    }

    $fields = normalize_song_fields($data);
    if (song_exists((string)$fields['artist'], $fields['title'])) {
        throw new ValidationException(['Song mit diesem Interpreten und Titel gibt es schon']);
    }

    $slug = unique_slug(song_base_slug($fields));

    if (!mkdir(song_dir($slug), 0775, true) && !is_dir(song_dir($slug))) {
        throw new RuntimeException('Song-Ordner konnte nicht angelegt werden');
    }

    $now = date('c');
    $song = array_merge($fields, [
        'slug' => $slug,
        'created' => $now,
        'updated' => $now,
    ]);
    // Spuren mit Schlägen, die der Editor nicht unterstützt, sind beim Import schon Baustelle.
    $song = apply_song_wip($song, $data);
    // Die Anweisungen aus der GP-Datei sind Hinweise des Tab-Autors zur Spielweise: Sie belegen die Spielweise auf dem
    // Leadsheet vor. Das Feld instructions oben bleibt, wie es aus der Datei kam.
    write_song_json($slug, $song);
    if (($fields['instructions'] ?? null) !== null) {
        write_leadsheet($slug, ['patterns' => [], 'tabs' => [], 'chords' => [], 'links' => [],
            'instructions' => mb_substr($fields['instructions'], 0, LEADSHEET_TEXT_MAX)]);
    }
    return with_file_flags($slug, $song);
}

/**
 * Aktualisiert einen Song. Ändern sich Interpret oder Titel so, dass der Slug wechselt, wird der
 * Ordner umbenannt – bei Fehlschlag bleibt der alte Zustand vollständig erhalten.
 * Ändert sich die YouTube-URL, wird die bisherige audio.mp3 entfernt (siehe delete_audio()).
 * @param string $slug bisheriger Slug des Songs
 * @param array $data Request-Daten (siehe PUT api/songs.php)
 * @return array der aktualisierte Song inkl. files (ggf. mit neuem Slug)
 * @throws NotFoundException|ValidationException|ConflictException|RuntimeException
 */
function update_song(string $slug, array $data): array
{
    $existing = read_song_json($slug);
    if ($existing === null) {
        throw new NotFoundException("Song '$slug' nicht gefunden");
    }

    $errors = validate_song_input($data);
    if ($errors) {
        throw new ValidationException($errors);
    }

    // Das Formular schickt die Angaben aus SONG_INFO_FIELDS nicht mit (nicht angezeigt): Fehlen sie, bleiben die
    // gespeicherten.
    $data += array_intersect_key($existing, SONG_INFO_FIELDS);
    $fields = normalize_song_fields($data);
    // Ohne youtubeSeconds (z. B. Aufruf per Skript) bleibt die gespeicherte Länge, solange die URL gleich ist.
    if (!array_key_exists('youtubeSeconds', $data)
        && ($fields['sources']->youtube ?? null) === ($existing['sources']['youtube'] ?? null)) {
        $fields['youtubeSeconds'] = $existing['youtubeSeconds'] ?? null;
    }
    if (song_exists((string)$fields['artist'], $fields['title'], $slug)) {
        throw new ValidationException(['Song mit diesem Interpreten und Titel gibt es schon']);
    }

    $newBaseSlug = song_base_slug($fields);
    $newSlug = $newBaseSlug === $slug ? $slug : unique_slug($newBaseSlug, $slug);

    if ($newSlug !== $slug) {
        $oldDir = song_dir($slug);
        $newDir = song_dir($newSlug);
        if (is_dir($newDir)) {
            throw new ConflictException("Zielordner '$newSlug' existiert bereits");
        }
        if (!rename($oldDir, $newDir)) {
            throw new RuntimeException('Umbenennen des Song-Ordners fehlgeschlagen');
        }
    }

    // Anderer YouTube-Clip: Die Audiospur passt nicht mehr dazu (und die Sync-Punkte meist auch nicht). Wird die URL
    // nur gelöscht, bleibt die Audiospur.
    $newUrl = $fields['sources']->youtube ?? null;
    if ($newUrl !== null && $newUrl !== ($existing['sources']['youtube'] ?? null)) {
        delete_audio($newSlug);
    }

    // $fields zweimal: Das erste bestimmt die Reihenfolge der Schlüssel (neu hinzugekommene Felder landen so an
    // ihrem Platz statt am Ende), das zweite die Werte. Übrige Felder aus $existing (created usw.) bleiben erhalten.
    $song = array_merge($fields, $existing, $fields, ['slug' => $newSlug, 'updated' => date('c')]);
    // Einstufung und Favorit (Formular "Stammdaten"): nur gesetzt gespeichert, kein "favorite": false und kein
    // "level": null bei jedem Song. Fehlen sie im Request (z. B. Aufruf per Skript), bleiben die gespeicherten.
    if (array_key_exists('favorite', $data)) {
        if ($data['favorite']) {
            $song['favorite'] = true;
        } else {
            unset($song['favorite']);
        }
    }
    if (array_key_exists('level', $data)) {
        if ($data['level'] !== null) {
            $song['level'] = $data['level'];
        } else {
            unset($song['level']);
        }
    }
    $song = apply_song_wip($song, $data);
    write_song_json($newSlug, $song);
    return with_file_flags($newSlug, $song);
}

/**
 * Entfernt audio.mp3 eines Songs, z. B. weil ein anderer YouTube-Clip eingetragen wurde. Danach hat der Song keine
 * Audiospur mehr, und bin/fetchaudio.php holt die neue. Das Original des bisherigen Clips bleibt als Upload beim Song
 * (upload/youtube-<Video-ID>.<ext>, Quelle: die YouTube-URL). Ohne audio.mp3 passiert nichts.
 * @param string $slug Slug des Songs
 * @return void
 * @throws RuntimeException wenn die Datei nicht gelöscht werden kann
 */
function delete_audio(string $slug): void
{
    $audio = song_dir($slug) . '/' . SONG_FILES['audio'];
    if (is_file($audio) && !unlink($audio)) {
        throw new RuntimeException('Audiospur konnte nicht entfernt werden');
    }
}

/**
 * Setzt nur das Änderungsdatum (z. B. nach einem Datei-Upload).
 * @param string $slug Slug des Songs
 * @return array der aktualisierte Song inkl. files
 * @throws NotFoundException
 */
function touch_song(string $slug): array
{
    $song = read_song_json($slug);
    if ($song === null) {
        throw new NotFoundException("Song '$slug' nicht gefunden");
    }
    $song['updated'] = date('c');
    write_song_json($slug, $song);
    return with_file_flags($slug, $song);
}

/**
 * Entfernt den kompletten Songordner samt hochgeladenem Rohmaterial (upload/).
 * @param string $slug Slug des Songs
 * @return void
 * @throws NotFoundException|RuntimeException
 */
function delete_song(string $slug): void
{
    if (read_song_json($slug) === null) {
        throw new NotFoundException("Song '$slug' nicht gefunden");
    }
    remove_directory_recursive(song_dir($slug));
}

/**
 * Löscht einen Ordner samt Inhalt rekursiv (PHP hat dafür keine eingebaute Funktion).
 * Prüft die Rückgabewerte von unlink()/rmdir() bewusst: Unter Windows kann ein kurzzeitiger Datei-Lock
 * (z. B. Windows Search/Virenscanner) das Löschen verhindern, die API darf dann keinen Erfolg melden.
 * @param string $dir zu löschender Ordner
 * @return void
 * @throws RuntimeException wenn eine Datei oder der Ordner selbst nicht gelöscht werden konnte
 */
function remove_directory_recursive(string $dir): void
{
    foreach (scandir($dir) ?: [] as $item) {
        if ($item === '.' || $item === '..') {
            continue;
        }
        $path = $dir . '/' . $item;
        if (is_dir($path)) {
            remove_directory_recursive($path);
        } elseif (!unlink($path)) {
            throw new RuntimeException("Datei konnte nicht gelöscht werden: $path");
        }
    }
    if (!rmdir($dir)) {
        throw new RuntimeException("Ordner konnte nicht gelöscht werden: $dir");
    }
}
