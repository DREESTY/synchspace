/**
 * Transaction origin of state read back from the database into an open document by the fan-out
 * (Phase 5 M4): already stored, so Persistence never appends it again, and every instance reads
 * it back itself, so the fan-out never republishes it.
 */
export const STORED_ORIGIN = Object.freeze({ syncspaceStored: true });
