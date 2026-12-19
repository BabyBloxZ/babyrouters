#!/bin/bash
# Clears the stored bcrypt password hash in SQLite.
# After this, login falls back to INITIAL_PASSWORD (or 123456 if it is unset).

/usr/local/bin/node -e "
const { DatabaseSync } = require('node:sqlite');
const path = (process.env.DATA_DIR || '/home/container/.9router') + '/db/data.sqlite';
const db = new DatabaseSync(path);
const row = db.prepare('SELECT id,data FROM settings').get();
const data = row ? JSON.parse(row.data || '{}') : {};
const had = !!data.password;
delete data.password;
if (row) db.prepare('UPDATE settings SET data=? WHERE id=?').run(JSON.stringify(data), row.id);
else db.prepare('INSERT INTO settings (data) VALUES (?)').run(JSON.stringify(data));
console.log('[pw] had_hash=' + had + ' cleared=' + !data.password);
"
