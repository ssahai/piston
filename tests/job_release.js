/*
Description
    Drives api/src/job.js against a fake isolate (child_process.exec and spawn
    replaced, boxes are temp directories) to check that every box id a job takes
    is released on each path: normal multi-stdin runs, a failed isolate --init, an
    error in the middle of a job, a failed copy, and the job budgets.

    Run inside the Piston image, from the repo root:
        docker run --rm -v "$PWD":/w -w /w -e NODE_PATH=/piston_api/node_modules \
            --entrypoint node <piston image> tests/job_release.js
*/
process.env.PISTON_DATA_DIRECTORY = require('os').tmpdir();
process.env.PISTON_MAX_PARALLEL_RUNS = '2';
process.env.PISTON_RUNS_WALL_BUDGET = '1000';
process.env.PISTON_RUNS_OUTPUT_MAX_SIZE = '1000';
process.env.PISTON_MAX_RUNNING_BOXES = '3';
process.env.PISTON_LOG_LEVEL = 'ERROR';
require('nocamel');
require('logplease').setLogLevel('NONE');

const assert = require('assert');
const cp = require('child_process');
const EventEmitter = require('events');
const fss = require('fs');
const os = require('os');
const path = require('path');

const root = fss.mkdtempSync(path.join(os.tmpdir(), 'fake-isolate-'));
const fake = {
    inits: [],
    cleanups: [],
    fail_init_call: 0,
    cleanup_stderr: new Map(),
    cleanup_stderr_all: null,
    copy_error: null,
    run: () => ({ delay: 5 }),
    active: 0,
    max_active: 0,
    run_boxes: [],
    wall_times: [],
};

const box_dir = id => path.join(root, String(id));

cp.exec = (cmd, cb) => {
    const init = cmd.match(/isolate --init --cg -b(\d+)/);
    const cleanup = cmd.match(/isolate --cleanup --cg -b(\d+)/);
    setImmediate(() => {
        if (init) {
            const id = Number(init[1]);
            fake.inits.push(id);
            if (fake.inits.length === fake.fail_init_call)
                return cb(new Error('init failed'), '', 'boom');
            fss.mkdirSync(path.join(box_dir(id), 'box'), { recursive: true });
            return cb(null, `${box_dir(id)}\n`, '');
        }
        if (cleanup) {
            const id = Number(cleanup[1]);
            fake.cleanups.push(id);
            const stderr = fake.cleanup_stderr.get(id);
            if (stderr)
                return cb(
                    Object.assign(new Error('cleanup failed'), { stderr }),
                    '',
                    stderr
                );
            fss.rmSync(box_dir(id), { recursive: true, force: true });
            if (fake.cleanup_stderr_all)
                return cb(
                    Object.assign(new Error('cleanup failed'), {
                        stderr: fake.cleanup_stderr_all,
                    }),
                    '',
                    fake.cleanup_stderr_all
                );
            return cb(null, '', '');
        }
        cb(new Error(`unexpected command ${cmd}`));
    });
};

const real_exec_file = cp.execFile;
cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') [opts, cb] = [{}, opts];
    if (file === 'cp' && fake.copy_error)
        return setImmediate(() => cb(fake.copy_error));
    return real_exec_file(file, args, opts, cb);
};

cp.spawn = (bin, args) => {
    const arg = name => args.find(a => a.startsWith(name))?.slice(name.length);
    const meta = arg('--meta=');
    const wall = Number(arg('--wall-time=')) * 1000;
    const id = Number(arg('-b'));
    const file = path.basename(args[args.indexOf('--') + 2]);
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    let stdin = '';
    proc.stdin = {
        write: d => (stdin += d),
        end: () => start(),
        destroy: () => {},
    };
    const start = () => {
        if (file === 'run') {
            fake.run_boxes.push(id);
            fake.wall_times.push(wall);
            assert(
                fss.existsSync(
                    path.join(box_dir(id), 'box', 'submission', 'main.cpp')
                ),
                'run box has the submission'
            );
        }
        fake.active++;
        fake.max_active = Math.max(fake.max_active, fake.active);
        const {
            delay = 5,
            stdout = stdin,
            no_meta,
            chunks,
        } = file === 'run' ? fake.run(stdin) : { stdout: '' };
        const timed_out = delay > wall;
        setTimeout(
            () => {
                fake.active--;
                if (!timed_out && chunks)
                    chunks.forEach(c => proc.stdout.emit('data', c));
                else if (!timed_out && stdout)
                    proc.stdout.emit('data', Buffer.from(stdout));
                if (!no_meta)
                    fss.writeFileSync(
                        meta,
                        timed_out
                            ? 'status:TO\nmessage:Time limit exceeded (wall clock)\n'
                            : 'exitcode:0\ntime:0.001\ntime-wall:0.002\n'
                    );
                proc.emit('exit', 0, null);
            },
            timed_out ? wall : delay
        );
    };
    return proc;
};

