import { readFileSync } from 'node:fs';
import { freshPostgres } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

const migration = '20261216020000_assistant_read_records.sql';
let db: ReturnType<typeof freshPostgres>;

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const vec = (...head: number[]) =>
  `(ARRAY[${head.join(',')}]::real[] || array_fill(0::real, ARRAY[${1536 - head.length}]))::extensions.vector`;
const axis = vec(1);
const literalCategory = 'Sa%_les';
const filter = { team: { region: 'north' } };
const storedData = { team: { region: 'north', owner: 'test' }, tags: ['priority'] };

function installVectorAndRecords() {
  db.query(`CREATE SCHEMA extensions; GRANT USAGE ON SCHEMA extensions TO PUBLIC;`);
  const native = db.query(`SELECT EXISTS (SELECT FROM pg_available_extensions WHERE name = 'vector')`) === 't';
  if (native) {
    db.query('CREATE EXTENSION vector WITH SCHEMA extensions');
  } else {
    // No download or shared installation. Substitute only storage and cosine math;
    // this fallback does not exercise native pgvector input, HNSW, or performance.
    console.info('Local pgvector unavailable: using real[] cosine distance (including zero-vector NaN).');
    db.query(`CREATE DOMAIN extensions.vector AS real[];
      CREATE FUNCTION extensions.vector_dims(extensions.vector) RETURNS int
        LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT cardinality($1) $$;
      CREATE FUNCTION extensions.cosine_distance(extensions.vector, extensions.vector) RETURNS float8
        LANGUAGE sql IMMUTABLE STRICT AS $$
          SELECT coalesce(1 - sum(x*y) / nullif(sqrt(sum(x*x)*sum(y*y)), 0), 'NaN'::float8)
          FROM unnest($1::float8[], $2::float8[]) AS pairs(x,y)
        $$;
      CREATE OPERATOR extensions.<=> (LEFTARG=extensions.vector, RIGHTARG=extensions.vector,
        FUNCTION=extensions.cosine_distance);`);
  }

  db.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE unrelated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
    CREATE TABLE public.record_categories(id uuid PRIMARY KEY, site_id uuid, name text, parent_category_id uuid, icon text);
    CREATE TYPE public.record_status AS ENUM ('active', 'draft');
    CREATE TABLE public.records(
      id uuid PRIMARY KEY, site_id uuid DEFAULT '${id(1)}', category_id uuid DEFAULT '${id(3)}',
      title text DEFAULT 'Weekly Q%_ report', status public.record_status DEFAULT 'active', data jsonb DEFAULT '${JSON.stringify(storedData)}',
      description text DEFAULT 'Body', summary text, relations jsonb DEFAULT '{}',
      created_at timestamptz DEFAULT '2026-01-01Z', deleted_at timestamptz,
      embedding extensions.vector${native ? '(1536)' : ''}
    );
    GRANT SELECT ON public.records, public.record_categories TO service_role;`);
  let sql = readFileSync(`supabase/migrations/${migration}`, 'utf8');
  if (!native) {
    // PostgreSQL domains cannot accept a typmod. Keep the actual function body,
    // operator resolution, validation and privileges intact in the substitute run.
    expect(sql).toContain('p_query_embedding vector(1536)');
    sql = sql.replace('p_query_embedding vector(1536)', 'p_query_embedding vector');
  }
  expect(db.query(`LISTEN pgrst;\n${sql}`)).toContain('Asynchronous notification "pgrst" with payload "reload schema"');
  if (native) db.query('CREATE INDEX ON public.records USING hnsw (embedding extensions.vector_cosine_ops)');
}

beforeAll(() => {
  db = freshPostgres(); // New private Unix socket; no TCP listener or connection environment.
  installVectorAndRecords();
  db.query(`INSERT INTO public.record_categories VALUES
      ('${id(3)}','${id(1)}','${literalCategory}',NULL,'folder'),
      ('${id(4)}','${id(1)}','SaXales',NULL,NULL),
      ('${id(5)}','${id(1)}','Repeat',NULL,NULL),
      ('${id(6)}','${id(1)}','REPEAT','${id(3)}',NULL),
      ('${id(7)}','${id(2)}','${literalCategory}',NULL,NULL),
      ('${id(8)}','${id(2)}','Foreign only',NULL,NULL);
    INSERT INTO public.records (id, embedding, created_at) VALUES
      ('${id(12)}',${vec(4, 3)},'2026-01-03Z'), ('${id(13)}',${vec(3, 4)},'2026-01-04Z'),
      ('${id(11)}',${vec(4, 3)},'2026-01-03Z'), ('${id(14)}',NULL,'2026-01-02Z');
    INSERT INTO public.records (id, embedding) VALUES
      ('${id(15)}',${vec(1, 1, 1, 1)}), -- exactly 0.5, not a hit
      ('${id(16)}',${vec(0, 1)}), ('${id(17)}',${vec(0)});
    -- Each ineligible row would outrank every eligible result in a global top-K.
    INSERT INTO public.records (id, site_id, category_id, embedding) VALUES ('${id(21)}','${id(2)}','${id(7)}',${axis});
    INSERT INTO public.records (id, deleted_at, embedding) VALUES ('${id(22)}',now(),${axis});
    INSERT INTO public.records (id, category_id, embedding) VALUES ('${id(23)}','${id(4)}',${axis});
    INSERT INTO public.records (id, status, embedding) VALUES ('${id(24)}','draft',${axis});
    INSERT INTO public.records (id, title, embedding) VALUES ('${id(25)}','Weekly Qa report',${axis});
    INSERT INTO public.records (id, data, embedding) VALUES ('${id(26)}','{"team":{"region":"south"}}',${axis});
    -- A dangling/cross-site category reference must never disclose that category.
    INSERT INTO public.records (id, category_id) VALUES ('${id(27)}','${id(8)}');`);
}, 30000);
afterAll(() => db?.stop());

// Static SQL expressions local to this fixture. Use the public named-argument
// contract, all ten keys even for list, from a caller with no vector search_path.
const defaults = {
  site_id: `'${id(1)}'`, category_id: 'NULL', category_name: 'NULL', record_id: 'NULL', status: 'NULL',
  title: 'NULL', data_filter: 'NULL', query_embedding: 'NULL', limit: '100', offset: '0',
};
type Args = Partial<typeof defaults>;
const filters: Args = {
  category_name: `E' \\t${literalCategory.toUpperCase()}\\n '`, status: "'active'", title: "'q%_'",
  data_filter: `'${JSON.stringify(filter)}'`,
};
function read(args: Args = {}, role = 'service_role') {
  const named = Object.entries({ ...defaults, ...args }).map(([key, value]) => `p_${key} => ${value}`);
  const output = db.query(`SET ROLE ${role}; SET search_path = pg_catalog;
    SELECT public.assistant_read_records(${named.join(',')});`);
  return JSON.parse(output.split('\n').pop()!);
}

function expectPage(args: Args, recordIds: number[], total: number) {
  const result = read(args);
  expect(result).toEqual({ success: true, data: {
    records: recordIds.map(n => expect.objectContaining({ id: id(n) })), total,
    limit: Number(args.limit ?? defaults.limit), offset: Number(args.offset ?? defaults.offset),
  } });
  for (const row of result.data.records) expect(row).not.toHaveProperty('embedding');
  return result.data.records;
}

it('lists live records (including unindexed) with literal filters, joined fields and an exact paginated total', () => {
  const rows = expectPage({ ...filters, limit: '4' }, [13, 11, 12, 14], 7);
  expect(rows[0]).toMatchObject({ site_id: id(1), title: 'Weekly Q%_ report', description: 'Body', summary: null,
    data: storedData, relations: {}, status: 'active', category_id: id(3), deleted_at: null,
    category: { id: id(3), site_id: id(1), name: literalCategory, parent_category_id: null, icon: 'folder' } });
  expect(rows[0]).not.toHaveProperty('similarity');
  expectPage({ ...filters, offset: '4' }, [15, 16, 17], 7);
  expectPage({ ...filters, offset: '20' }, [], 7);
  expectPage({ category_id: `'${id(4)}'` }, [23], 1);
  const [unjoined] = expectPage({ record_id: `'${id(27)}'` }, [27], 1);
  expect(unjoined.category).toBeNull();
});

it('scores only filtered indexed rows, enforcing strict cosine threshold, stable ties and exact totals', () => {
  const search = { ...filters, query_embedding: axis };
  const rows = expectPage(search, [11, 12, 13], 3);
  for (const [index, score] of [0.8, 0.8, 0.6].entries()) expect(rows[index].similarity).toBeCloseTo(score);
  expect(rows[0].category.name).toBe(literalCategory);
  expectPage({ ...search, limit: '1' }, [11], 3);
  expectPage({ ...search, offset: '1', limit: '1' }, [12], 3);
  expectPage({ ...search, offset: '3' }, [], 3);
  expectPage({ ...search, record_id: `'${id(13)}'` }, [13], 1);
  expectPage({ query_embedding: vec(0) }, [], 0);
});

it('cannot retrieve trashed or foreign records by ID in either mode', () => {
  for (const query_embedding of ['NULL', axis]) {
    for (const n of [21, 22]) expectPage({ record_id: `'${id(n)}'`, query_embedding }, [], 0);
  }
});

it('resolves only exact site-local names; reports absence or actionable ambiguity without leaking other fields', () => {
  for (const category_name of ["'Foreign only'", "'%'", "'Sa%'"]) {
    expect(read({ category_name })).toEqual({ success: false, code: 'RECORD_CATEGORY_NOT_FOUND', error: expect.any(String) });
  }
  expect(read({ category_name: "' repeat '", query_embedding: axis })).toEqual({
    success: false, code: 'RECORD_CATEGORY_AMBIGUOUS', error: expect.any(String), candidates: [
      { id: id(5), name: 'Repeat', parent_category_id: null },
      { id: id(6), name: 'REPEAT', parent_category_id: id(3) },
    ],
  });
});

it('distinguishes an empty local category from a missing or foreign category ID in either mode', () => {
  for (const query_embedding of ['NULL', axis]) {
    expectPage({ category_id: `'${id(5)}'`, query_embedding }, [], 0);
    const missing = read({ category_id: `'${id(99)}'`, query_embedding });
    expect(missing).toEqual({ success: false, code: 'RECORD_CATEGORY_NOT_FOUND', error: expect.any(String) });
    // Even a local record referencing a foreign category must not confirm its existence.
    expect(read({ category_id: `'${id(8)}'`, query_embedding })).toEqual(missing);
  }
});

it('returns at most the first 25 candidates by ID and signals only actual overflow', () => {
  const candidates = Array.from({ length: 25 }, (_, i) => ({ id: id(100 + i), name: 'Common', parent_category_id: null }));
  const insert = (ids: string[]) => db.query(`INSERT INTO public.record_categories(id, site_id, name) VALUES
    ${ids.map(uuid => `('${uuid}', '${id(1)}', 'Common')`).join(',')}`);
  insert(candidates.map(c => c.id).reverse());
  const args = { category_name: "'common'" };
  const expected = { success: false, code: 'RECORD_CATEGORY_AMBIGUOUS', error: expect.any(String), candidates };
  expect(read(args)).toEqual(expected);
  insert([id(125)]);
  expect(read(args)).toEqual({ ...expected, candidates_truncated: true });
});

it('accepts object containment filters but rejects JSON null, arrays and scalars', () => {
  expectPage({ record_id: `'${id(11)}'`, data_filter: "'{}'" }, [11], 1);
  for (const data_filter of ["'null'", "'[]'", "'42'", "'true'", `'"text"'`]) {
    expect(() => read({ data_filter })).toThrow(/22023:\s+data_filter must be a JSON object/);
  }
});

it('rejects missing scope, conflicting category selectors, invalid dimensions and invalid pagination in SQL', () => {
  const invalid: Args[] = [{ site_id: 'NULL' }, { category_id: `'${id(3)}'`, category_name: "'unused'" },
    { query_embedding: 'ARRAY[1]::real[]::extensions.vector' }, { limit: '0' }, { limit: '101' }, { limit: 'NULL' },
    { offset: '-1' }, { offset: 'NULL' }];
  for (const args of invalid) expect(() => read(args)).toThrow(/22023/);
});

it('exposes one invoker-only ten-argument RPC, with service_role execute but no public/client execute', () => {
  expect(db.query(`SELECT pronargs, pronargdefaults, prosecdef, array_to_string(proconfig, ';') FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname = 'assistant_read_records'`))
    .toBe('10|0|f|search_path=public, extensions, pg_temp');
  for (const role of ['anon', 'authenticated', 'unrelated']) {
    expect(() => read({}, role)).toThrow(/permission denied for function assistant_read_records/);
  }
});
