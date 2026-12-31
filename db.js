// Camada de banco: Postgres em produção (DATABASE_URL), SQLite embutido para testes locais.
// SQL escrito com $1, $2... e tipos simples (TEXT/INTEGER/REAL) para funcionar nos dois.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS reservas (
    id TEXT PRIMARY KEY,
    tipo TEXT NOT NULL,            -- quadra | evento | bloqueio
    data TEXT NOT NULL,            -- YYYY-MM-DD
    inicio TEXT,                   -- HH:MM
    fim TEXT,                      -- HH:MM
    quadras INTEGER DEFAULT 0,
    espaco TEXT,                   -- arena | quiosque (eventos)
    resp TEXT,
    telefone TEXT,
    email TEXT,
    valor REAL DEFAULT 0,          -- valor total da reserva
    valor_pix REAL DEFAULT 0,      -- valor cobrado no PIX (sinal ou total)
    status TEXT NOT NULL,          -- pendente | confirmada | cancelada | expirada | conflito
    origem TEXT DEFAULT 'site',    -- site | admin
    mp_payment_id TEXT,
    pix_copia TEXT,
    pix_qr TEXT,
    expira_em TEXT,
    pago_em TEXT,
    checado_em TEXT,
    obs TEXT,
    criado TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS reservas_data ON reservas (data)`,
  `CREATE TABLE IF NOT EXISTS usuarios (
    id TEXT PRIMARY KEY,
    login TEXT UNIQUE NOT NULL,
    nome TEXT,
    hash TEXT NOT NULL,
    criado TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS config (
    chave TEXT PRIMARY KEY,
    valor TEXT NOT NULL
  )`,
];

// Copia os dados do banco Postgres antigo (MIGRAR_DE) para o arquivo no disco, uma vez só: tabela por tabela, apenas se a nova estiver vazia.
async function migrar(db, url, Pool) {
  const ssl = /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false };
  const velho = new Pool({ connectionString: url, ssl });
  try {
    for (const t of ['reservas', 'usuarios', 'config']) {
      const n = await db.get(`SELECT COUNT(*) AS n FROM ${t}`);
      if (Number(n.n) > 0) { console.log(`[migrar] ${t}: já tem dados, não copiei`); continue; }
      const rows = (await velho.query(`SELECT * FROM ${t}`)).rows;
      for (const r of rows) {
        const cols = Object.keys(r);
        await db.run(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) ON CONFLICT DO NOTHING`, cols.map((c) => r[c]));
      }
      console.log(`[migrar] ${t}: ${rows.length} copiados`);
    }
  } catch (e) {
    console.error('[migrar] falhou, nada foi apagado do banco antigo:', e.message);
    throw e;
  } finally { await velho.end(); }
}

async function open() {
  // SQLITE_FILE (disco do Render) tem prioridade sobre o Postgres
  if (process.env.DATABASE_URL && !process.env.SQLITE_FILE) {
    const { Pool } = require('pg');
    const ssl = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false };
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    const db = {
      kind: 'pg',
      async all(sql, params = []) { return (await pool.query(sql, params)).rows; },
      async get(sql, params = []) { return (await pool.query(sql, params)).rows[0]; },
      async run(sql, params = []) { const r = await pool.query(sql, params); return { changes: r.rowCount }; },
    };
    for (const s of SCHEMA) await db.run(s);
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS quadras_num TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS grupo TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS esporte TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS segundo_de TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS numero INTEGER');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS por TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS historico TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS cobranca TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS partes TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS disp TEXT');
    await db.run('ALTER TABLE reservas ADD COLUMN IF NOT EXISTS manut TEXT');
    await db.run('ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS falhas INTEGER DEFAULT 0');
    await db.run('ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS bloqueado_ate TEXT');
    await db.run('ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS sessao TEXT');
    await db.run('ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS aparelhos TEXT');
    return db;
  }
  const { DatabaseSync } = require('node:sqlite');
  const file = process.env.SQLITE_FILE || ':memory:';
  const s = new DatabaseSync(file);
  const conv = (sql) => sql.replace(/\$\d+/g, '?');
  const db = {
    kind: 'sqlite',
    async all(sql, params = []) { return s.prepare(conv(sql)).all(...params); },
    async get(sql, params = []) { return s.prepare(conv(sql)).get(...params); },
    async run(sql, params = []) { const r = s.prepare(conv(sql)).run(...params); return { changes: r.changes }; },
  };
  for (const q of SCHEMA) s.exec(q);
  try { s.exec('ALTER TABLE reservas ADD COLUMN quadras_num TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN grupo TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN esporte TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN segundo_de TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN numero INTEGER'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN por TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN historico TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN cobranca TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN partes TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN disp TEXT'); } catch {}
  try { s.exec('ALTER TABLE reservas ADD COLUMN manut TEXT'); } catch {}
  try { s.exec('ALTER TABLE usuarios ADD COLUMN falhas INTEGER DEFAULT 0'); } catch {}
  try { s.exec('ALTER TABLE usuarios ADD COLUMN bloqueado_ate TEXT'); } catch {}
  try { s.exec('ALTER TABLE usuarios ADD COLUMN sessao TEXT'); } catch {}
  try { s.exec('ALTER TABLE usuarios ADD COLUMN aparelhos TEXT'); } catch {}
  // mudança do Postgres para o disco: copia os dados do banco antigo uma vez só
  if ((process.env.MIGRAR_DE || '').trim()) await migrar(db, process.env.MIGRAR_DE.trim(), require('pg').Pool);
  return db;
}

module.exports = { open };