const { Job, box_ids, clean_all_boxes } = require('../api/src/job');

const runtime = {
    language: 'c++',
    version: { raw: '10.2.0' },
    compiled: true,
    pkgdir: '/pkg',
    env_vars: {},
    max_process_count: 64,
    max_open_files: 2048,
    max_file_size: 100000000,
    output_max_size: 204800,
    toString: () => 'c++-10.2.0',
};

const job_with = stdins =>
    new Job({
        runtime,
        files: [{ name: 'main.cpp', content: 'int main() {}' }],
        args: [],
        stdin: '',
        stdins,
        timeouts: { run: 5000, compile: 10000 },
        cpu_times: { run: 5000, compile: 10000 },
        memory_limits: { run: -1, compile: -1 },
    });

const reset = () => {
    Object.assign(fake, {
        inits: [],
        cleanups: [],
        fail_init_call: 0,
        cleanup_stderr_all: null,
        copy_error: null,
        run: () => ({ delay: 5 }),
        max_active: 0,
        run_boxes: [],
        wall_times: [],
    });
    fake.cleanup_stderr.clear();
};

const run_job = async (stdins, { expect_error = false } = {}) => {
    const job = job_with(stdins);
    let result, error;
    try {
        result = await job.execute(await job.prime());
    } catch (e) {
        error = e;
    }
    const cleanups_before_job_cleanup = fake.cleanups.length;
    await job.cleanup();
    assert.strictEqual(!!error, expect_error, `job error: ${error}`);
    return { result, error, cleanups_before_job_cleanup, job };
};

const assert_all_released = () => {
    assert.strictEqual(box_ids.in_use_count(), 0, 'every box id is released');
    for (const id of fake.inits)
        assert(fake.cleanups.includes(id), `box ${id} was cleaned`);
    assert.deepStrictEqual(
        fss.readdirSync(root),
        [],
        'no box directory is left'
    );
};

