import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LogFn, State } from './types';

const STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 10 * 1000;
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
 * Monotonic counter for tmp names — concurrent writers must never share one
 * tmp path.
 */
let tmpSeq = 0;

/**
 * Reads and prunes the state file. A missing file is a normal first run
 * (silent); an unreadable or corrupt file is real data loss and is logged.
 * @param log optional leveled logger for load failures
 * @returns rename-once state
 */
async function readState(log?: LogFn): Promise<State> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await fsp.readFile(stateFile(), 'utf8'));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            log?.('warn', 'session-namer state unreadable, starting fresh', {
                error: String(e),
            });
        }
        return { processed: {}, appliedTitles: {} };
    }
    const processed = prune((parsed as Record<string, unknown>)?.processed);
    return {
        processed,
        appliedTitles: pruneAppliedTitles(
            (parsed as Record<string, unknown>)?.appliedTitles,
            processed,
        ),
    };
}

/**
 * Persists the state file atomically (tmp file + rename) so a crash cannot
 * leave a torn file. Old entries are pruned on every write so long-running
 * processes do not keep re-saving expired ids. Best effort: failures are
 * logged, never thrown.
 * @param state state to persist
 * @param log optional leveled logger for write failures
 * @returns the pruned state that was written
 */
async function writeState(state: State, log?: LogFn): Promise<State> {
    const processed = prune(state.processed);
    const next: State = {
        processed,
        appliedTitles: pruneAppliedTitles(state.appliedTitles, processed),
    };
    tmpSeq += 1;
    const tmp = `${stateFile()}.${process.pid}.${tmpSeq}.tmp`;
    // A crash between the tmp write and the rename leaves an orphaned tmp
    // file behind. Deliberately not swept: a sweep could delete another
    // live process's in-flight tmp, which is worse than a stale leftover.
    try {
        await fsp.writeFile(tmp, JSON.stringify(next));
        await fsp.rename(tmp, stateFile());
    } catch (e) {
        log?.('warn', 'failed to persist session-namer state', {
            error: String(e),
        });
        await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    return next;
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
 * @returns release callback
 */
async function acquireLock(log?: LogFn): Promise<() => Promise<void>> {
    const started = Date.now();
    await fsp.mkdir(dirname(stateFile()), { recursive: true });
    for (;;) {
        const token = await tryLock();
        if (token !== undefined) {
            return async () => {
                const current = await fsp.readFile(lockFile(), 'utf8')
                    .catch(() => '');
                if (current === token) {
                    await fsp.rm(lockFile(), { force: true });
                }
            };
        }
        const stale = await fsp.stat(lockFile())
            .then((info) => Date.now() - info.mtimeMs > LOCK_TTL_MS)
            .catch(() => false);
        if (stale) {
            await fsp.rm(lockFile(), { force: true }).catch(() => {});
            continue;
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
    return readState(log);
}

/**
 * Applies one change to the on-disk state under the shared lock, then
 * refreshes the caller's copy. Reading the file inside the lock keeps a
 * stale in-memory copy from dropping another instance's entries.
 * @param state caller's state, refreshed after the write
 * @param mutate returns the state to persist, built from the fresh read
 * @param log optional leveled logger for lock and write failures
 */
export async function updateState(
    state: State,
    mutate: (current: State) => State,
    log?: LogFn,
): Promise<void> {
    const release = await acquireLock(log);
    try {
        const current = await readState(log);
        const next = mutate(current);
        const written = await writeState(next, log);
        // Refresh the caller's copy while the lock is held, so overlapping
        // local writers cannot overwrite a newer copy after release.
        const target = state;
        target.processed = written.processed;
        target.appliedTitles = written.appliedTitles;
    } finally {
        await release();
    }
}
