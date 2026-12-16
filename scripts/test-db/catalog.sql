-- Schema inventory of a running database, one object per line: kind, name, definition.
-- Two databases with the same schema print the same lines in the same order, whatever their rows
-- (scripts/check-upgrade.sh compares an upgraded install with a fresh one).
--
-- Functions: identity, result, definer, volatility, settings, owner, ACL, body md5, kind.
-- Columns carry type, NOT NULL, default, ACL; colorder the attribute order of each table.
\pset format unaligned
\pset tuples_only on
\pset fieldsep '\t'
WITH ns AS (SELECT oid, nspname FROM pg_namespace
             WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
               AND nspname NOT LIKE 'pg_temp%' AND nspname NOT LIKE 'pg_toast_temp%'),
ext AS (SELECT objid FROM pg_depend WHERE deptype = 'e')
SELECT * FROM (
SELECT 'func', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
       concat_ws('|', pg_get_function_result(p.oid), p.prosecdef, p.provolatile::text, p.proconfig::text,
                 pg_get_userbyid(p.proowner), p.proacl::text, md5(p.prosrc), p.prokind::text)
  FROM pg_proc p JOIN ns n ON n.oid = p.pronamespace WHERE p.oid NOT IN (SELECT objid FROM ext)
UNION ALL
SELECT 'trigger', c.oid::regclass || '.' || t.tgname, pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN ns n ON n.oid = c.relnamespace
 WHERE NOT t.tgisinternal
UNION ALL
SELECT 'policy', schemaname || '.' || tablename || '.' || policyname,
       concat_ws('|', permissive, roles::text, cmd, qual, with_check)
  FROM pg_policies
UNION ALL
SELECT 'rel', c.oid::regclass::text,
       concat_ws('|', c.relkind::text, pg_get_userbyid(c.relowner), c.relacl::text, c.relrowsecurity,
                 c.relforcerowsecurity, c.reloptions::text)
  FROM pg_class c JOIN ns n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND c.oid NOT IN (SELECT objid FROM ext)
UNION ALL
SELECT 'column', c.oid::regclass || '.' || a.attname,
       concat_ws('|', format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
                 a.attacl::text, a.attgenerated::text, a.attidentity::text)
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN ns n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
UNION ALL
SELECT 'colorder', c.oid::regclass::text, string_agg(a.attname, ',' ORDER BY a.attnum)
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN ns n ON n.oid = c.relnamespace
 WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p')
 GROUP BY c.oid
UNION ALL
SELECT 'constraint', c.conrelid::regclass || '.' || c.conname,
       pg_get_constraintdef(c.oid) || ' valid=' || c.convalidated
  FROM pg_constraint c JOIN ns n ON n.oid = c.connamespace WHERE c.conrelid <> 0
UNION ALL
SELECT 'index', i.schemaname || '.' || i.indexname, i.indexdef
  FROM pg_indexes i WHERE i.schemaname <> 'pg_catalog'
UNION ALL
SELECT 'pub', p.pubname || '.' || pt.schemaname || '.' || pt.tablename, ''
  FROM pg_publication p JOIN pg_publication_tables pt ON pt.pubname = p.pubname
UNION ALL
SELECT 'cron', j.jobname, concat_ws('|', j.schedule, j.command, j.username, j.active, j.nodename, j.nodeport, j.database)
  FROM cron.job j
UNION ALL
SELECT 'evttrg', e.evtname, concat_ws('|', e.evtevent, e.evtfoid::regproc::text, e.evtenabled::text, e.evttags::text)
  FROM pg_event_trigger e
UNION ALL
SELECT 'nsacl', n.nspname, concat_ws('|', pg_get_userbyid(nn.nspowner), nn.nspacl::text)
  FROM ns n JOIN pg_namespace nn ON nn.oid = n.oid
UNION ALL
SELECT 'defacl', pg_get_userbyid(d.defaclrole) || '.' || COALESCE(d.defaclnamespace::regnamespace::text, '') || '.'
       || d.defaclobjtype::text, d.defaclacl::text
  FROM pg_default_acl d
UNION ALL
SELECT 'ext', e.extname, e.extversion || '|' || e.extnamespace::regnamespace::text FROM pg_extension e
UNION ALL
SELECT 'comment', c.oid::regclass::text, md5(d.description)
  FROM pg_description d
  JOIN pg_class c ON c.oid = d.objoid AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0
  JOIN ns n ON n.oid = c.relnamespace
) x ORDER BY 1, 2;
