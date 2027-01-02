// Frozen catalog/media output of ci4-fixtures.php's demo scenario, not production seed data.
const fs = require('node:fs/promises');
const path = require('node:path');
const { getPlatformProxy } = require('../../v4/node_modules/wrangler');
const catalog = require('./worker-demo/catalog.json');

async function localBindings(dataDir, fn) {
  const proxy = await getPlatformProxy({ configPath: path.resolve(__dirname, '../../v4/local.jsonc'),
    remoteBindings: false, persist: { path: path.join(dataDir, 'v4/v3') } });
  try {
    return await fn(proxy.env);
  } finally { await proxy.dispose(); }
}

exports.execute = (dataDir, statements) => localBindings(dataDir, ({ DB }) =>
  DB.batch(statements.map(sql => DB.prepare(sql))));

exports.seedDemo = (dataDir) => localBindings(dataDir, async ({ DB, BLOBS }) => {
    const statements = Object.entries(catalog).flatMap(([table, rows]) => rows.map(row => {
      const columns = Object.keys(row);
      return DB.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).bind(...Object.values(row));
    }));
    await DB.batch(statements);
    for (const dir of ['images', 'thumbs', 'originals', 'originals/map']) {
      const source = path.join(__dirname, 'worker-demo', dir);
      for (const file of await fs.readdir(source, { withFileTypes: true })) {
        if (file.isFile()) await BLOBS.put(`installations/default/${dir}/${file.name}`, await fs.readFile(path.join(source, file.name)));
      }
    }
});

exports.readMedia = (dataDir, keys) => localBindings(dataDir, async ({ BLOBS }) => {
  const result = [];
  for (const key of keys) {
    const object = await BLOBS.get('installations/default/' + key);
    if (!object) throw Error('Missing local media ' + key);
    result.push(Buffer.from(await object.arrayBuffer()));
  }
  return result;
});

exports.settings = (dataDir, values) => localBindings(dataDir, ({ DB }) =>
  DB.batch(Object.entries(values).map(([name,value]) =>
    DB.prepare('UPDATE settings SET value=? WHERE name=?').bind(JSON.stringify(value),name))));
