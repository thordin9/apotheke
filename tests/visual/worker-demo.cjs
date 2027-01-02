// Frozen catalog/media output of ci4-fixtures.php's demo scenario, not production seed data.
const fs = require('node:fs/promises');
const path = require('node:path');
const { getPlatformProxy } = require('../../v4/node_modules/wrangler');
const catalog = require('./worker-demo/catalog.json');

exports.seedDemo = async (dataDir) => {
  const proxy = await getPlatformProxy({ configPath: path.resolve(__dirname, '../../v4/local.jsonc'),
    remoteBindings: false, persist: { path: path.join(dataDir, 'v4/v3') } });
  try {
    const { DB, BLOBS } = proxy.env;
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
  } finally { await proxy.dispose(); }
};
