// HAND-WRITTEN, not generated: this migration has no kernel original
// (scripts/codegen-migrations.mjs, "What is NOT generated").
//
// A named set of people is a `group` (kernel ADR 0463, byte5ai/idaria#2978).
// The kernel's own migration 0154_group_principals.sql renames these two
// things where the tables already exist. A database that gets the dev-platform
// tables AFTER that kernel migration ran (a first install on a kernel with
// plugin-api 2.x) still gets them from 0023 with the names before, so the
// plugin moves them itself. Same statements as the kernel's, same guards:
//
//   dev_job_gates.principal_kind   'role' -> 'group', CHECK ('user','group')
//   dev_repos.approver_role_key    -> approver_group_key
//
// Idempotent: the rename runs only while the old column exists and the new one
// does not; the value rewrite matches only the old value; the CHECK is dropped
// and added again. On a database the kernel already moved, nothing changes.
/** @param {{ query: (sql: string) => Promise<unknown> }} client */
export default async (client) => {
  await client.query(`
DO $$
BEGIN
  IF to_regclass('dev_job_gates') IS NOT NULL THEN
    ALTER TABLE dev_job_gates DROP CONSTRAINT IF EXISTS dev_job_gates_principal_kind_check;
    UPDATE dev_job_gates SET principal_kind = 'group' WHERE principal_kind = 'role';
    ALTER TABLE dev_job_gates ADD CONSTRAINT dev_job_gates_principal_kind_check
      CHECK (principal_kind IN ('user', 'group'));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('dev_repos')
              AND attname = 'approver_role_key' AND NOT attisdropped)
     AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('dev_repos')
              AND attname = 'approver_group_key' AND NOT attisdropped) THEN
    ALTER TABLE dev_repos RENAME COLUMN approver_role_key TO approver_group_key;
  END IF;
END
$$;
`);
};
