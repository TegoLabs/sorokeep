/** The other side accepted the request but did not answer in time. */
export class NoAnswerError extends Error {
    constructor(what: string, ms: number) {
        super(`${what} did not answer within ${ms / 1000} seconds`);
        this.name = "NoAnswerError";
    }
}

/**
 * Give up on a promise that takes too long. The daemon waits for each request
 * before it starts the next, so one that never settles would stop all
 * monitoring without any error.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new NoAnswerError(what, ms)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
