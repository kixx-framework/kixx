import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import {
    computeCommittedState,
    computeFailedState,
    computeRunPreparation,
} from '../../../../../../plugins/doc-store/lib/migrations/lib/migration-state.js';


const NOW = '2026-12-17T10:00:00.000Z';
const LATER = '2026-12-17T10:05:00.000Z';

function state(overrides) {
    return Object.assign({
        status: 'running',
        cursor: 'page-1',
        stats: { scanned: 10 },
        batchCount: 1,
        startedBy: 'actor-1',
        startedAt: NOW,
        lastBatchAt: NOW,
        completedAt: null,
        error: null,
    }, overrides);
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('migration-state', ({ describe }) => {
    describe('computeRunPreparation()', ({ it }) => {
        it('creates a fresh running seed when there is no ledger', () => {
            const result = computeRunPreparation({ existing: null, force: false, adminId: 'actor-1', now: NOW });

            assertEqual('create', result.action);
            assertEqual(JSON.stringify(state({ cursor: null, stats: {}, batchCount: 0, lastBatchAt: null })), JSON.stringify(result.seed));
        });

        it('resumes a running migration from its cursor', () => {
            const result = computeRunPreparation({ existing: state(), force: false, adminId: 'actor-2', now: LATER });
            assertEqual('resume', result.action);
            assertEqual('page-1', result.startCursor);
        });

        it('rejects an applied migration unless forced', () => {
            const applied = state({ status: 'applied', cursor: null, completedAt: NOW });

            assertEqual('reject-applied', computeRunPreparation({ existing: applied, force: false, adminId: 'a', now: LATER }).action);

            const reset = computeRunPreparation({ existing: applied, force: true, adminId: 'actor-2', now: LATER });
            assertEqual('reset', reset.action);
            assertEqual('actor-2', reset.seed.startedBy);
            assertEqual(0, reset.seed.batchCount);
        });

        it('resumes a failed migration from its cursor, or resets it when forced', () => {
            const failed = state({ status: 'failed', completedAt: NOW, error: 'boom' });

            const resumed = computeRunPreparation({ existing: failed, force: false, adminId: 'a', now: LATER });
            assertEqual('resume-failed', resumed.action);
            assertEqual('page-1', resumed.startCursor);
            assertEqual('running', resumed.state.status);
            assertEqual(null, resumed.state.error);
            assertEqual(null, resumed.state.completedAt);

            assertEqual('reset', computeRunPreparation({ existing: failed, force: true, adminId: 'a', now: LATER }).action);
        });

        it('refuses invalid input', () => {
            for (const args of [
                { existing: null, force: 'no', adminId: 'a', now: NOW },
                { existing: null, force: false, adminId: '', now: NOW },
                { existing: state({ status: 'weird' }), force: false, adminId: 'a', now: NOW },
                { existing: state({ batchCount: -1 }), force: false, adminId: 'a', now: NOW },
            ]) {
                assertEqual('AssertionError', catchError(() => computeRunPreparation(args))?.name);
            }
        });
    });

    describe('computeCommittedState()', ({ it }) => {
        it('advances a running migration', () => {
            const result = computeCommittedState({
                base: state(),
                batchResult: { done: false, cursor: 'page-2', stats: {} },
                accumulatedStats: { scanned: 20 },
                now: LATER,
            });

            assertEqual('running', result.status);
            assertEqual('page-2', result.cursor);
            assertEqual(2, result.batchCount);
            assertEqual(20, result.stats.scanned);
            assertEqual(LATER, result.lastBatchAt);
            assertEqual(null, result.completedAt);
        });

        it('applies a finished migration', () => {
            const result = computeCommittedState({
                base: state(),
                batchResult: { done: true, cursor: null, stats: {} },
                accumulatedStats: { scanned: 20 },
                now: LATER,
            });

            assertEqual('applied', result.status);
            assertEqual(null, result.cursor);
            assertEqual(LATER, result.completedAt);
        });
    });

    describe('computeFailedState()', ({ it }) => {
        it('marks the migration failed with its message, keeping the cursor', () => {
            const result = computeFailedState({ base: state(), errorMessage: 'boom', now: LATER });

            assertEqual('failed', result.status);
            assertEqual('boom', result.error);
            assertEqual('page-1', result.cursor);
            assertEqual(LATER, result.completedAt);
            assertEqual('AssertionError', catchError(() => computeFailedState({ base: state(), errorMessage: '', now: LATER }))?.name);
        });
    });
});
