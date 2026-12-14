import { PrismaClient } from '@prisma/client';

const NIK = (process.argv[2] || '00003346').trim().padStart(8, '0');

async function main() {
  const prisma = new PrismaClient();
  try {
    const before = await prisma.dT_USER.findUnique({
      where: { nik: NIK },
      select: {
        nik: true,
        nama: true,
        email: true,
        pendingEmail: true,
        mustChangePassword: true,
        roleId: true,
        kpiAdmin: true,
      },
    });
    if (!before) {
      throw new Error(`User ${NIK} tidak ditemukan di DT_USER`);
    }

    const [after, otp] = await prisma.$transaction([
      prisma.dT_USER.update({
        where: { nik: NIK },
        data: {
          email: null,
          pendingEmail: null,
          mustChangePassword: true,
        },
        select: {
          nik: true,
          nama: true,
          email: true,
          pendingEmail: true,
          mustChangePassword: true,
          roleId: true,
          kpiAdmin: true,
        },
      }),
      prisma.lOG_FORGOT_PASSWORD.updateMany({
        where: { nik: NIK, purpose: 'setup', used: false },
        data: { used: true },
      }),
    ]);

    console.log(
      JSON.stringify(
        {
          before,
          after,
          setupOtpsInvalidated: otp.count,
          note: 'Login ulang → setupStep email',
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
