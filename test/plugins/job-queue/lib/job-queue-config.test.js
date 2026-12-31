import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { assertValidJobQueueConfig } from '../../../../plugins/job-queue/lib/job-queue-config.js';


function makeBlock(overrides = {}) {
    return {
        enabled: true,
        concurrency: 4,
        retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
        ...overrides,
    };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('assertValidJobQueueConfig()', ({ it }) => {
    it('returns a valid block', () => {
        const JOB_QUEUE = makeBlock();

        assertEqual(JOB_QUEUE, assertValidJobQueueConfig({ JOB_QUEUE }));
    });

    it('names the path of a missing or invalid setting', () => {
        const cases = [
            [ undefined, 'JOB_QUEUE' ],
            [ makeBlock({ enabled: 'yes' }), 'JOB_QUEUE.enabled' ],
            [ makeBlock({ concurrency: 0 }), 'JOB_QUEUE.concurrency' ],
            [ makeBlock({ concurrency: 1.5 }), 'JOB_QUEUE.concurrency' ],
            [ makeBlock({ retention: undefined }), 'JOB_QUEUE.retention' ],
            [ makeBlock({ retention: { completedMaxAgeDays: 0, failedMaxAgeDays: 30 } }), 'JOB_QUEUE.retention.completedMaxAgeDays' ],
            [ makeBlock({ retention: { completedMaxAgeDays: 0.5, failedMaxAgeDays: 30 } }), 'JOB_QUEUE.retention.completedMaxAgeDays' ],
            [ makeBlock({ retention: { completedMaxAgeDays: -1, failedMaxAgeDays: 30 } }), 'JOB_QUEUE.retention.completedMaxAgeDays' ],
            [ makeBlock({ retention: { completedMaxAgeDays: 7 } }), 'JOB_QUEUE.retention.failedMaxAgeDays' ],
            [ makeBlock({ retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 1.5 } }), 'JOB_QUEUE.retention.failedMaxAgeDays' ],
            [ makeBlock({ retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 0 } }), 'JOB_QUEUE.retention.failedMaxAgeDays' ],
            [ makeBlock({ retention: { completedMaxAgeDays: 7, failedMaxAgeDays: -30 } }), 'JOB_QUEUE.retention.failedMaxAgeDays' ],
        ];

        for (const [ JOB_QUEUE, path ] of cases) {
            const error = catchError(() => assertValidJobQueueConfig({ JOB_QUEUE }));

            assertEqual('AssertionError', error?.name, path);
            assertMatches(`context.config.env.${ path }`, error.message);
        }
    });
});
