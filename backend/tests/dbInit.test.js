const { test } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const { initDatabase } = require('../src/dbInit');

test('El inicio completa la tabla antigua de razas antes de cargar el catálogo', async (t) => {
  const breedColumns = [{ nombre: 'id_raza' }, { nombre: 'nombre_raza' }, { nombre: 'especie' }];
  let migrations = 0;
  let catalogLoads = 0;
  const conn = {
    async query(sql, params) {
      if (sql.includes('GET_LOCK(')) return [[{ locked: 1 }]];
      if (sql.includes('information_schema.COLUMNS')) {
        return [params[0] === 'razas' ? [...breedColumns] : []];
      }
      if (sql.startsWith('ALTER TABLE razas ADD COLUMN descripcion ')) {
        migrations += 1;
        breedColumns.push({ nombre: 'descripcion' });
      }
      if (sql.startsWith('INSERT INTO `razas`')) {
        assert.ok(breedColumns.some((column) => column.nombre === 'descripcion'));
        catalogLoads += 1;
      }
      return [[]];
    },
    release() {},
  };
  t.mock.method(db, 'checkConnection', async () => true);
  t.mock.method(db, 'promise', () => ({ getConnection: async () => conn }));

  assert.equal(await initDatabase(), true);
  assert.equal(await initDatabase(), true);
  assert.equal(migrations, 1);
  assert.equal(catalogLoads, 2);
});
