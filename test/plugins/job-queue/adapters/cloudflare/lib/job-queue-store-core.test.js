import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import JobQueueStoreCore from '../../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-store-core.js';
import { JobQueueHost } from '../../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-host.js';
import { validateJobRegistry } from '../../../../../../plugins/job-queue/lib/job-registry.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import { OperationalError } from '../../../../../../kixx/errors/mod.js';
import { createFakeDurableObjectState, fireFakeAlarm } from '../../../../../fakes/durable-object.js';
import { createManualTimers } from '../../../helpers/manual-timers.js';
import {
    heartbeatRuns,
    createRecurringTestRegistry,
} from '../../../helpers/example-noop-heartbeat.js';


const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);
const RETENTION = { completedMaxAgeDays: 7, failedMaxAgeDays: 30 };

function makeHost({ entries = [], enabled = true, concurrency = 2, softDeadlineSeconds = 20 } = {}) {
    const host = new JobQueueHost();

    host.logger = new Logger({ name: 'Test', level: 'NONE' });
    host.config = { enabled, concurrency, softDeadlineSeconds, retention: RETENTION };
    host.registry = validateJobRegistry(new Map(entries));
    host.createContext = (env, job) => ({ env, job });

    return host;
}

function entry(name, handler, extra = {}) {
    return [ name, { name, description: `Test job ${ name }.`, handler, ...extra } ];
}

// A core over the shared fake state. fireAlarm() fires its alarm when it is
// due by the clock, and rethrows what alarm() threw.
async function makeCore(host, { clock = { time: T0 } } = {}) {
    const state = createFakeDurableObjectState();
    const timers = createManualTimers();

    const core = new JobQueueStoreCore({
        ctx: state,
        env: { bound: true },
        host,
        now: () => new Date(clock.time),
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
    });

    await core.ready;

    return {
        core,
        storage: state.storage,

        async fireAlarm() {
            const fired = await fireFakeAlarm({ state, object: core, now: () => clock.time });

            assert(fired, 'an alarm is due');

            if (fired.error) {
                throw fired.error;
            }
        },
    };
}


