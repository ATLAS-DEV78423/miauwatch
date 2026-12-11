/** A UTC `YYYY-MM-DD HH:MM:SS[.SSS]` SQLite datetime, as raw queries return it, in epoch ms. */
export const sqliteTime = (at: string) => Date.parse(`${at.replace(' ', 'T')}Z`);
