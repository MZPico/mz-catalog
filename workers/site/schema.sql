-- Community numbers behind the catalog. Nothing in the clear: `voter` and `ip` are
-- salted hashes computed in the Worker — of the visitor's own random id and of
-- the address the request came from. Neither can be turned back into either.
CREATE TABLE IF NOT EXISTS plays (
  slug TEXT PRIMARY KEY,
  n    INTEGER NOT NULL DEFAULT 0
);

-- One play per title per network per day. Keyed on the address rather than on
-- the browser's id, which the client could simply make up again. Rows from
-- earlier days are deleted by the Worker's daily cron.
CREATE TABLE IF NOT EXISTS play_log (
  slug TEXT NOT NULL,
  ip   TEXT NOT NULL,
  day  TEXT NOT NULL,
  PRIMARY KEY (slug, ip, day)
);

CREATE TABLE IF NOT EXISTS votes (
  slug  TEXT    NOT NULL,
  voter TEXT    NOT NULL,
  ip    TEXT    NOT NULL DEFAULT '',
  value INTEGER NOT NULL CHECK (value BETWEEN 1 AND 5),
  ts    INTEGER NOT NULL,
  PRIMARY KEY (slug, voter)
);

CREATE INDEX IF NOT EXISTS votes_by_slug ON votes (slug);
-- Supports the per-network cap: a household can vote, a script cannot.
CREATE INDEX IF NOT EXISTS votes_by_ip ON votes (slug, ip);

-- Hourly write budget per network; past hours are deleted by the daily cron.
CREATE TABLE IF NOT EXISTS throttle (
  ip   TEXT    NOT NULL,
  hour INTEGER NOT NULL,
  n    INTEGER NOT NULL,
  PRIMARY KEY (ip, hour)
);

-- The monitor (metrics.js): per-day totals, nothing that identifies anyone.
-- metric/key pairs: page '/titles/flappy/', source 'search:google', country 'CZ',
-- visitors '', plays '', bot 'ai-train|GPTBot (OpenAI)', card 'download', …
CREATE TABLE IF NOT EXISTS metrics_daily (
  day    TEXT    NOT NULL,
  metric TEXT    NOT NULL,
  key    TEXT    NOT NULL DEFAULT '',
  value  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric, key)
);

-- Visitors per day: a salted hash of address + browser + day, only to count each
-- visitor once. Deleted by the daily cron the next day.
CREATE TABLE IF NOT EXISTS visit_log (
  day     TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (day, visitor)
);

-- The last days by the hour, for the dashboard's 24-hour view. Filled by the triggers
-- below from whatever counts into today's metrics_daily, the card Worker included; the
-- nightly copies write past days, so they stay out. Pruned by the daily cron.
CREATE TABLE IF NOT EXISTS metrics_hourly (
  hour   TEXT    NOT NULL,   -- 'YYYY-MM-DDTHH', UTC
  metric TEXT    NOT NULL,
  key    TEXT    NOT NULL DEFAULT '',
  value  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, metric, key)
);

CREATE TRIGGER IF NOT EXISTS metrics_hourly_insert AFTER INSERT ON metrics_daily
WHEN NEW.day = date('now')
BEGIN
  INSERT INTO metrics_hourly (hour, metric, key, value)
    VALUES (strftime('%Y-%m-%dT%H', 'now'), NEW.metric, NEW.key, NEW.value)
    ON CONFLICT (hour, metric, key) DO UPDATE SET value = value + excluded.value;
END;

CREATE TRIGGER IF NOT EXISTS metrics_hourly_update AFTER UPDATE ON metrics_daily
WHEN NEW.day = date('now') AND NEW.value > OLD.value
BEGIN
  INSERT INTO metrics_hourly (hour, metric, key, value)
    VALUES (strftime('%Y-%m-%dT%H', 'now'), NEW.metric, NEW.key, NEW.value - OLD.value)
    ON CONFLICT (hour, metric, key) DO UPDATE SET value = value + excluded.value;
END;

-- The relay's registry of lasting rooms (net-registry.js; BomberNet's
-- docs/rooms-design.md, "The registry"): what the list room and GET /net/rooms
-- show, and the host-chosen codes (aliases). No addresses; `names` holds the
-- names the players chose for themselves (unverified, filtered by the relay:
-- net-modules.js helloName), shown in the lists. A room upserts its row on events (at most a few a
-- minute) and deletes it when it closes; rows not updated for 11 minutes are
-- ignored, and the daily cron deletes them.
CREATE TABLE IF NOT EXISTS net_rooms (
  game     INTEGER NOT NULL,
  code     TEXT    NOT NULL,
  alias    TEXT,                -- the host-chosen code, or NULL
  build    INTEGER NOT NULL,
  state    TEXT    NOT NULL,    -- lobby | playing
  host     TEXT    NOT NULL,    -- the host's machine (platform id)
  machines TEXT    NOT NULL,    -- the platform ids, in join order, space-separated
  names    TEXT    NOT NULL DEFAULT '',   -- the players' names, in join order, comma-separated, '' for none
                                -- (added after staging had the table: ALTER TABLE net_rooms ADD COLUMN names TEXT NOT NULL DEFAULT '')
  players  INTEGER NOT NULL,
  listed   INTEGER NOT NULL,
  mode     INTEGER NOT NULL,    -- the game's mode (BomberNet: 0 co-op, 1 deathmatch)
  created  INTEGER NOT NULL,    -- ms: the list's order
  updated  INTEGER NOT NULL,    -- ms
  PRIMARY KEY (game, code)
);
CREATE UNIQUE INDEX IF NOT EXISTS net_rooms_alias ON net_rooms (game, alias);
CREATE INDEX IF NOT EXISTS net_rooms_list ON net_rooms (game, build, listed, updated);

