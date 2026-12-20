/** A speed in bytes per second, in the units people read speeds in. */
export function speedText(bytesPerSecond: number, locale: string): string {
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  if (bytesPerSecond >= 1024 ** 2) return `${format.format(bytesPerSecond / 1024 ** 2)} MB/s`;
  return `${format.format(Math.round(bytesPerSecond / 1024))} KB/s`;
}

/** A speed on a chart's axis, in the unit of the axis' top, so every tick reads in one unit. */
export function speedAxisText(bytesPerSecond: number, top: number, locale: string): string {
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  if (top >= 1024 ** 2) return `${format.format(bytesPerSecond / 1024 ** 2)} MB/s`;
  return `${format.format(Math.round(bytesPerSecond / 1024))} KB/s`;
}
