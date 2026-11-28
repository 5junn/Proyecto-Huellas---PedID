const { test } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const { initDatabase } = require('../src/dbInit');

test('El inicio prepara el catálogo y el código de historia de esquemas anteriores', async (t) => {
  const breedColumns = [{ nombre: 'id_raza' }, { nombre: 'nombre_raza' }, { nombre: 'especie' }];
  const history = { nombre: 'codigo_historia', nullable: 'NO', valor_por_defecto: null };
  const columns = { razas: breedColumns, mascotas: [history] };
  let breedMigrations = 0;
  let historyMigrations = 0;
  let catalogLoads = 0;
  const conn = {
    async query(sql, params) {
      if (sql.includes('GET_LOCK(')) return [[{ locked: 1 }]];
      if (sql.includes('information_schema.COLUMNS')) {
        return [[...(columns[params[0]] || [])]];
      }
      if (sql.startsWith('ALTER TABLE razas ADD COLUMN descripcion ')) {
        breedMigrations += 1;
        breedColumns.push({ nombre: 'descripcion' });
      }
      if (sql.startsWith('ALTER TABLE mascotas ALTER COLUMN codigo_historia SET DEFAULT ')) {
        historyMigrations += 1;
        history.valor_por_defecto = 'expresión de MySQL';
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
  assert.equal(breedMigrations, 1);
  assert.equal(historyMigrations, 1);
  assert.equal(catalogLoads, 2);
});
