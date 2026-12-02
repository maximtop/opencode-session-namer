import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { loadState, updateState } from '../src/state';

const tmp = await fsp.mkdtemp(join(tmpdir(), 'session-namer-state-'));
process.env.SESSION_NAMER_STATE = join(tmp, 'state.json');

afterAll(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
});

it('keeps entries written by another instance', async () => {
    const first = await loadState();
    const second = await loadState();
    const now = Date.now();
    await updateState(first, (state) => ({
        processed: { ...state.processed, first: now },
        appliedTitles: {
            ...state.appliedTitles,
            first: '[project] First',
        },
    }));
    await updateState(second, (state) => ({
        processed: { ...state.processed, second: now + 1 },
        appliedTitles: {
            ...state.appliedTitles,
            second: '[project] Second',
        },
    }));
    const final = await loadState();
    expect(final.processed).toEqual({
        first: now, second: now + 1,
    });
    expect(final.appliedTitles).toEqual({
        first: '[project] First',
        second: '[project] Second',
    });
});

it('serializes overlapping updates in one process', async () => {
    const state = await loadState();
    const now = Date.now();
    await Promise.all([
        updateState(state, (current) => ({
            processed: { ...current.processed, third: now + 2 },
            appliedTitles: current.appliedTitles,
        })),
        updateState(state, (current) => ({
            processed: { ...current.processed, fourth: now + 3 },
            appliedTitles: current.appliedTitles,
        })),
    ]);
    const final = await loadState();
    expect(final.processed.third).toBe(now + 2);
    expect(final.processed.fourth).toBe(now + 3);
});

it('does not revive a deleted applied title', async () => {
    const state = await loadState();
    const now = Date.now();
    await updateState(state, (current) => ({
        processed: { ...current.processed, fifth: now + 4 },
        appliedTitles: {
            ...current.appliedTitles,
            fifth: '[project] Fifth',
        },
    }));
    await updateState(state, (current) => {
        const appliedTitles = { ...current.appliedTitles };
        delete appliedTitles.fifth;
        return { processed: current.processed, appliedTitles };
    });
    const final = await loadState();
    expect(final.processed.fifth).toBe(now + 4);
    expect(final.appliedTitles.fifth).toBeUndefined();
});
