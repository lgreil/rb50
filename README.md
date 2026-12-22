# RB50 · Fährt sie?

Progressive Web App, die für die Regionalbahn **RB50 Dortmund – Lünen – Münster** schätzt, ob die nächste Bahn kommt und bis zum Ziel durchfährt. Gebaut für den Moment am Bahnsteig.

<p align="center">
  <img src="docs/dashboard.png" alt="Dashboard mit nächster Bahn, Lage-Kacheln und Abfahrten" width="280">
  &nbsp;
  <img src="docs/details.png" alt="Detailansicht mit Sicherheit, Gründen und Zuglauf" width="280">
  <br><sub>Dashboard und Detailansicht (simulierte Daten)</sub>
</p>

## Funktionen

- **Fahrwahrscheinlichkeit** je Abfahrt für eine frei wählbare Strecke: Start und Ziel sind beliebige Halte (Standard: Werne a. d. Lippe → Münster), ein Knopf tauscht sie für den Rückweg. Mit Spanne und Einstufung der Sicherheit
- **Pünktlich am Ziel**: zweite Prognose, ob die Bahn mit höchstens +30 min ankommt (Grenze einstellbar, z. B. für den Vorlesungsbeginn), aus Live-Verspätung und dem gelernten Verspätungszuwachs bis zum Ziel
- **Teilausfälle**: „Fährt nur bis Lünen – nicht bis Münster“
- **Begleitung bis zum Ziel**: Die abgefahrene Bahn bleibt sichtbar und wird bis zur Ankunft weiter beobachtet, damit auch erst unterwegs gemeldete Teilausfälle („endet in Davensberg“) sofort erscheinen
- **Frühwarnungen**, bevor die Station selbst etwas meldet: Ausfall weiter vorn, ausgefallener oder verspäteter Gegenzug (Fahrzeugumlauf), verspätete Züge auf demselben Gleis (RB50 der Gegenrichtung, ICE/IC ohne Halt)
- **Wetter**: Sturm, Schnee/Glätte, Frost, Hitze und Starkregen als Risikofaktor
- **Selbstkontrolle**: Jede Prognose wird mit dem tatsächlichen Ergebnis abgeglichen; systematische Abweichungen korrigiert die App selbst
- **Live-Karte** der Strecke in echter Geografie: alle RB50 und Fernzüge mit aktueller Position, farbig nach Verspätung
- **Glocken**: einzelne Bahnen oder „jede Bahn um 09:55“ (auf Wunsch nur an bestimmten Wochentagen) markieren und per Push erfahren, wie es steht: Prognose 30 min vorher, dazu jeder Ausfall, Teilausfall und jede geänderte Verspätung (ab 2 h vorher bis zur Ankunft)
- **Historie „Heute bisher“**: jede Fahrt des Tages mit Ergebnis und der vorherigen Prognose (✓/✗)
- **Dashboard**: das Wichtige auf einen Blick, Details (Zuglauf, Streckenlage, Wetter, Statistik, Treffsicherheit) per Antippen

## Funktionsweise

| | |
|---|---|
| **Daten** | Echtzeit-Abfahrten mit komplettem Laufweg aus der öffentlichen EFA-Auskunft (VRR/DELFI), Wetter von Open-Meteo. Kein API-Key nötig. |
| **Backend** | Cloudflare Worker + D1. Ein Cron-Job sammelt alle 5 Minuten (Werne, Fernzüge in Münster und für fahrende Bahnen jeweils der nächste Halt bis zum Ziel), beim Öffnen der App wird nachgeladen. |
| **Modell** | Ausfallquote je Station, Abfahrtszeit und Tagestyp (Feiertage wie Sonntag) mit zeitlich gewichteter Historie, der heutigen Lage und den Live-Signalen. Wie stark Signale und Wetter wirken, wird aus der eigenen Historie gelernt; bis genug Daten da sind, gelten konservative Annahmen. Pünktlichkeit am Ziel = fährt durch × Ankunftsverspätung unter der Grenze; weit vor Abfahrt aus der Statistik, kurz davor aus der Live-Verspätung plus typischem Zuwachs. Prognosen 60/30/10 min vor Abfahrt werden protokolliert und zur Kalibrierung genutzt. |

