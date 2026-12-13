/*
Description
    Box ids wrap at a fixed maximum. An id must never be handed out while its box
    is live or its cleanup has not succeeded, cleanup failures are retried, an id
    that keeps failing is quarantined until a later cleanup succeeds, and a full
    id space fails the job with an error instead of hanging.

    Runs without Piston or isolate: node tests/box_ids.js
*/
const assert = require('assert');
const { create_box_ids } = require('../api/src/box_ids');

const logs = [];
const logger = {
    info: m => logs.push(['info', m]),
    warn: m => logs.push(['warn', m]),
    debug: () => {},
};

// cleanup fails for an id while failures[id] > 0
const fake = () => {
    const failures = {};
    const calls = [];
    const state = { gate: null };
    const cleanup = async id => {
        calls.push(id);
        await state.gate;
        if (failures[id] > 0) {
            failures[id]--;
            throw new Error(`cleanup of ${id} failed`);
        }
    };
    return { failures, calls, cleanup, state };
};

const tests = {
    async 'never hands out a live id and fails cleanly when all are live'() {
        const { cleanup } = fake();
        const ids = create_box_ids({
            max: 4,
            cleanup,
            logger,
            retry_delays: [],
        });
        const got = [];
        for (let i = 0; i < 4; i++) got.push(await ids.allocate());
        assert.strictEqual(new Set(got).size, 4);
        await assert.rejects(
            ids.allocate(),
            /No free isolate box id: 4 in use, 0 quarantined/
        );
        await ids.release(got[2]);
        assert.strictEqual(await ids.allocate(), got[2]);
    },

    async 'retries a failing cleanup and frees the id once it succeeds'() {
        const { failures, calls, cleanup } = fake();
        const ids = create_box_ids({
            max: 2,
            cleanup,
            logger,
            retry_delays: [1, 1, 1],
        });
        const a = await ids.allocate();
        await ids.allocate();
        failures[a] = 2;
        assert.strictEqual(await ids.release(a), true);
        assert.deepStrictEqual(calls, [a, a, a]);
        assert.strictEqual(ids.quarantined_count(), 0);
        assert.strictEqual(await ids.allocate(), a);
    },

    async 'quarantines an id whose cleanup keeps failing and warns'() {
        const { failures, cleanup } = fake();
        const ids = create_box_ids({
            max: 3,
            cleanup,
            logger,
            retry_delays: [1, 1],
        });
        const a = await ids.allocate();
        failures[a] = 100;
        assert.strictEqual(await ids.release(a), false);
        assert.strictEqual(ids.quarantined_count(), 1);
        assert(
            logs.some(
                ([level, m]) =>
                    level === 'warn' &&
                    m.includes(`Quarantined box #${a} after 3 failed cleanups`)
            )
        );
        const others = [await ids.allocate(), await ids.allocate()];
        assert(!others.includes(a));
        await assert.rejects(ids.allocate(), /1 quarantined/);
    },

    async 'frees a quarantined id once a later cleanup succeeds'() {
        const { failures, cleanup } = fake();
        const ids = create_box_ids({
            max: 2,
            cleanup,
            logger,
            retry_delays: [],
        });
        const a = await ids.allocate();
        await ids.allocate();
        failures[a] = 1;
        await ids.release(a);
        assert.strictEqual(ids.quarantined_count(), 1);
        assert.strictEqual(await ids.allocate(), a);
        assert.strictEqual(ids.quarantined_count(), 0);
    },

    async 'the periodic retry frees a quarantined id'() {
        const { failures, cleanup } = fake();
        const ids = create_box_ids({
            max: 5,
            cleanup,
            logger,
            retry_delays: [],
        });
        const a = await ids.allocate();
        failures[a] = 1;
        await ids.release(a);
        await ids.retry_quarantined();
        assert.strictEqual(ids.quarantined_count(), 0);
        assert.strictEqual(ids.in_use_count(), 0);
    },

    async 'two overlapping retries never clean or release an id that was handed out again'() {
        const { failures, calls, cleanup, state } = fake();
        const ids = create_box_ids({
            max: 2,
            cleanup,
            logger,
            retry_delays: [],
        });
        const a = await ids.allocate();
        await ids.allocate();
        failures[a] = 1;
        await ids.release(a);
        calls.length = 0;

        let open;
        state.gate = new Promise(resolve => (open = resolve));
        const first = ids.retry_quarantined();
        const second = ids.retry_quarantined();
        open();
        await Promise.all([first, second]);
        state.gate = null;
        assert.deepStrictEqual(calls, [a]);

        assert.strictEqual(await ids.allocate(), a);
        await ids.retry_quarantined();
        assert.deepStrictEqual(calls, [a]);
        assert.strictEqual(ids.in_use_count(), 2);
        await assert.rejects(ids.allocate(), /No free isolate box id/);
    },
};

(async () => {
    let failed = 0;
    for (const [name, test] of Object.entries(tests)) {
        try {
            await test();
            console.log(`PASS ${name}`);
        } catch (e) {
            failed++;
            console.log(`FAIL ${name}: ${e.message}`);
        }
    }
    process.exit(failed ? 1 : 0);
})();
