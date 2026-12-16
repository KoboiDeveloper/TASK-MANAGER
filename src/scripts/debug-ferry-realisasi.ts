import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  const ferry = '00000711';
  const subject = '00003170';
  const dept = '2';
  try {
    const assign = await prisma.$queryRaw<
      Array<{ evaluatorNik: string; subjectNik: string; active: boolean | number }>
    >`
      SELECT
        LTRIM(RTRIM(evaluatorNik)) AS evaluatorNik,
        LTRIM(RTRIM(subjectNik)) AS subjectNik,
        active
      FROM dbo.DT_KPI_EVALUATOR_ASSIGNMENT
      WHERE subjectNik = ${subject} AND active = 1
    `;

    const ferryDept = await prisma.$queryRaw<{ id: string | null }[]>`
      SELECT TOP 1 LTRIM(RTRIM(CONVERT(varchar(30), l.DepartemenIDLng))) AS id
      FROM hris.dbo.tblpegawai t1
      INNER JOIN (
        SELECT tj.PegawaiIDLng, tj.DepartemenIDLng,
          ROW_NUMBER() OVER (PARTITION BY tj.PegawaiIDLng ORDER BY tj.PegawaiJabatanIDLng DESC) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      ) l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      WHERE LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT = ${ferry}
    `;

    const ferryUser = await prisma.dT_USER.findUnique({
      where: { nik: ferry },
      select: { nik: true, roleId: true, kpiAdmin: true },
    });

    const wouldPass =
      assign[0] &&
      String(assign[0].evaluatorNik).trim() === ferry &&
      Boolean(assign[0].active);

    console.log(
      JSON.stringify(
        {
          assign,
          ferryUser,
          ferryDept: ferryDept[0]?.id ?? null,
          sheetDept: dept,
          ferryIsEvalForSubject: wouldPass,
          note:
            'Ferry can fill realisasi only when logged in as 00000711. HEAD ACCOUNTING is blocked while assignment active.',
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
