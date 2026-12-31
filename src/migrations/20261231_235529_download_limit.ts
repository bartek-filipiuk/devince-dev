import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "download_grants" ALTER COLUMN "max_uses" SET DEFAULT 20;
  UPDATE "download_grants" SET "max_uses" = 20 WHERE "max_uses" = 5;`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "download_grants" ALTER COLUMN "max_uses" SET DEFAULT 5;`)
}
