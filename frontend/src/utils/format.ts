/**
 * Formats integer minor currency units (e.g. cents/paise) into a localized currency string.
 */
export function formatCurrency(minor: number | string | undefined | null, currency = 'USD'): string {
  if (minor === undefined || minor === null) return formatCurrency(0, currency);
  const numeric = Number(minor);
  if (!Number.isFinite(numeric)) return formatCurrency(0, currency);

  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency || 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numeric / 100);
}

/**
 * Formats an ISO timestamp string for historical billing tables (date + time).
 */
export function formatDateTime(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
