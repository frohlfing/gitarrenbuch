<?php

require_once __DIR__ . '/crud.php';
require_once __DIR__ . '/gp_file.php';
require_once __DIR__ . '/uploadstore.php';

/** Eine hochgeladene Datei ist ungültig (geprüft am Inhalt, nicht an der Endung), z. B. keine GP-Datei. */
class FileValidationException extends RuntimeException
{
}

/**
 * Sucht einen freien Dateinamen, damit Rohmaterial nie überschrieben wird.
 * @param string $dir Zielordner
 * @param string $baseName Dateiname ohne Endung
 * @param string $ext Endung ohne Punkt
 * @return string "$baseName.$ext", bei Kollision "$baseName-2.$ext", "$baseName-3.$ext", ...
 */
function unique_filename(string $dir, string $baseName, string $ext): string
{
    $name = "$baseName.$ext";
    $n = 2;
    while (file_exists("$dir/$name")) {
        $name = "$baseName-$n.$ext";
        $n++;
    }
    return $name;
}

/**
 * Dateiname ohne Endung, wie er im Upload-Ordner stehen darf: der ursprüngliche (Groß- und Kleinschreibung,
 * Leerzeichen, Umlaute bleiben), nur ohne Pfad, Steuerzeichen und die unter Windows verbotenen Zeichen
 * (\ / : * ? " < > |, jeweils durch ein Leerzeichen ersetzt), ohne Leerzeichen und Punkte an den Enden (Windows) und
 * höchstens 150 Zeichen lang. Die unter Windows reservierten Namen (CON, NUL, COM1 …) bekommen " Datei" angehängt.
 * @param string $baseName ursprünglicher Dateiname ohne Endung
 * @return string zulässiger Name; leer, wenn nichts übrig bleibt
 */
function safe_basename(string $baseName): string
{
    $name = mb_check_encoding($baseName, 'UTF-8') ? $baseName : mb_convert_encoding($baseName, 'UTF-8', 'Windows-1252');
    $name = (string)preg_replace('/[\x00-\x1f\x7f\\\\\/:*?"<>|]+/u', ' ', $name);
    $name = trim((string)preg_replace('/ {2,}/', ' ', $name), ' .');
    $name = rtrim(mb_substr($name, 0, 150), ' .');
    return preg_match('/^(con|prn|aux|nul|com\d|lpt\d)$/i', $name) ? "$name Datei" : $name;
}

/**
 * Legt eine hochgeladene Datei als Rohmaterial unter data/songs/<slug>/upload/ ab (siehe upload_dir()). Liegt dort
 * schon eine Datei mit gleichem Inhalt (MD5), wird nichts abgelegt. Die Datei behält ihren Namen (safe_basename());
 * ist er belegt, wird ein Zähler angehängt (siehe unique_filename()): Im Upload-Ordner wird nie etwas überschrieben
 * oder verändert.
 * @param string $slug Song, zu dem die Datei gehört (der Ordner muss existieren)
 * @param string $localPath lokale Datei; wird nur gelesen
 * @param string $originalName ursprünglicher Dateiname, daraus wird der Name im Upload-Ordner gebildet
 * @param string|null $ext Endung ohne Punkt, sonst die des ursprünglichen Namens (z. B. nach Erkennung am Inhalt)
 * @return string Dateiname im Upload-Ordner (bei gleichem Inhalt der bereits vorhandene)
 * @throws RuntimeException wenn der Upload-Ordner nicht angelegt oder die Datei nicht kopiert werden kann
 */
function store_original(string $slug, string $localPath, string $originalName, ?string $ext = null): string
{
    $origDir = upload_dir($slug);
    if (!is_dir($origDir) && !mkdir($origDir, 0775, true) && !is_dir($origDir)) {
        throw new RuntimeException('Upload-Ordner konnte nicht angelegt werden');
    }
    $hash = md5_file($localPath);
    foreach (glob("$origDir/*") ?: [] as $existing) {
        if (is_file($existing) && md5_file($existing) === $hash) {
            return basename($existing);
        }
    }
    // Name und Endung ohne pathinfo(): Das hängt vom Gebietsschema ab und kann Umlaute am Anfang verschlucken.
    $name = (string)preg_replace('#^.*[\\\\/]#', '', $originalName);
    $dot = strrpos($name, '.');
    $ext ??= strtolower($dot !== false ? substr($name, $dot + 1) : '') ?: 'bin';
    $baseName = safe_basename($dot !== false ? substr($name, 0, $dot) : $name) ?: 'Datei';
    $name = unique_filename($origDir, $baseName, $ext);
    if (!copy($localPath, "$origDir/$name")) {
        throw new RuntimeException("$originalName konnte nicht im Upload-Ordner gespeichert werden");
    }
    return $name;
}

