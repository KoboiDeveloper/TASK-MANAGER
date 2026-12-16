/** Kode ringkas di tiket AMS → kode DT_BANK (`DK.ID_BANK`) yang diterima SP koreksi. */
const COMPACT_TO_POS: Record<string, string> = {
  CASH: 'CASH',
  VOUCHER: 'VOUCHER',
  DBCA: 'D.BCA',
  DBNI: 'D.BNI',
  DBRI: 'D.BRI',
  DMDR: 'D.MANDIRI',
  CBCA: 'K.BCA',
  CBNI: 'K.BNI',
  CBRI: 'K.BRI',
  CMDR: 'K.MANDIRI',
  KQRIS: 'K.QRIS',
  QRISBCA: 'D.QRIS BCA',
  QRISBNI: 'D.QRIS BNI',
  QRISBRI: 'D.QRIS BRI',
  QRISMDR: 'D.QRIS MDR',
  KINDODANA: 'K.INDODANA',
  KATOME: 'K.ATOME',
};

export function toPosPaymentCode(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return COMPACT_TO_POS[compact] ?? raw;
}
