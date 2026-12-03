import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LogFn, State } from './types';

const STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// The lock section is a small file read and write. A stale lock is removed
// after this TTL, which is shorter than the wait so the stale path is
// reachable before a writer gives up.
const LOCK_TTL_MS = 2 * 1000;
const LOCK_WAIT_MS = 5 * 1000;
const LOCK_RETRY_MS = 10;

/**
 * The state file path, resolved at call time — the module must not capture
 * env at import (tests and other servers set SESSION_NAMER_STATE per run).
 * @returns state file path
 */
function stateFile(): string {
    return process.env.SESSION_NAMER_STATE
        ?? join(homedir(), '.config', 'opencode', 'session-namer.state.json');
}

/**
 * The lock path beside the state file.
 * @returns lock file path
 */
function lockFile(): string {
    return `${stateFile()}.lock`;
}

/**
 * Drops entries older than the TTL.
 * @param processed session id → processed timestamp map
 * @returns pruned copy
 */
function prune(processed: unknown): Record<string, number> {
    const map = (processed ?? {}) as Record<string, number>;
    const now = Date.now();
    const entries = Object.entries(map)
        .filter(([, ts]) => now - ts < STATE_TTL_MS);
    return Object.fromEntries(entries);
}

/**
 * Drops applied titles whose processed entry is gone (TTL-expired). The
 * correction window only matters for recently processed sessions; without
 * this, stale entries would leak across restarts and could re-clobber a
 * manual title weeks later.
 * @param appliedTitles session id → applied title map
 * @param processed pruned processed map to filter against
 * @returns applied titles that still have a live processed entry
 */
function pruneAppliedTitles(
    appliedTitles: unknown,
    processed: Record<string, number>,
): Record<string, string> {
    const map = (appliedTitles ?? {}) as Record<string, string>;
    return Object.fromEntries(
        Object.entries(map).filter(([id]) => processed[id] !== undefined),
    );
}

/**
 * Returns a copy with expired entries removed.
 * @param state state to prune
 * @returns pruned copy
 */
function prunedState(state: State): State {
    const processed = prune(state.processed);
    return {
        processed,
        appliedTitles: pruneAppliedTitles(state.appliedTitles, processed),
    };
}

/**
 * Monotonic counter for tmp names — concurrent writers must never share one
 * tmp path.
 */
let tmpSeq = 0;

/**
 * Reads and prunes the state file. A missing file is a normal first run
 * (silent). If the file is unreadable or corrupt, the function logs the
 * error and returns undefined so a later write does not replace unknown
 * history.
 * @param log optional leveled logger for load failures
 * @returns rename-once state, or undefined when the file cannot be read
 */
async function readState(log?: LogFn): Promise<State | undefined> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await fsp.readFile(stateFile(), 'utf8'));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            return { processed: {}, appliedTitles: {} };
        }
        log?.('warn', 'session-namer state unreadable', {
            error: String(e),
        });
        return undefined;
    }
    return prunedState({
        processed: (parsed as Record<string, unknown>)?.processed as
            Record<string, number>,
        appliedTitles: (parsed as Record<string, unknown>)?.appliedTitles as
            Record<string, string>,
    });
}

/**
 * Persists the state file atomically (tmp file + rename) so a crash cannot
 * leave a torn file. Old entries are pruned on every write so long-running
 * processes do not keep re-saving expired ids. Best effort: failures are
 * logged, never thrown.
 * @param state state to persist
 * @param log optional leveled logger for write failures
 * @returns the pruned state that was written, or undefined on failure
 */
async function writeState(
    state: State,
    log?: LogFn,
): Promise<State | undefined> {
    const next = prunedState(state);
    tmpSeq += 1;
    const tmp = `${stateFile()}.${process.pid}.${tmpSeq}.tmp`;
    // A crash between the tmp write and the rename leaves an orphaned tmp
    // file behind. Deliberately not swept: a sweep could delete another
    // live process's in-flight tmp, which is worse than a stale leftover.
    try {
        await fsp.writeFile(tmp, JSON.stringify(next));
        await fsp.rename(tmp, stateFile());
        return next;
    } catch (e) {
        log?.('warn', 'failed to persist session-namer state', {
            error: String(e),
        });
        await fsp.rm(tmp, { force: true }).catch(() => {});
        return undefined;
    }
}

