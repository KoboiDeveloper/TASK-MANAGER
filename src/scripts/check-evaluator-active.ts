import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  try {
    const rows = await prisma.$queryRaw<
      Array<{ evaluatorNik: string; subjectNik: string; active: boolean | number }>
    >`
      SELECT
        LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik,
        LTRIM(RTRIM(subjectNik)) AS subjectNik,
        active
      FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      ORDER BY evaluatorNik, subjectNik
    `;
    console.log(JSON.stringify(rows, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