const tests = {
    async 'runs each stdin in its own box, in order, at most PISTON_MAX_PARALLEL_RUNS at once'() {
        const stdins = ['a', 'b', 'c', 'd', 'e', 'f'];
        const { result, cleanups_before_job_cleanup } = await run_job(stdins);
        assert.deepStrictEqual(
            result.runs.map(r => r.stdout.trim()),
            stdins
        );
        assert.strictEqual(new Set(fake.run_boxes).size, 6);
        assert(
            !fake.run_boxes.includes(fake.inits[0]),
            'no run uses the compile box'
        );
        assert.strictEqual(fake.max_active, 2);
        assert.strictEqual(
            cleanups_before_job_cleanup,
            6,
            'run boxes are cleaned as each run ends'
        );
        assert(
            result.runs.every(r => !('output' in r)),
            'runs carry no output field'
        );
        assert_all_released();
    },

    async 'a failed isolate --init fails that run and the rest, and releases its id'() {
        fake.fail_init_call = 3;
        const { result } = await run_job(['a', 'b', 'c', 'd', 'e']);
        const statuses = result.runs.map(r => r.status);
        assert(statuses.includes('XX'), statuses);
        assert(
            result.runs
                .filter(r => r.status === 'XX')
                .every(r => r.message === 'Failed to prepare the run'),
            result.runs
        );
        assert_all_released();
    },

    async 'an error in the middle of a job waits for its other runs, then releases every id'() {
        let n = 0;
        fake.run = () =>
            ++n === 3 ? { delay: 5, no_meta: true } : { delay: 30 };
        const inits_at_error = [];
        const { error } = await run_job(['a', 'b', 'c', 'd', 'e', 'f'], {
            expect_error: true,
        });
        inits_at_error.push(fake.inits.length);
        assert(/metadata/.test(error.message), error.message);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.strictEqual(
            fake.inits.length,
            inits_at_error[0],
            'no box is created after the job failed'
        );
        assert_all_released();
    },

    async 'a failed copy fails the runs cleanly instead of the job'() {
        fake.copy_error = Object.assign(new Error('Command failed: cp'), {
            killed: true,
        });
        const { result } = await run_job(['a', 'b', 'c']);
        assert.deepStrictEqual(
            result.runs.map(r => r.status),
            ['XX', 'XX', 'XX']
        );
        assert_all_released();
    },

    async 'runs past the wall budget are not started and come back as TO'() {
        fake.run = () => ({ delay: 400 });
        const { result } = await run_job([
            'a',
            'b',
            'c',
            'd',
            'e',
            'f',
            'g',
            'h',
        ]);
        const runs = result.runs;
        assert.deepStrictEqual(
            runs.slice(0, 4).map(r => r.stdout.trim()),
            ['a', 'b', 'c', 'd']
        );
        assert(
            runs
                .slice(-2)
                .every(
                    r =>
                        r.status === 'TO' &&
                        r.message === 'Wall time budget for the job exceeded' &&
                        r.cpu_time === null
                ),
            runs
        );
        assert(
            fake.wall_times.slice(4).every(w => w <= 250),
            `late runs get the rest of the budget as their wall limit: ${fake.wall_times}`
        );
        assert_all_released();
    },

    async 'the runs never print more bytes than the output budget, even in parallel'() {
        fake.run = () => ({ delay: 5, stdout: 'é'.repeat(150) });
        const { result } = await run_job(['a', 'b', 'c', 'd', 'e', 'f']);
        const bytes = result.runs.reduce(
            (n, r) =>
                n + Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr),
            0
        );
        assert(bytes <= 1000, `printed ${bytes} bytes`);
        assert(
            result.runs.filter(r => r.stdout.length === 150).length >= 2,
            result.runs
        );
        assert(
            result.runs.slice(-2).every(r => r.status === 'OL'),
            result.runs
        );
        assert_all_released();
    },

    async 'invalid or split UTF-8 output stays within the per-run and job limits'() {
        fake.run = () => ({
            delay: 5,
            chunks: [
                Buffer.alloc(200, 0xff),
                Buffer.from([0xc3]),
                Buffer.from([0xa9]),
            ],
        });
        const { result, job } = await run_job(['a', 'b', 'c', 'd']);
        const bytes = result.runs.map(
            r => Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr)
        );
        assert(
            bytes.every(n => n <= 500),
            `per-run bytes ${bytes}`
        );
        const total = bytes.reduce((a, b) => a + b, 0);
        assert(total <= 1000, `job printed ${total} bytes`);
        assert.strictEqual(
            job.output_reserved,
            total,
            'only printed bytes stay reserved'
        );
        assert_all_released();
    },

    async 'a single-stdin run decodes each chunk on its own, as before'() {
        fake.run = () => ({
            delay: 5,
            chunks: [Buffer.from([0xc3]), Buffer.from([0xa9])],
        });
        const { result } = await run_job(undefined);
        assert.strictEqual(result.run.stdout, '\ufffd\ufffd');
        assert.strictEqual(result.run.output, '\ufffd\ufffd');
        assert_all_released();
    },

    async 'running boxes across jobs never exceed PISTON_MAX_RUNNING_BOXES'() {
        fake.run = stdin => ({ delay: 30, stdout: stdin });
        const flows = [
            ...[1, 2, 3, 4].map(n => ['a', 'b', 'c', 'd'].map(x => x + n)),
            undefined,
            undefined,
        ].map(async stdins => {
            const job = job_with(stdins);
            try {
                return await job.execute(await job.prime());
            } finally {
                await job.cleanup();
            }
        });
        const results = await Promise.all(flows);
        assert.strictEqual(fake.max_active, 3);
        assert.deepStrictEqual(
            results[0].runs.map(r => r.stdout.trim()),
            ['a1', 'b1', 'c1', 'd1']
        );
        assert(results[4].run, 'a single-stdin job still runs');
        assert_all_released();
    },

    async 'a cleanup that reports a missing box counts as done'() {
        fake.cleanup_stderr_all = 'Box directory not found\n';
        await run_job(['a', 'b']);
        assert.strictEqual(box_ids.quarantined_count(), 0);
        assert_all_released();
    },

    async 'startup cleans every box id and quarantines one that will not clean'() {
        fake.cleanup_stderr.set(5, 'Cannot remove box\n');
        await clean_all_boxes();
        assert.strictEqual(new Set(fake.cleanups).size, 999);
        assert.strictEqual(box_ids.quarantined_count(), 1);
        fake.cleanup_stderr.clear();
        await box_ids.retry_quarantined();
        assert.strictEqual(box_ids.quarantined_count(), 0);
    },
};

(async () => {
    let failed = 0;
    for (const [name, test] of Object.entries(tests)) {
        reset();
        try {
            await test();
            console.log(`PASS ${name}`);
        } catch (e) {
            failed++;
            console.log(`FAIL ${name}: ${e.message}`);
        }
    }
    fss.rmSync(root, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
})();
