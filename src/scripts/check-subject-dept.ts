import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  const nik = '00003170';
  try {
    const rows = await prisma.$queryRaw<{ id: string | null; name: string | null }[]>`
      SELECT TOP 1
        LTRIM(RTRIM(CONVERT(varchar(30), l.DepartemenIDLng))) AS id,
        LTRIM(RTRIM(CONVERT(nvarchar(200), d.DepartemenStr))) AS name
      FROM hris.dbo.tblpegawai t1
      INNER JOIN (
        SELECT
          tj.PegawaiIDLng,
          tj.DepartemenIDLng,
          ROW_NUMBER() OVER (PARTITION BY tj.PegawaiIDLng ORDER BY tj.PegawaiJabatanIDLng DESC) AS rn
        FROM hris.dbo.tblpegawaijabatan tj
      ) l ON l.PegawaiIDLng = t1.PegawaiIDLng AND l.rn = 1
      LEFT JOIN hris.dbo.tbldepartemen d ON d.DepartemenIDLng = l.DepartemenIDLng
      WHERE LTRIM(RTRIM(t1.NomorIndukStr)) COLLATE DATABASE_DEFAULT = ${nik}
    `;
    console.log(JSON.stringify({ nik, rows }, null, 2));

    const ferry = await prisma.$queryRaw<{ roleId: string | null }[]>`
      SELECT roleId FROM dbo.DT_USER WHERE nik = '00000711'
    `;
    console.log(JSON.stringify({ ferryUser: ferry }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
