import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const pageSize = 5;

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS classes (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS cars (
      id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id), name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tracks (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id),
      car_id INTEGER NOT NULL REFERENCES cars(id),
      track_id INTEGER NOT NULL REFERENCES tracks(id),
      time_ms INTEGER NOT NULL CHECK(time_ms BETWEEN 1 AND 86400000),
      replay BLOB NOT NULL,
      replay_ini BLOB,
      updated INTEGER NOT NULL,
      UNIQUE(user_id, car_id, track_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS runs_leaderboard ON runs(track_id, time_ms, id);
  `);
  const result = db.prepare(`
    SELECT r.id, r.time_ms, r.user_id, u.name AS player, t.name AS track, c.name AS car,
      g.name AS class, r.replay, r.replay_ini
    FROM runs r JOIN users u ON u.id=r.user_id JOIN tracks t ON t.id=r.track_id
    JOIN cars c ON c.id=r.car_id JOIN classes g ON g.id=c.class_id
    WHERE r.id=?
  `);
  const board = db.prepare(`
    SELECT r.id, r.time_ms, r.user_id, u.name AS player, t.name AS track, c.name AS car,
      g.name AS class
    FROM runs r JOIN users u ON u.id=r.user_id JOIN tracks t ON t.id=r.track_id
    JOIN cars c ON c.id=r.car_id JOIN classes g ON g.id=c.class_id
    WHERE r.track_id=? AND (?=0 OR c.class_id=?) AND (?=0 OR r.car_id=?)
    ORDER BY r.time_ms, r.updated, r.id LIMIT ? OFFSET ?
  `);
  const choices = {
    track: db.prepare('SELECT id, name FROM tracks ORDER BY name, id'),
    car: db.prepare(
      'SELECT id, name FROM cars WHERE (?=0 OR class_id=?) ORDER BY name, id'
    ),
    class: db.prepare(`SELECT id, name FROM classes
      WHERE EXISTS(SELECT 1 FROM cars WHERE cars.class_id=classes.id) ORDER BY name, id`),
  };
  const addDriver = db.prepare('INSERT INTO users(id,name) VALUES(?,?) ON CONFLICT(id) DO NOTHING');
  const updateDriver = db.prepare('UPDATE users SET name=? WHERE id=?');
  const saveRun = db.prepare(`
    INSERT INTO runs(user_id,car_id,track_id,time_ms,replay,replay_ini,updated)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(user_id,car_id,track_id) DO UPDATE SET
      time_ms=excluded.time_ms, replay=excluded.replay, replay_ini=excluded.replay_ini,
      updated=excluded.updated
    WHERE excluded.time_ms < runs.time_ms
    RETURNING id, time_ms
  `);
  return {
    close: () => db.close(),
    importCatalog({ tracks, cars, classes }) {
      const group = db.prepare(`
        INSERT INTO classes VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name
      `);
      const car = db.prepare(`
        INSERT INTO cars VALUES(?,?,?) ON CONFLICT(id)
        DO UPDATE SET class_id=excluded.class_id, name=excluded.name
      `);
      const track = db.prepare(`
        INSERT INTO tracks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name
      `);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of classes) group.run(item.id, item.name);
        for (const item of cars) car.run(item.id, item.class_id, item.name);
        for (const item of tracks) track.run(item.id, item.name);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    routeExists(car, track) {
      return Boolean(db.prepare(`SELECT 1 FROM cars, tracks
        WHERE cars.id=? AND tracks.id=?`).get(car, track));
    },
    best(user, car, track) {
      return db.prepare(`SELECT time_ms FROM runs WHERE user_id=? AND car_id=? AND track_id=?`)
        .get(user, car, track)?.time_ms;
    },
    save(user, name, car, track, time, replay, ini) {
      db.exec('BEGIN IMMEDIATE');
      try {
        addDriver.run(user, name);
        const saved = saveRun.get(user, car, track, time, replay, ini, Date.now());
        if (saved) updateDriver.run(name, user);
        db.exec('COMMIT');
        return saved;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    choices(kind, group) {
      return kind === 'car' ? choices.car.all(group, group) : choices[kind].all();
    },
    board(track, group, car, page) {
      return board.all(track, group, group, car, car, pageSize + 1, pageSize * page);
    },
    replay: (id) => result.get(id),
    delete(id) {
      return db.prepare('DELETE FROM runs WHERE id=?').run(id).changes;
    },
    countUser(user) {
      return db.prepare('SELECT count(*) AS n FROM runs WHERE user_id=?').get(user).n;
    },
    clearUser(user) {
      return db.prepare('DELETE FROM runs WHERE user_id=?').run(user).changes;
    },
  };
}

export function readRsfCatalog(rsfRoot) {
  const directory = rsfRoot
    ? join(rsfRoot, 'rsfdata', 'cache')
    : fileURLToPath(new URL('../catalog/', import.meta.url));
  const read = (name) => JSON.parse(readFileSync(join(directory, name), 'utf8'));
  const classes = read('cargroups.json').map(({ id, name }) => ({ id: Number(id), name }));
  const groupIds = new Set(classes.map(({ id }) => id));
  const cars = read('cars.json').map(({ id, base_group_id, name }) => ({
    id: Number(id), class_id: Number(base_group_id), name,
  })).filter((car) => car.id > 0 && groupIds.has(car.class_id));
  const tracks = read('stages_data.json').map(({ id, name }) => ({ id: Number(id), name }))
    .filter((track) => track.id > 0);
  if (!cars.length || !tracks.length) throw new Error('Каталог RSF пуст');
  return { classes, cars, tracks };
}