describe('JobQueueStoreCore', ({ it }) => {
    it('migrates, reconciles schedules, and arms the alarm at construction', async () => {
        const clock = { time: T0 };
        const host = makeHost();
        host.registry = validateJobRegistry(createRecurringTestRegistry());

        const { core, storage, fireAlarm } = await makeCore(host, { clock });
        const [ schedule ] = await core.listSchedules();

        assertEqual('2026-03-10T00:15:00.000Z', schedule.nextRunAt);

        // The first retention purge is due at once, so the alarm is armed a
        // second out; after that pass it moves to the schedule.
        assertEqual(T0 + 1000, await storage.getAlarm());

        clock.time += 1000;
        await fireAlarm();

        assertEqual(Date.UTC(2026, 2, 10, 0, 15), await storage.getAlarm());
    });

    it('does not arm an alarm when disabled, but still records jobs', async () => {
        const host = makeHost({ enabled: false, entries: [ entry('one', async () => {}) ] });
        const { core, storage } = await makeCore(host);

        const result = await core.enqueue('one', null);

        assertEqual(true, result.created);
        assertEqual(null, await storage.getAlarm());

        // Cloudflare may still fire an alarm set before the queue was disabled.
        await core.alarm();

        assertEqual('pending', (await core.get(result.id)).status);
    });

    it('pulls the alarm earlier for an immediate job but never later', async () => {
        const host = makeHost({ entries: [ entry('one', async () => {}) ] });
        const { core, storage } = await makeCore(host);

        await core.enqueue('one', null, { delaySeconds: 3600 });
        const afterDelayed = await storage.getAlarm();

        await core.enqueue('one', null, { delaySeconds: 7200 });
        assertEqual(afterDelayed, await storage.getAlarm());

        await core.enqueue('one', null);
        assertEqual(T0, await storage.getAlarm());
    });

    it('runs due jobs in alarm() and re-arms for the next wake time', async () => {
        const clock = { time: T0 };
        const ran = [];
        const host = makeHost({ entries: [ entry('one', async (_context, job) => ran.push(job.id)) ] });
        const { core, storage, fireAlarm } = await makeCore(host, { clock });

        const now = await core.enqueue('one', null);
        const later = await core.enqueue('one', null, { delaySeconds: 600 });

        await fireAlarm();

        assertEqual(1, ran.length);
        assertEqual(now.id, ran[0]);
        assertEqual('completed', (await core.get(now.id)).status);
        assertEqual('pending', (await core.get(later.id)).status);
        assertEqual(T0 + 600000, await storage.getAlarm());
    });

    it('re-arms for now when the soft deadline leaves work behind', async () => {
        const clock = { time: T0 };
        const host = makeHost({
            concurrency: 1,
            softDeadlineSeconds: 10,
            entries: [ entry('one', async () => {
                clock.time += 11000;
            }) ],
        });
        const { core, storage, fireAlarm } = await makeCore(host, { clock });

        // Distinct run_at values make the claim order deterministic.
        const first = await core.enqueue('one', null, { runAt: new Date(T0) });
        const second = await core.enqueue('one', null, { runAt: new Date(T0 + 1) });

        await fireAlarm();

        assertEqual('completed', (await core.get(first.id)).status);
        assertEqual('pending', (await core.get(second.id)).status);
        assertEqual(clock.time, await storage.getAlarm());
    });

    it('runs a UTC recurring occurrence from the alarm', async () => {
        const clock = { time: T0 };
        const host = makeHost();
        host.registry = validateJobRegistry(createRecurringTestRegistry());
        const { fireAlarm } = await makeCore(host, { clock });

        heartbeatRuns.length = 0;
        clock.time = T0 + (16 * 60 * 1000);
        await fireAlarm();

        assertEqual(1, heartbeatRuns.length);
        assertEqual('2026-03-10T00:15:00.000Z', heartbeatRuns[0].scheduledFor);
    });

    it('logs an unexpected error after re-arming, without throwing', async () => {
        const clock = { time: T0 };
        const host = makeHost({ entries: [ entry('one', async () => {
            throw new TypeError('bug');
        }) ] });
        const logged = [];

        host.logger = { info() {}, warn() {}, error: (message, _info, error) => logged.push({ message, error }) };

        const { core, storage, fireAlarm } = await makeCore(host, { clock });
        const { id } = await core.enqueue('one', null);

        // The fake clears the alarm first, so one that is set was set again.
        await fireAlarm();

        assertEqual('failed', (await core.get(id)).status);
        assert(await storage.getAlarm() !== null);
        assert(logged.some((l) => l.error?.message === 'bug'));
    });

    it('registers a job context with the host so handlers reach this object directly', async () => {
        const clock = { time: T0 };
        const seen = {};
        const host = makeHost({ entries: [
            entry('parent', async (context) => {
                seen.direct = host.directQueues.get(context);
                seen.env = context.env;
            }),
        ] });
        const { core, fireAlarm } = await makeCore(host, { clock });

        await core.enqueue('parent', null);
        await fireAlarm();

        assertEqual(core, seen.direct);
        assertEqual(true, seen.env.bound);
    });

    it('retries a failed job and arms the alarm', async () => {
        const clock = { time: T0 };
        const host = makeHost({ entries: [ entry('one', async () => {
            throw Object.assign(new OperationalError('x'), { retryable: false });
        }, { maxAttempts: 1 }) ] });
        const { core, storage, fireAlarm } = await makeCore(host, { clock });

        const { id } = await core.enqueue('one', null);
        await fireAlarm();

        assertEqual('failed', (await core.get(id)).status);

        await storage.deleteAlarm();
        const retried = await core.retry(id);

        assertEqual('pending', retried.status);
        assertEqual(T0, await storage.getAlarm());
    });
});
