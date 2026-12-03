# Idee: "Picking ableiten"

Stand: Idee, noch nicht umgesetzt. Dieses Dokument dient als Briefing für die Umsetzung.

## Zweck

Picking-Spuren aus Guitar Pro sind oft uneinheitlich: Jeder Takt ist etwas anders gezupft, manche in Triolen,
einzelne Töne passen nicht zum Akkord. Für das Gitarrenbuch (Anfänger, Lagerfeuer) soll daraus eine einheitliche
Begleitung werden, die sich leicht lernen lässt.

"Picking ableiten" ist das Gegenstück zu "Rhythmus ableiten" (Strumming) und "Melodie ableiten": ein Button je Spur im
Spuren-Dialog.

## Ablauf

1. **Muster erkennen:** Aus der gewählten Spur werden die Picking Patterns der Takte abgeleitet und nach Häufigkeit
   sortiert, wie es "Rhythmus ableiten" für Strumming tut.
2. **Auf die Spur ausrollen:** Das gewählte Muster wird Takt für Takt in die Zielspur geschrieben. Welche Saiten
   klingen, folgt aus dem Akkord, der an der Stelle steht, und seinem Griff (der Bass z. B. ist immer der tiefste Ton
   des Griffs).

Ziel ist eine neue Spur oder eine vorhandene, die überschrieben wird, je nachdem, was angeklickt ist (wie bei "Melodie
ableiten"). Die Zielspur wird **nicht** zur Akkordspur: Die Akkorde bleiben, wo sie sind; die Picking-Spur liest sie
nur.

## Muster unabhängig vom Akkord

Damit ein Muster für jeden Akkord gilt, beschreibt es nicht Bund und Saite, sondern den Finger. Diese Schreibweise gibt
es schon für Picking Patterns (`public/js/lib/patterns.js`, Kopf der Datei):

- p = Daumen auf dem tiefen Bass (tiefste gegriffene Saite des Akkords), q = Daumen auf dem Wechselbass
- i = g-Saite, m = b-Saite, a = hohe e-Saite
- mehrere Buchstaben zugleich ("pa"), groß = betont, . = klingen lassen, x = Pause

Beispiel "Alles aus Liebe" (4/4, Achtel): Takt C wird zu "p i q i p i q i" o. ä.; dasselbe Muster ergibt beim Am oder F
automatisch die richtigen Töne, weil p und q aus dem jeweiligen Griff kommen.

## Option "Triolen auflösen"

Begleitspuren mit Triolen-Feeling bekommen gerade Achtel und Shuffle (Regel in "Notenwerte für Anfänger": Begleitung
ohne Triolen, keine Sechzehntel wenn möglich). Je Viertel mit drei Triolenachteln:

- 1. und 3. Triolenachtel werden zwei gerade Achtel (das sind die Stellen, die beim Shuffle klingen), das mittlere
  entfällt.
- Triolenviertel + Triolenachtel werden zwei Achtel.
- Shuffle (Triolen-Feeling Achtel) wird für den Song gesetzt, damit es wieder lang-kurz klingt.

Anders als "Triolen auflösen" in "Melodie ableiten": Dort darf keine Note wegfallen (jede trägt eine Silbe), deshalb
werden drei Triolenachtel dort zu Achtel + zwei Sechzehnteln. Für eine Begleitung zählt das Muster, nicht jede Note.

Erprobt von Hand an "Alles aus Liebe" (Picking-Spur nach "Metrum umschreiben" auf 4/4 mit Triolenachteln): Mit
Shuffle groovt es wie das Original.

## Leadsheet-Editor

Der Leadsheet-Editor kann aus der so entstandenen Spur wieder das häufigste Muster als Picking Pattern vorschlagen.
Spur und Pattern bleiben entkoppelt (siehe `patterns.js`: die Spur ist die genaue Ausführung, das Pattern die
verallgemeinerte Beschreibung für das Blatt).

## Offene Fragen

- **Fingerstyle abgrenzen:** Steckt eine Melodie in der Spur (höchste Töne folgen nicht den Akkordtönen), darf sie
  nicht vereinheitlicht werden. Erkennen oder dem Nutzer überlassen?
- **Mehrere Muster:** eines für den ganzen Song, je Abschnitt (wie "Rhythmen anhand der Abschnitte unterscheiden" in
  "Rhythmus ableiten") oder je Akkord?
- **Akkordwechsel mitten im Takt:** Muster ab der Wechselstelle mit dem neuen Griff fortsetzen.
- **Akkorde ohne Griff** oder mit Griffen, deren Bass nicht der Grundton ist (z. B. G/B).

## Vorhandene Bausteine

- `deriveBar(bar, 'picking')` in `public/js/lib/patterns.js`: Picking Pattern eines Takts (Finger aus der Saite).
  Liefert null bei Triolennoten, die müssen vorher aufgelöst werden.
- `fillBar()` in `patterns.js`: schreibt ein Pattern mit den Griffen der Akkorde in einen Takt.
- `chordTimeline()`, `gripFor()` in `patterns.js`: welcher Akkord wo klingt und sein Griff.
- `analyzeRhythm()` in `public/js/dialogs/rhythm.js`: Muster eines Songs sammeln und nach Häufigkeit ordnen
  (Vorlage für Schritt 1).
- `simplifyRhythm()` in `public/js/lib/notation.js`: Triolen auflösen für Melodien (Gegenbeispiel, siehe oben).
- Spuren-Dialog `public/js/dialogs/tracks.js`: Buttons "Rhythmus ableiten" und "Melodie ableiten" je Spur.
