import { OperationalError } from '../../../kixx/errors/mod.js';


export const description = 'Test only. Always fails with an expected error, and is not retried.';

export async function handler() {
    throw Object.assign(new OperationalError('This job always fails, on purpose'), { retryable: false });
}
