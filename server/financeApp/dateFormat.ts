/** Display dates as dd-mm-yyyy. ISO yyyy-mm-dd values keep their calendar day. */
export function formatDdMmYyyy(value: string | Date | null | undefined): string {
  if (!value) return '';
  if (typeof value === 'string') {
    const iso = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`;
  }
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${day}-${month}-${date.getFullYear()}`;
}
