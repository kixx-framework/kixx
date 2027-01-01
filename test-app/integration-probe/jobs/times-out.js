export const description = 'Test only. Does nothing until its signal aborts, then rejects with the signal\'s reason.';

export const maxAttempts = 1;
export const timeoutSeconds = 1;

export function handler(_context, { signal }) {
    return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
}