/**
 * Höchstgröße der Noten (score.atex). Die größten Songs im Archiv kommen auf rund 300 KB.
 * @var int Bytes
 */
const SCORE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Höchstlänge der Notiz beim Speichern, was sich geändert hat (siehe history_note(); NOTE_MAX in js/pages/editor.js).
 * @var int Zeichen
 */
const NOTE_MAX = 200;

/**
 * Prüft Noten im Format alphaTex, bevor sie gespeichert werden. Den Inhalt selbst kann nur alphaTab im Browser
 * auswerten; geprüft werden deshalb nur Größe und dass es Text in UTF-8 ist.
 * @param string $tex Noten als alphaTex
 * @return void
 * @throws FileValidationException wenn die Noten leer, zu groß oder kein Text sind
 */
function validate_score(string $tex): void
{
    if (trim($tex) === '') {
        throw new FileValidationException('Keine Noten übermittelt');
    }
    if (strlen($tex) > SCORE_MAX_BYTES) {
        throw new FileValidationException(
            'Noten sind zu groß (Limit: ' . (int)(SCORE_MAX_BYTES / 1024 / 1024) . ' MB)'
        );
    }
    if (!mb_check_encoding($tex, 'UTF-8') || str_contains($tex, "\0")) {
        throw new FileValidationException('Noten sind kein Text in UTF-8');
    }
}

/**
 * Speichert die Noten eines neuen Songs als score.atex, beim Import zusammen mit der Original-GP-Datei: Diese
 * kommt unverändert als Rohmaterial in den Upload-Ordner (siehe store_original()), eine eingebettete Audiospur wird zu
 * audio.mp3 (siehe extract_gp_audio()). Die Noten wandelt der Browser vorher mit alphaTab um, ohne Titel, Interpret
 * und die übrigen Angaben (die stehen nur in song.json). Hat der Song eine Audiospur, fallen Sync-Punkte außerhalb
 * von ihr weg (siehe drop_sync_points_outside()). Nur einmal je Song möglich: Gibt es schon Noten, wird abgelehnt.
 * @param string $slug Song, zu dem die Noten gehören
 * @param string $tex Noten als alphaTex
 * @param string|null $gpPath lokale Original-GP-Datei; wird nur gelesen, Aufräumen bleibt Sache des Aufrufers.
 *                            null, wenn die Noten im Formular entstanden sind
 * @param string $gpName ursprünglicher Dateiname der GP-Datei, daraus wird der Name im Upload-Ordner gebildet
 * @param string $gpSource Quelle der GP-Datei (meist die Seite des Tabs), wird beim Upload festgehalten
 * @return array der aktualisierte Song
 * @throws FileValidationException|NotFoundException|ConflictException|RuntimeException
 */