-- A lasting room's desync (net-rooms.js desyncReport), one row each, the last 200 kept (the insert deletes
-- the older ones): which machine was the odd one out, at which frame. `slots` is the report as JSON: per
-- slot its platform, User-Agent family, paced / run-ahead / lockstep, its hash of the frame and of the
-- hashed frame before it. Written only on a desync. (Added after the release of 0.4.0-rc2: apply this
-- statement by itself to an existing database.)
CREATE TABLE IF NOT EXISTS net_desyncs (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,    -- ms
  game   INTEGER NOT NULL,
  code   TEXT    NOT NULL,
  match  INTEGER NOT NULL,    -- the room's match number
  frame  INTEGER NOT NULL,
  delay  INTEGER NOT NULL,    -- the host's input delay then
  odd    INTEGER,             -- the odd slot, NULL when none stands out
  slots  TEXT    NOT NULL     -- the report, JSON
);

-- A lasting room's member lost as a stall (net-rooms.js stallReport), one row each, the last 200 kept (the
-- insert deletes the older ones): which machine went quiet, when, at which frame. variant: 'stall' (the
-- plain rule: the others sent nothing for RELAY_GONE_S waiting for it), 'overflow' (a paced card's held
-- lines reached their limit), 'start' (its window stayed full before frame 0), 'no end' (no END by the
-- deadline). `slots` is the report as JSON: per slot its platform, User-Agent family, paced / run-ahead /
-- lockstep, its highest frame, the ms since its last message and since its last input, gone, ended, and for
-- a paced member its held lines. Written only on a stall. (Added after 0.4.0-rc5: apply this statement by
-- itself to an existing database.)
CREATE TABLE IF NOT EXISTS net_stalls (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,    -- ms
  game     INTEGER NOT NULL,
  code     TEXT    NOT NULL,
  match    INTEGER NOT NULL,    -- the room's match number
  frame    INTEGER NOT NULL,    -- the highest frame the others reached
  delay    INTEGER NOT NULL,    -- the host's input delay then
  variant  TEXT    NOT NULL,    -- stall, overflow, start, no end
  slot     INTEGER NOT NULL,    -- the slot lost
  platform TEXT    NOT NULL,    -- its platform
  slots    TEXT    NOT NULL     -- the report, JSON
);

-- A lasting room's match, one row at its end (net-rooms.js matchReport), the last 2000 kept (the insert deletes
-- the older ones): when, the room code, the match number, its start (ms) and length, the frames reached, the mode,
-- how it ended (`result`: finished, forfeit, lost, results differ, desync, nobody left, timed out, frame limit),
-- the input delay it started at and the one it ended at, the seats, the machines (platform ids) and the
-- players' names in seat order (the names they chose, shown in the room lists already; '' for none), the
-- winner as the relay knows it (deathmatch: the name or PLAYER n), and `detail`, the record as JSON: per member
-- its platform, User-Agent family, paced / run-ahead / lockstep, seats, highest frame, how it left (with its
-- socket's close code and reason), and what the END said (stage, per seat wins and score). No addresses.
-- Written once per match. (Added after 0.4.0-rc5: apply this statement by itself to an existing database.)
CREATE TABLE IF NOT EXISTS net_matches (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,    -- ms, the end
  game     INTEGER NOT NULL,
  code     TEXT    NOT NULL,
  match    INTEGER NOT NULL,    -- the room's match number
  started  INTEGER NOT NULL,    -- ms
  seconds  INTEGER NOT NULL,
  frames   INTEGER NOT NULL,    -- the highest frame any member reached + 1
  mode     INTEGER NOT NULL,    -- the game's mode (BomberNet: 0 co-op, 1 deathmatch)
  result   TEXT    NOT NULL,
  delay    INTEGER NOT NULL,    -- the input delay at the start (SETUP)
  settled  INTEGER NOT NULL,    -- the host's delay at the end
  players  INTEGER NOT NULL,    -- seats
  machines TEXT    NOT NULL,    -- platform ids in seat order, space-separated
  names    TEXT    NOT NULL,    -- the players' names in the same order, comma-separated
  winner   TEXT,                -- the winner as the relay knows it, NULL: none (co-op, no result)
  detail   TEXT    NOT NULL     -- the record, JSON
);
