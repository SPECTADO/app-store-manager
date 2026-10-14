/** Shared by the server and the client components of /admin/backup (no Node imports here). */

/** C2 token typed to confirm a restore (file or S3). */
export const RESTORE_TOKEN = 'RESTORE';

/** Upload limit of the restore route; backups are buffered in memory (ADR-0022). */
export const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
