import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  try {
    await prisma.$executeRawUnsafe(`
      IF COL_LENGTH(N'dbo.DT_KPI_METHOD', N'scoreKind') IS NULL
      ALTER TABLE dbo.DT_KPI_METHOD ADD scoreKind VARCHAR(40) NOT NULL
        CONSTRAINT DF_DT_KPI_METHOD_scoreKind DEFAULT 'gte'
    `);
    await prisma.$executeRawUnsafe(`
      UPDATE dbo.DT_KPI_METHOD SET scoreKind = id
      WHERE id IN ('gte','lte','fixed-date','late-days','findings','zero','subordinate')
    `);
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; scoreKind: string }>>(
      'SELECT id, scoreKind FROM dbo.DT_KPI_METHOD ORDER BY sortOrder',
    );
    console.log(JSON.stringify(rows, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
