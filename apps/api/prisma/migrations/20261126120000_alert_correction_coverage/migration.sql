-- Option 2 (design revision 6): coverage of alert rows by corrections and summaries.
--
-- A correction tells the user that an APPLY alert no longer holds. It covers every alert row
-- of the match that may have reached the user. This table records which alert rows each
-- message covers. Its primary key on "alertRowId" makes "every alert row is covered by at
-- most one live message" (C2) hold in the database itself.
--
-- Additive only: no existing table or row is changed. Generated with `prisma migrate diff`
-- from the schema change, so it matches the Prisma model exactly.
--
-- Rollback: prisma/rollback/20261126120000_alert_correction_coverage.down.sql, applied with
-- the services stopped.

-- CreateTable
CREATE TABLE "alert_correction_coverage" (
    "alertRowId" TEXT NOT NULL,
    "messageRowId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alert_correction_coverage_pkey" PRIMARY KEY ("alertRowId")
);

-- CreateIndex
CREATE INDEX "alert_correction_coverage_messageRowId_idx" ON "alert_correction_coverage"("messageRowId");

-- AddForeignKey
ALTER TABLE "alert_correction_coverage" ADD CONSTRAINT "alert_correction_coverage_alertRowId_fkey" FOREIGN KEY ("alertRowId") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_correction_coverage" ADD CONSTRAINT "alert_correction_coverage_messageRowId_fkey" FOREIGN KEY ("messageRowId") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
