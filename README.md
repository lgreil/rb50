# RB50 – fährt sie?

Handy-App (PWA) für iPhone und Android. Sie zeigt für die nächsten RB50 ab deiner Station (Standard: **Werne a. d. Lippe**), wie wahrscheinlich die Bahn **kommt und bis zum Ziel durchfährt** (Münster bzw. Dortmund).

**Datenquelle:** die öffentliche Fahrplanauskunft EFA (efa.vrr.de). Sie enthält die deutschlandweiten DELFI-Daten mit Echtzeit, auch für die eurobahn. Du brauchst **keinen API-Key**.
Diese Schnittstelle ist nicht offiziell dokumentiert und kann sich ändern. Die App fragt sie sparsam ab: alle 5 Minuten (Werne + Fernzüge in Münster), und wenn die App offen ist, höchstens alle 1,5 Minuten.

## Was die App am Gleis prüft

Jede Abfrage liefert pro Fahrt den kompletten Laufweg von Dortmund bis Münster mit Echtzeit an jedem Halt. Daraus erkennt die App:

| Signal | Anzeige |
|---|---|
| Ausfall an deiner Station gemeldet | „Fällt aus“ (3 %) |
| Ein Halt hinter dir fällt aus | „Fährt nur bis Lünen – nicht bis Münster“ |
| Weiter vorn fällt die Fahrt aus, bei dir noch nicht | Risiko steigt. Wie stark, lernt die App aus der Historie |
| Der Gegenzug (meist dasselbe Fahrzeug) fällt aus | Risiko steigt, ebenfalls gelernt |
| Der Gegenzug ist verspätet | „hier ca. +X min“, auch wenn die DB es noch nicht anzeigt |
| **Streckenlage:** Ein anderer Zug auf demselben, teils eingleisigen Gleis (RB50 der Gegenrichtung, ICE/IC ohne Halt zwischen Dortmund und Münster) kommt verspätet um deine Abfahrt herum vorbei | Hinweis mit Zug und Verspätung. Die App lernt, wie viel davon bei deiner Bahn ankommt und ob sie dann öfter vorzeitig endet |
| Der Zug ist überfällig und es gibt keine neue Prognose | Warnhinweis |
| Störungsmeldungen | werden als Text angezeigt |

Dazu kommt die Statistik: die Ausfallquote je Abfahrtszeit und Tagestyp, die Lage heute, und wie früh Ausfälle normalerweise gemeldet werden.
Tippe in der Liste auf eine Bahn, um Gründe und Zuglauf zu sehen.

## Einrichtung (ca. 10 Minuten, kostenlos)

1. Kostenloses Cloudflare-Konto anlegen: https://dash.cloudflare.com/sign-up
2. In PowerShell im Ordner `rb50-app`:

```powershell
npx wrangler login
```
```powershell
npx wrangler d1 create rb50
```
Die ausgegebene `database_id` in `wrangler.toml` eintragen, dann:
```powershell
npx wrangler d1 execute rb50 --remote --file schema.sql
```
```powershell
npx wrangler deploy
```

Bereits eingerichtet: https://rb50.ailabortae.workers.dev (Datenbank `rb50`). Für Updates reicht `npx wrangler deploy`.
3. Die angezeigte Adresse (`https://rb50.<name>.workers.dev`) auf dem Handy öffnen:
   - **iPhone:** in Safari → Teilen → „Zum Home-Bildschirm“
   - **Android:** in Chrome → ⋮ → „App installieren“

Ab dem Deployment sammelt der Worker alle 5 Minuten Daten. Nach 2–3 Wochen sind die Prozentzahlen je Abfahrtszeit aussagekräftig.
Die Live-Signale (Ausfall, Teilausfall, Gegenzug) wirken sofort.

## Lokal testen

- `node test/live-check.mjs`: fragt die echten Daten für Werne ab und zeigt die Auswertung.
- `node test/sim.mjs`: simuliert 4 Wochen mit Ausfällen und Teilausfällen.
- `node test/dev-server.mjs --live`: startet die App mit echten Daten auf http://localhost:8787. Ohne `--live` läuft sie mit simulierten Daten.

## Grenzen

- Die Station wird über die Abfahrtstafel in Werne beobachtet, dort halten alle RB50. Fahrten in Richtung Münster werden deshalb nur bis Werne verfolgt. Öffnest du die App für eine andere Station, wird auch diese abgefragt.
- Wie zuverlässig die EFA Teilausfälle meldet, hängt davon ab, was eurobahn bzw. DB einspeisen. Das zeigt sich erst bei echten Ausfällen.
- Die Fernzüge (z. B. ICE 612, 611) kommen aus der Abfahrts- und Ankunftstafel in Münster. Als Streckenzüge gelten alle, die ohne Zwischenhalt zwischen Dortmund Hbf und Münster fahren. Wann sie an Werne vorbeifahren, schätzt die App aus der Fahrzeit.
- Zum Fahrplanwechsel (Mitte Dezember) ändern sich die internen Linien-IDs. Die App erkennt das und ermittelt sie automatisch neu.