/**
 * Tries to create the lock file with a unique token.
 * @returns the token, or undefined when another writer holds the lock
 */
async function tryLock(): Promise<string | undefined> {
    const token = `${process.pid}:${Date.now()}:${Math.random()}`;
    try {
        await fsp.writeFile(lockFile(), token, { flag: 'wx' });
        return token;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
            return undefined;
        }
        throw e;
    }
}

/**
 * Acquires the cross-process state lock. A stale lock (a crashed writer) is
 * removed after the TTL. A writer that waits past the timeout proceeds
 * unlocked so a stuck lock cannot stop naming; the warning records it.
 * @param log optional leveled logger for lock failures
 * @returns release callback, or undefined when the lock is unavailable
 */
async function acquireLock(
    log?: LogFn,
): Promise<(() => Promise<void>) | undefined> {
    const started = Date.now();
    try {
        await fsp.mkdir(dirname(stateFile()), { recursive: true });
    } catch (e) {
        log?.('warn', 'session-namer state lock unavailable', {
            error: String(e),
        });
        return undefined;
    }
    for (;;) {
        let token: string | undefined;
        try {
            token = await tryLock();
        } catch (e) {
            log?.('warn', 'session-namer state lock unavailable', {
                error: String(e),
            });
            return undefined;
        }
        if (token !== undefined) {
            return async () => {
                const current = await fsp.readFile(lockFile(), 'utf8')
                    .catch(() => '');
                if (current === token) {
                    await fsp.rm(lockFile(), { force: true }).catch(() => {});
                }
            };
        }
        const stale = await fsp.stat(lockFile())
            .then((info) => Date.now() - info.mtimeMs > LOCK_TTL_MS)
            .catch(() => false);
        if (stale) {
            const removed = await fsp.rm(lockFile(), { force: true })
                .then(() => true)
                .catch(() => false);
            if (removed) {
                continue;
            }
        }
        if (Date.now() - started >= LOCK_WAIT_MS) {
            log?.('warn', 'session-namer state lock timeout', {
                waitedMs: Date.now() - started,
            });
            return async () => undefined;
        }
        await sleep(LOCK_RETRY_MS);
    }
}

/**
 * Loads the processed-session ids, dropping entries older than the TTL.
 * @param log optional leveled logger for load failures
 * @returns rename-once state
 */
export async function loadState(log?: LogFn): Promise<State> {
    return (await readState(log)) ?? { processed: {}, appliedTitles: {} };
}

/**
 * Applies one change to the caller's copy immediately, then persists it
 * best effort. The immediate update keeps event handlers consistent while
 * the lock and the file write are pending. Persistence re-reads the file
 * under the lock so a stale in-memory copy cannot drop another instance's
 * processed entries; applied titles are not read back, because each caller
 * records only its own renames. This function never throws.
 * @param state caller's state, updated before persistence
 * @param mutate pure function returning the state to persist
 * @param log optional leveled logger for lock and write failures
 */
export async function updateState(
    state: State,
    mutate: (current: State) => State,
    log?: LogFn,
): Promise<void> {
    try {
        const next = mutate(state);
        const target = state;
        target.processed = next.processed;
        target.appliedTitles = next.appliedTitles;
    } catch (e) {
        log?.('warn', 'session-namer state update failed', {
            error: String(e),
        });
        return;
    }
    try {
        const release = await acquireLock(log);
        if (!release) {
            return;
        }
        try {
            const current = await readState(log);
            if (!current) {
                return;
            }
            const written = await writeState(mutate(current), log);
            if (!written) {
                return;
            }
            // Keep the caller's entries (including changes from a failed
            // write) and add the processed entries another instance
            // persisted. Applied titles belong to the caller's own sessions,
            // so taking the disk copy would put back one the caller removed
            // while this write was in flight.
            const merged = prunedState({
                processed: {
                    ...written.processed,
                    ...state.processed,
                },
                appliedTitles: state.appliedTitles,
            });
            const target = state;
            target.processed = merged.processed;
            target.appliedTitles = merged.appliedTitles;
        } finally {
            await release();
        }
    } catch (e) {
        log?.('warn', 'session-namer state persist failed', {
            error: String(e),
        });
    }
}
