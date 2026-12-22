-- Laufende RB50-Fahrten mit komplettem Laufweg (Rohdaten, werden nach 3 Tagen gelöscht)
CREATE TABLE IF NOT EXISTS trips (
  key TEXT PRIMARY KEY,           -- Zugnummer@Datum
  dir TEXT NOT NULL,              -- 'ms' Richtung Münster | 'do' Richtung Dortmund
  train TEXT,
  line_id TEXT,
  first_dep TEXT,                 -- geplante Abfahrt am Startbahnhof 'YYYY-MM-DD HH:MM' (Berlin)
  last_arr TEXT,                  -- geplante Ankunft am Ziel
  stops TEXT NOT NULL,            -- JSON: [{id,n,a,d,ae,de,c,cAt,pl}]
  cancelled INTEGER DEFAULT 0,
  c_at TEXT,                      -- seit wann die ganze Fahrt als Ausfall bekannt ist
  infos TEXT,                     -- JSON: Störungsmeldungen
  seen_at TEXT,                   -- zuletzt in den Live-Daten gesehen
  final INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_trips_dir ON trips(dir, first_dep);
CREATE INDEX IF NOT EXISTS idx_trips_arr ON trips(last_arr);
CREATE INDEX IF NOT EXISTS idx_trips_final ON trips(final, last_arr);

-- Ergebnis je Fahrt und Station (Grundlage der Statistik, bleibt dauerhaft)
CREATE TABLE IF NOT EXISTS outcomes (
  trip TEXT NOT NULL,
  station TEXT NOT NULL,
  dir TEXT NOT NULL,
  dep TEXT NOT NULL,              -- geplante Abfahrt an dieser Station
  outcome TEXT NOT NULL,          -- ran | partial | cancelled
  cancel_known_at TEXT,
  delay INTEGER,
  sig_upstream INTEGER,           -- war vorher weiter vorn ein Ausfall gemeldet?
  sig_inbound INTEGER,            -- war vorher der Gegenzug ausgefallen?
  conflict_delay INTEGER,         -- Verspätung des störenden Zuges auf derselben Strecke (0 = keiner)
  weather TEXT,                   -- Wetter zur Abfahrt: ok | storm | snow | frost | heat | rain
  partial_known_at TEXT,          -- seit wann bekannt ist, dass die Fahrt vorzeitig endet
  arr_delay INTEGER,              -- Verspätung bei Ankunft am Ziel (nur wenn bis zum Ziel gefahren)
  PRIMARY KEY (trip, station)
);
CREATE INDEX IF NOT EXISTS idx_outcomes ON outcomes(station, dir, dep);

-- Fernzüge ohne Halt zwischen Dortmund und Münster (fahren über Lünen/Werne)
CREATE TABLE IF NOT EXISTS longdist (
  key TEXT PRIMARY KEY,
  dir TEXT NOT NULL,              -- 'ms' nach Münster | 'do' nach Dortmund
  train TEXT,
  d0 TEXT, a1 TEXT,               -- geplante Abfahrt Start / Ankunft Ziel
  d0e TEXT, a1e TEXT,             -- Prognosen
  cancelled INTEGER DEFAULT 0,
  seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_longdist ON longdist(d0);

-- Protokoll der eigenen Prognosen (60/30/10 min vor Abfahrt) zum Abgleich mit der Realität
CREATE TABLE IF NOT EXISTS predictions (
  trip TEXT NOT NULL,
  station TEXT NOT NULL,
  lead INTEGER NOT NULL,          -- Minuten vor geplanter Abfahrt
  p_raw REAL NOT NULL,            -- Modell vor Kalibrierung
  p_shown REAL NOT NULL,          -- angezeigte Wahrscheinlichkeit
  p_ontime REAL,                  -- Wahrscheinlichkeit, mit höchstens 30 min Verspätung am Ziel zu sein
  at TEXT NOT NULL,
  PRIMARY KEY (trip, station, lead)
);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

-- Glocken: Geräte mit Push-Anmeldung und die Bahnen, über die sie informiert werden wollen
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,      -- geheime Push-Adresse des Geräts
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0 -- so oft in Folge hat der Push-Dienst abgelehnt
);
CREATE TABLE IF NOT EXISTS watches (
  endpoint TEXT NOT NULL,
  station TEXT NOT NULL,
  dest TEXT NOT NULL,
  time TEXT NOT NULL,             -- planmäßige Abfahrt 'HH:MM'
  date TEXT NOT NULL DEFAULT '',  -- 'YYYY-MM-DD' = nur diese Bahn, '' = jede Bahn um diese Zeit
  days TEXT NOT NULL DEFAULT '0123456', -- Wochentage für „jede Bahn“, 0 = Sonntag (wie strftime('%w'))
  told TEXT,                      -- JSON: zuletzt gemeldeter Stand
  PRIMARY KEY (endpoint, station, dest, time, date)
);