## API und MCP

Alle Fahrplan- und Prognosedaten der App sind öffentlich und nur lesend abrufbar, ohne Schlüssel.

**MCP** (Streamable HTTP, z. B. für Claude): `https://rb50.ailabortae.workers.dev/mcp`

| Werkzeug | Liefert |
|---|---|
| `list_stations` | Halte der RB50 mit ID und Koordinaten |
| `get_departures` | nächste Abfahrten mit `p_runs`, `p_on_time`, Sicherheit und Gründen; Bahnen unterwegs; Wetter |
| `get_line_status` | alle Züge auf der Strecke (RB50 + ICE/IC), Ausfälle heute und in 14 Tagen |
| `get_history` | heutige Fahrten mit Ergebnis und Prognose, Treffsicherheit |

Haltestellen gehen als Name (`"Werne"`, `"Lünen"`) oder ID. Das Ziel (`destination`) ist ein beliebiger Halt und legt die Richtung fest; ohne Ziel gilt `direction` (`ms` nach Münster, `do` nach Dortmund) bis zum Endhalt.

```bash
claude mcp add --transport http rb50 https://rb50.ailabortae.workers.dev/mcp   # Claude Code
```

In claude.ai oder der Desktop-App: *Einstellungen → Konnektoren → Eigenen Konnektor hinzufügen* mit derselben URL.

**REST**: `GET /api` beschreibt die Endpunkte, `GET /api/status?station=…&to=…&late=30` (ohne `to`: `dir=ms|do` bis zum Endhalt) liefert alles, was die App anzeigt (CORS offen).

## Deployment

Voraussetzung: kostenloses Cloudflare-Konto.

```bash
npm install
npx wrangler login
npx wrangler d1 create rb50          # database_id in wrangler.toml eintragen
npx wrangler d1 execute rb50 --remote --file schema.sql
npx wrangler deploy
```

Beim Update einer bestehenden Installation `schema.sql` ebenfalls erneut ausführen: Fehlende Tabellen (z. B. für die Glocken) werden ergänzt, vorhandene Daten bleiben. Die Schlüssel für Web Push erzeugt der Worker beim ersten Gebrauch selbst.

Danach die Worker-URL auf dem Handy öffnen und zum Home-Bildschirm hinzufügen.

## Entwicklung

Abhängigkeiten (nur `wrangler`) hält Dependabot aktuell; jeder Push und Pull Request wird per GitHub Actions geprüft.

```bash
node test/dev-server.mjs --live   # App lokal mit echten Daten auf :8787
node test/dev-server.mjs          # mit simulierten Daten (4 Wochen Historie)
node test/sim.mjs                 # Simulation inkl. Ausfälle, Teilausfälle, Wetter
node test/live-check.mjs          # aktuelle Auswertung für Werne im Terminal
node test/onboard-check.mjs       # Weiterverfolgung einer Fahrt, die erst unterwegs vorzeitig endet
node test/mcp-check.mjs           # MCP-Endpunkt und API prüfen (läuft auch in GitHub Actions)
node test/push-check.mjs          # Glocken: Verschlüsselung, API und Meldungen (läuft auch in GitHub Actions)
```

Modellparameter stehen oben in [`src/core.js`](src/core.js).

## Grenzen

- Die EFA-Schnittstelle ist öffentlich, aber nicht offiziell dokumentiert.
- Die Schätzung wird mit der Historie genauer: aussagekräftig nach etwa 2–3 Wochen Laufzeit.
- Glocken brauchen auf dem iPhone die zum Home-Bildschirm hinzugefügte App (ab iOS 16.4). Geprüft wird alle 5 Minuten. Verschiebt ein Fahrplanwechsel die Abfahrtszeit, muss die Glocke neu gesetzt werden.
- Die Durchfahrtszeit der Fernzüge an der Station wird aus der Fahrzeit Dortmund–Münster interpoliert.
