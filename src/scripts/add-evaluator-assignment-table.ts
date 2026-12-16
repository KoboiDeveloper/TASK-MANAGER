import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

/** Pak Ferry — seed inactive until SUPER activates. */
const EVALUATOR_NIK = '00000711';
const CREATED_BY = '00003287';
const SUBJECT_NIKS = [
  '00000117',
  '00000063',
  '00000012',
  '00002886',
  '00002751',
  '00003170',
  '00000574',
];

async function main() {
  const prisma = new PrismaClient();
  try {
    await prisma.$executeRawUnsafe(`
      IF OBJECT_ID(N'dbo.DT_KPI_EVALUATOR_ASSIGNMENT', N'U') IS NULL
      CREATE TABLE dbo.DT_KPI_EVALUATOR_ASSIGNMENT (
        id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY,
        evaluatorNik CHAR(8) NOT NULL,
        subjectNik CHAR(8) NOT NULL,
        active BIT NOT NULL CONSTRAINT DF_DT_KPI_EVALUATOR_ASSIGNMENT_active DEFAULT 0,
        createdBy CHAR(8) NOT NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_DT_KPI_EVALUATOR_ASSIGNMENT_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_DT_KPI_EVALUATOR_ASSIGNMENT_updated DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UQ_DT_KPI_EVALUATOR_ASSIGNMENT UNIQUE (evaluatorNik, subjectNik)
      )`);
    await prisma.$executeRawUnsafe(`
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'DT_KPI_EVALUATOR_ASSIGNMENT_subject_active_idx' AND object_id = OBJECT_ID(N'dbo.DT_KPI_EVALUATOR_ASSIGNMENT'))
      CREATE INDEX DT_KPI_EVALUATOR_ASSIGNMENT_subject_active_idx ON dbo.DT_KPI_EVALUATOR_ASSIGNMENT (subjectNik, active)`);
    await prisma.$executeRawUnsafe(`
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'DT_KPI_EVALUATOR_ASSIGNMENT_evaluator_active_idx' AND object_id = OBJECT_ID(N'dbo.DT_KPI_EVALUATOR_ASSIGNMENT'))
      CREATE INDEX DT_KPI_EVALUATOR_ASSIGNMENT_evaluator_active_idx ON dbo.DT_KPI_EVALUATOR_ASSIGNMENT (evaluatorNik, active)`);

    let inserted = 0;
    for (const subjectNik of SUBJECT_NIKS) {
      const existing = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT TOP 1 CONVERT(varchar(36), id) AS id
        FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
        WHERE evaluatorNik = ${EVALUATOR_NIK} AND subjectNik = ${subjectNik}
      `;
      if (existing[0]?.id) continue;
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO dbo.DT_KPI_EVALUATOR_ASSIGNMENT
          (id, evaluatorNik, subjectNik, active, createdBy, createdAt, updatedAt)
        VALUES
          (${id}, ${EVALUATOR_NIK}, ${subjectNik}, 0, ${CREATED_BY}, SYSUTCDATETIME(), SYSUTCDATETIME())
      `;
      inserted += 1;
    }

    const rows = await prisma.$queryRaw<
      Array<{ evaluatorNik: string; subjectNik: string; active: boolean | number }>
    >`
      SELECT evaluatorNik, subjectNik, active
      FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      WHERE evaluatorNik = ${EVALUATOR_NIK}
      ORDER BY subjectNik
    `;
    console.log(JSON.stringify({ table: 'DT_KPI_EVALUATOR_ASSIGNMENT', inserted, rows }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