function store_new_score(
    string  $slug,
    string  $tex,
    ?string $gpPath = null,
    string  $gpName = '',
    string  $gpSource = ''
): array
{
    if (read_song_json($slug) === null) {
        throw new NotFoundException("Song '$slug' nicht gefunden");
    }
    validate_score($tex);
    $ext = $gpPath !== null ? detect_gp_format($gpPath) : null;
    if ($gpPath !== null && $ext === null) {
        throw new FileValidationException('Keine Guitar-Pro-Datei (unterstützt: GP3 bis GP8)');
    }

    $dir = song_dir($slug);
    $scorePath = "$dir/" . SONG_FILES['score'];
    if (is_file($scorePath)) {
        throw new ConflictException('Der Song hat bereits Noten');
    }
    if ($gpPath !== null) {
        $original = store_original($slug, $gpPath, $gpName, $ext);
        record_upload($slug, $original, $gpSource !== '' ? $gpSource : null);
        extract_gp_audio(upload_dir($slug) . "/$original", $dir);
    }
    $seconds = is_file("$dir/" . SONG_FILES['audio']) ? mp3_duration("$dir/" . SONG_FILES['audio']) : null;
    if ($seconds !== null) {
        $tex = drop_sync_points_outside($tex, $seconds);
    }
    if (file_put_contents($scorePath, $tex) === false) {
        throw new RuntimeException('Noten konnten nicht gespeichert werden');
    }

    return touch_song($slug);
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
 * Legt beim Speichern die bisherige Fassung in den Verlauf (auf der Bearbeitungsseite der Knopf "Verlauf", siehe
 * list_score_history()). Jede Fassung heißt history/score-<Zeitpunkt ihres Speicherns>: .txt ist die Notiz dazu (was
 * sich geändert hat), .atex und .json sind score.atex und score.json unverändert. Die aktuelle Fassung hat nur die
 * .txt; beim nächsten Speichern kommen ihre Noten dazu, und die neue Fassung bekommt ihre .txt. Es bleiben die letzten
 * SCORE_HISTORY_KEEP früheren Fassungen.
 * @param string $slug Slug des Songs (score.atex muss existieren)
 * @param string $note was sich ändert (history_note()), leer = keine Notiz
 * @return void
 * @throws RuntimeException wenn history/ nicht angelegt oder eine Datei nicht geschrieben werden kann
 */
function keep_score_history(string $slug, string $note = ''): void
{
    $dir = song_dir($slug) . '/history';
    if (!is_dir($dir) && !mkdir($dir, 0775) && !is_dir($dir)) {
        throw new RuntimeException('history/ konnte nicht angelegt werden');
    }
    $base = "$dir/" . current_history_id($slug);
    if (!copy(song_dir($slug) . '/' . SONG_FILES['score'], "$base.atex")) {
        throw new RuntimeException('Die bisherigen Noten konnten nicht gesichert werden');
    }
    if (is_file(leadsheet_path($slug)) && !copy(leadsheet_path($slug), "$base.json")) {
        throw new RuntimeException('Die bisherigen Angaben für das Leadsheet konnten nicht gesichert werden');
    }
    // Nicht der Name der eben abgelegten Fassung (zweimal Speichern in derselben Sekunde).
    $name = 'score-' . date('Ymd-His');
    for ($n = 2; is_file("$dir/$name.txt") || is_file("$dir/$name.atex"); $n++) {
        $name = 'score-' . date('Ymd-His') . "-$n";
    }
    if (file_put_contents("$dir/$name.txt", $note) === false) {
        throw new RuntimeException('Die Notiz konnte nicht gesichert werden');
    }
    // Zeitstempel im Namen: alphabetisch = zeitlich sortiert.
    $versions = glob("$dir/score-*.atex") ?: [];
    sort($versions);
    foreach (array_slice($versions, 0, max(0, count($versions) - SCORE_HISTORY_KEEP)) as $old) {
        @unlink($old);
        @unlink(substr($old, 0, -5) . '.json');
        @unlink(substr($old, 0, -5) . '.txt');
    }
}

/**
 * Listet den Verlauf eines Songs (siehe keep_score_history()): zuerst die aktuelle Fassung, dann die früheren, die
 * neueste zuerst.
 * @param string $slug Slug des Songs
 * @return array[] je Fassung id (z. B. "score-20261031-224255"), time (gespeichert, "2026-10-31 22:42:55"), size
 *                 (Bytes), note (was sich beim Speichern geändert hat, leer ohne) und current (aktuelle Fassung, weder
 *                 zu laden noch zu löschen)
 */
function list_score_history(string $slug): array
{
    $dir = song_dir($slug) . '/history';
    $score = song_dir($slug) . '/' . SONG_FILES['score'];
    $entry = static function (string $id, string $file, bool $current) use ($dir): ?array {
        if (!preg_match(HISTORY_ID_PATTERN, $id, $m)) {
            return null;
        }
        $note = "$dir/$id.txt";
        return ['id' => $id, 'time' => "$m[1]-$m[2]-$m[3] $m[4]:$m[5]:$m[6]", 'size' => (int)filesize($file),
            'note' => is_file($note) ? (string)file_get_contents($note) : '', 'current' => $current];
    };
    $list = [];
    if (is_file($score)) {
        $list[] = $entry(current_history_id($slug), $score, true);
    }
    $files = glob("$dir/score-*.atex") ?: [];
    rsort($files);
    foreach ($files as $file) {
        $list[] = $entry(basename($file, '.atex'), $file, false);
    }
    return array_values(array_filter($list));
}

/**
 * Notiz für den Verlauf aus der Anfrage (Parameter note): eine Zeile, höchstens NOTE_MAX Zeichen.
 * @return string leer ohne Notiz
 */
function history_note(): string
{
    $note = trim((string)preg_replace('/\s+/u', ' ', (string)($_GET['note'] ?? '')));
    return mb_substr($note, 0, NOTE_MAX);
}

/**
 * Pfad einer aufgehobenen Fassung der Noten.
 * @param string $slug Slug des Songs
 * @param string $id Kennung aus list_score_history()
 * @return string Pfad der Datei
 * @throws NotFoundException wenn es die Fassung nicht gibt (auch bei einer Kennung, die keine ist)
 */
function score_history_path(string $slug, string $id): string
{
    $known = static fn(array $version): bool => $version['id'] === $id && !$version['current'];
    if (!array_any(list_score_history($slug), $known)) {
        throw new NotFoundException('Fassung nicht gefunden');
    }
    return song_dir($slug) . "/history/$id.atex";
}

/**
 * Angaben für das Leadsheet eines aufgehobenen Stands (siehe keep_score_history()).
 * @param string $slug Slug des Songs
 * @param string $id Kennung aus list_score_history()
 * @return array die Angaben von damals (score.json), leer ohne
 * @throws NotFoundException wenn es den Stand nicht gibt
 */
function score_history_leadsheet(string $slug, string $id): array
{
    $json = substr(score_history_path($slug, $id), 0, -5) . '.json';
    $data = is_file($json) ? json_decode((string)file_get_contents($json), true) : null;
    return is_array($data) ? $data : [];
}

/**
 * Löscht einen aufgehobenen Stand (Noten, Angaben für das Leadsheet und Notiz).
 * @param string $slug Slug des Songs
 * @param string $id Kennung aus list_score_history()
 * @return void
 * @throws NotFoundException wenn es den Stand nicht gibt
 */
function delete_score_history(string $slug, string $id): void
{
    $path = score_history_path($slug, $id);
    @unlink(substr($path, 0, -5) . '.json');
    @unlink(substr($path, 0, -5) . '.txt');
    if (!unlink($path)) {
        throw new RuntimeException('Der Stand konnte nicht gelöscht werden');
    }
}

/**
 * Ersetzt die Noten eines Songs (score.atex), z. B. aus dem Sync-Editor oder dem Editor. Nur für Songs, die schon
 * Noten haben; neue Noten kommen über store_new_score(). Die bisherige Fassung kommt vorher nach history/ (siehe
 * keep_score_history()). Hat der Song eine Audiospur, fallen Sync-Punkte außerhalb von ihr weg
 * (drop_sync_points_outside()). Geschrieben wird erst daneben und dann umbenannt, damit nie eine halbe Datei
 * entsteht.
 * @param string $slug Slug des Songs
 * @param string $tex Noten als alphaTex
 * @param string $note was sich ändert (steht im Verlauf beim bisherigen Stand), leer = keine Notiz
 * @return array der aktualisierte Song
 * @throws FileValidationException|NotFoundException|RuntimeException
 */
function store_score(string $slug, string $tex, string $note = ''): array
{
    if (read_song_json($slug) === null) {
        throw new NotFoundException("Song '$slug' nicht gefunden");
    }
    validate_score($tex);
    $target = song_dir($slug) . '/' . SONG_FILES['score'];
    if (!is_file($target)) {
        throw new NotFoundException('Der Song hat noch keine Noten');
    }
    $audio = song_dir($slug) . '/' . SONG_FILES['audio'];
    $seconds = is_file($audio) ? mp3_duration($audio) : null;
    if ($seconds !== null) {
        $tex = drop_sync_points_outside($tex, $seconds);
    }
    keep_score_history($slug, $note);
    $tmp = "$target.tmp";
    if (file_put_contents($tmp, $tex) === false || !rename($tmp, $target)) {
        @unlink($tmp);
        throw new RuntimeException('Noten konnten nicht gespeichert werden');
    }
    return touch_song($slug);
}

/**
 * Liefert eine Datei aus data/ mit ETag aus (beantwortet unveränderte Anfragen mit 304) und beendet das Skript.
 * "private": Die Seite ist per Basic Auth geschützt, Proxys dürfen die Antwort nicht für andere zwischenspeichern.
 * "no-cache": Der Browser darf cachen, muss aber jedes Mal nachfragen, weil sich die Datei beim Speichern ändert.
 * @param string $path auszuliefernde Datei
 * @param string $mime Content-Type der Antwort
 * @return never
 */
function send_file(string $path, string $mime): never
{
    $etag = '"' . dechex(filemtime($path)) . '-' . dechex(filesize($path)) . '"';
    header('Cache-Control: private, no-cache');
    header('ETag: ' . $etag);
    if (trim($_SERVER['HTTP_IF_NONE_MATCH'] ?? '') === $etag) {
        http_response_code(304);
        exit;
    }
    header('Content-Type: ' . $mime);
    header('Content-Length: ' . filesize($path));
    readfile($path);
    exit;
}

/**
 * Legt eine MP3 als audio.mp3 eines Songs ab (ersetzt eine vorhandene). Geprüft wird nur der Anfang der Datei
 * (ID3-Kopf oder MP3-Frame); Länge und Qualität bestimmt bin/fetchaudio.php beim Umwandeln. Sync-Punkte der Noten,
 * die außerhalb der neuen Audiospur liegen, werden entfernt (drop_sync_points_outside(), mit Eintrag im Verlauf).
 * @param string $slug Slug des Songs
 * @param string $localPath lokale MP3-Datei; wird nur gelesen, Aufräumen bleibt Sache des Aufrufers
 * @return array der aktualisierte Song
 * @throws FileValidationException|NotFoundException|RuntimeException
 */
function store_audio(string $slug, string $localPath): array
{
    if (read_song_json($slug) === null) {
        throw new NotFoundException("Song '$slug' nicht gefunden");
    }
    $size = (int)filesize($localPath);
    if ($size === 0 || $size > MAX_UPLOAD_BYTES) {
        throw new FileValidationException(
            'Audiodatei leer oder größer als ' . intdiv(MAX_UPLOAD_BYTES, 1024 * 1024) . ' MB'
        );
    }
    $head = (string)file_get_contents($localPath, false, null, 0, 3);
    $isMp3 = str_starts_with($head, 'ID3')
        || (strlen($head) > 1 && ord($head[0]) === 0xFF && (ord($head[1]) & 0xE0) === 0xE0);
    if (!$isMp3) {
        throw new FileValidationException('Keine MP3-Datei');
    }
    // Erst daneben schreiben, dann umbenennen: Wer gerade abspielt, bekommt nie eine halbe Datei.
    $target = song_dir($slug) . '/' . SONG_FILES['audio'];
    $tmp = "$target.tmp";
    if (!copy($localPath, $tmp) || !rename($tmp, $target)) {
        @unlink($tmp);
        throw new RuntimeException('Audiodatei konnte nicht gespeichert werden');
    }
    $scorePath = song_dir($slug) . '/' . SONG_FILES['score'];
    $seconds = mp3_duration($target);
    if ($seconds !== null && is_file($scorePath)) {
        $tex = (string)file_get_contents($scorePath);
        $fitted = drop_sync_points_outside($tex, $seconds);
        if ($fitted !== $tex) {
            return store_score($slug, $fitted, 'Sync-Punkte außerhalb der neuen Audiospur entfernt');
        }
    }
    return touch_song($slug);
}

/**
 * Entfernt die Sync-Punkte, die nicht auf der Audiospur liegen (vor ihrem Anfang oder hinter ihrem Ende): Dort gibt
 * es nichts, woran sich die Wiedergabe ausrichten könnte. Die übrigen Zeilen bleiben unverändert.
 * @param string $tex Noten als alphaTex
 * @param float $seconds Länge der Audiospur in Sekunden
 * @return string Noten ohne diese Sync-Punkte
 */
function drop_sync_points_outside(string $tex, float $seconds): string
{
    // alphaTex: \sync (Takt Wiederholung Millisekunden [Position im Takt]), eine Zeile je Punkt.
    return (string)preg_replace_callback(
        '/^[ \t]*\\\\sync \(\d+ \d+ (-?[\d.]+)(?: [\d.]+)?\)[ \t]*(?:\r?\n|$)/m',
        fn(array $m): string => (float)$m[1] < 0 || (float)$m[1] > $seconds * 1000 ? '' : $m[0],
        $tex
    );
}

/**
 * Länge einer MP3 in Sekunden, aus ihren Frames gezählt (auf dem Server gibt es kein ffprobe). Gezählt werden
 * MPEG-Layer-III-Frames; ein Xing-/Info-Frame am Anfang enthält keinen Klang und zählt nicht. Bis auf einige
 * Millisekunden (Verzögerung des Encoders) dasselbe wie bei ffprobe.
 * @param string $path MP3-Datei
 * @return float|null Sekunden; null, wenn die Datei keine lesbaren Frames hat
 */
function mp3_duration(string $path): ?float
{
    $data = @file_get_contents($path);
    if ($data === false) {
        return null;
    }
    $length = strlen($data);
    $pos = 0;
    if (str_starts_with($data, 'ID3') && $length >= 10) {
        // Größe des ID3v2-Kopfs: 4 Bytes zu je 7 Bit, mit Fußzeile 10 Bytes mehr.
        $size = (ord($data[6]) & 0x7F) << 21 | (ord($data[7]) & 0x7F) << 14 | (ord($data[8]) & 0x7F) << 7
            | (ord($data[9]) & 0x7F);
        $pos = 10 + $size + ((ord($data[5]) & 0x10) ? 10 : 0);
    }
    $bitrates = [
        1 => [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
        2 => [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    ];
    $rates = [44100, 48000, 32000];
    $seconds = 0.0;
    $frames = 0;
    while ($pos + 4 <= $length) {
        $h = unpack('N', $data, $pos)[1];
        $version = ($h >> 19) & 3; // 3 = MPEG 1, 2 = MPEG 2, 0 = MPEG 2.5
        $bitrate = ($h >> 12) & 15;
        $rate = ($h >> 10) & 3;
        if (($h & 0xFFE00000) !== 0xFFE00000 || $version === 1 || (($h >> 17) & 3) !== 1 || $bitrate === 0
            || $bitrate === 15 || $rate === 3) {
            // Kein Frame (Metadaten, Müll): Byte für Byte weitersuchen.
            $pos++;
            continue;
        }
        $mpeg1 = $version === 3;
        $sampleRate = $rates[$rate] / ($mpeg1 ? 1 : ($version === 2 ? 2 : 4));
        $size = intdiv(($mpeg1 ? 144 : 72) * $bitrates[$mpeg1 ? 1 : 2][$bitrate] * 1000, $sampleRate)
            + (($h >> 9) & 1);
        $info = $frames === 0 ? strpos(substr($data, $pos, $size), 'Xing') ?: strpos(substr($data, $pos, $size), 'Info')
            : false;
        if ($info !== false) {
            // LAME-Kopf hinter den Feldern des Info-Frames ("LAME", bei ffmpeg "Lavc"): Stille, die der Encoder vorn
            // und hinten angefügt hat (je 12 Bit, 21 Bytes nach dem Namen); ffprobe rechnet sie ebenso heraus.
            $flags = unpack('N', $data, $pos + $info + 4)[1];
            $lame = $pos + $info + 8 + ($flags & 1 ? 4 : 0) + ($flags & 2 ? 4 : 0) + ($flags & 4 ? 100 : 0)
                + ($flags & 8 ? 4 : 0);
            if (in_array(substr($data, $lame, 4), ['LAME', 'Lavc'], true)) {
                $gap = unpack('N', "\0" . substr($data, $lame + 21, 3))[1];
                $seconds -= (($gap >> 12) + ($gap & 0xFFF)) / $sampleRate;
            }
        } else {
            $seconds += ($mpeg1 ? 1152 : 576) / $sampleRate;
        }
        $frames++;
        $pos += $size;
    }
    return $frames ? max(0.0, $seconds) : null;
}
