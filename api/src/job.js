const logplease = require('logplease');
const { v4: uuidv4 } = require('uuid');
const cp = require('child_process');
const util = require('util');
const { StringDecoder } = require('string_decoder');
const path = require('path');
const config = require('./config');
const fs = require('fs/promises');
const globals = require('./globals');
const { create_box_ids } = require('./box_ids');

const job_states = {
    READY: Symbol('Ready to be primed'),
    PRIMED: Symbol('Primed and ready for execution'),
    EXECUTED: Symbol('Executed and ready for cleanup'),
};

const MAX_BOX_ID = 999;
const ISOLATE_PATH = '/usr/local/bin/isolate';

let remaining_job_spaces = config.max_concurrent_jobs;
let job_queue = [];

// The isolate in our image exits 0 for a missing box; upstream isolate reports it as an error.
const cleanup_box_id = async id => {
    try {
        await util.promisify(cp.exec)(`isolate --cleanup --cg -b${id}`);
    } catch (e) {
        if (!/not found|not initiali[sz]ed/i.test(`${e.stderr}`)) throw e;
    }
};

const box_ids = create_box_ids({
    max: MAX_BOX_ID,
    cleanup: cleanup_box_id,
    logger: logplease.create('box_ids'),
});
setInterval(box_ids.retry_quarantined, 30000).unref();

// Caps the sandboxes running at once across all jobs, since one job with stdins can run several.
let free_running_boxes = config.max_running_boxes;
const running_box_waiters = [];
const with_running_box = async fn => {
    if (free_running_boxes > 0) {
        free_running_boxes--;
    } else {
        await new Promise(resolve => running_box_waiters.push(resolve));
    }
    try {
        return await fn();
    } finally {
        const next = running_box_waiters.shift();
        if (next) next();
        else free_running_boxes++;
    }
};

const unstarted_run = (status, message) => ({
    signal: null,
    stdout: '',
    stderr: '',
    code: null,
    memory: null,
    message,
    status,
    cpu_time: null,
    wall_time: null,
});

const with_trailing_newline = stdin =>
    stdin.slice(-1) === '\n' ? stdin : stdin + '\n';

class Job {
    #dirty_boxes;
    constructor({
        runtime,
        files,
        args,
        stdin,
        stdins,
        timeouts,
        cpu_times,
        memory_limits,
    }) {
        this.uuid = uuidv4();

        this.logger = logplease.create(`job/${this.uuid}`);

        this.runtime = runtime;
        this.files = files.map((file, i) => ({
            name: file.name || `file${i}.code`,
            content: file.content,
            encoding: ['base64', 'hex', 'utf8'].includes(file.encoding)
                ? file.encoding
                : 'utf8',
        }));

        this.args = args;
        this.stdin = with_trailing_newline(stdin);
        this.stdins = stdins?.map(with_trailing_newline);

        this.timeouts = timeouts;
        this.cpu_times = cpu_times;
        this.memory_limits = memory_limits;

        this.state = job_states.READY;
        this.#dirty_boxes = [];
    }

    async #create_isolate_box() {
        const box_id = await box_ids.allocate();
        const metadata_file_path = `/tmp/${box_id}-metadata.txt`;
        return new Promise((res, rej) => {
            cp.exec(
                `isolate --init --cg -b${box_id}`,
                (error, stdout, stderr) => {
                    if (error) {
                        rej(
                            `Failed to run isolate --init: ${error.message}\nstdout: ${stdout}\nstderr: ${stderr}`
                        );
                    }
                    if (stdout === '') {
                        rej('Received empty stdout from isolate --init');
                    }
                    const box = {
                        id: box_id,
                        metadata_file_path,
                        dir: `${stdout.trim()}/box`,
                    };
                    this.#dirty_boxes.push(box);
                    res(box);
                }
            );
        });
    }

    // Each run gets a fresh box with a copy of the compiled submission, so no run sees another's writes.
    // Returns null when the box or the copy fails.
    async #run_in_fresh_box(source_box, args, stdin, deadline, output_limit) {
        return with_running_box(async () => {
            let run_box;
            try {
                run_box = await this.#create_isolate_box();
                await util.promisify(cp.execFile)(
                    'cp',
                    [
                        '-a',
                        path.join(source_box.dir, 'submission'),
                        path.join(run_box.dir, 'submission'),
                    ],
                    { timeout: config.run_copy_timeout }
                );
            } catch (e) {
                this.logger.error(
                    `Failed to prepare a run: ${e?.message ?? e}`
                );
                if (run_box) await this.#cleanup_box(run_box);
                return null;
            }
            try {
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    return unstarted_run(
                        'TO',
                        'Wall time budget for the job exceeded'
                    );
                }
                const { output, ...run } = await this.#call_in_box(
                    run_box,
                    'run',
                    args,
                    Math.min(this.timeouts.run, remaining),
                    this.cpu_times.run,
                    this.memory_limits.run,
                    null,
                    stdin,
                    output_limit
                );
                return run;
            } finally {
                await this.#cleanup_box(run_box);
            }
        });
    }

    // Runs up to max_parallel_runs at a time. A run that would start after the wall budget is spent is skipped,
    // and each run may print only its share of the output budget left, so the runs together never exceed it.
    async #run_stdins(source_box, args) {
        const runs = new Array(this.stdins.length);
        const workers = Math.min(config.max_parallel_runs, runs.length);
        const deadline = Date.now() + config.runs_wall_budget;
        let reserved_output = 0;
        let reserving = 0;
        let prepare_failed = false;
        let next = 0;
        let error = null;
        const run_next = async () => {
            while (error === null && next < this.stdins.length) {
                const i = next++;
                if (prepare_failed) {
                    runs[i] = unstarted_run('XX', 'Failed to prepare the run');
                    continue;
                }
                if (deadline - Date.now() <= 0) {
                    runs[i] = unstarted_run(
                        'TO',
                        'Wall time budget for the job exceeded'
                    );
                    continue;
                }
                const output_limit = Math.min(
                    2 * this.runtime.output_max_size,
                    Math.floor(
                        (config.runs_output_max_size - reserved_output) /
                            (workers - reserving)
                    )
                );
                if (output_limit <= 0) {
                    runs[i] = unstarted_run(
                        'OL',
                        'Output limit across runs exceeded'
                    );
                    continue;
                }
                reserved_output += output_limit;
                reserving++;
                try {
                    runs[i] = await this.#run_in_fresh_box(
                        source_box,
                        args,
                        this.stdins[i],
                        deadline,
                        output_limit
                    );
                } catch (e) {
                    error = error ?? e;
                    return;
                } finally {
                    reserving--;
                }
                const used = runs[i]
                    ? Buffer.byteLength(runs[i].stdout) +
                      Buffer.byteLength(runs[i].stderr)
                    : 0;
                reserved_output -= output_limit - Math.min(used, output_limit);
                this.output_reserved = reserved_output;
                if (runs[i] === null) {
                    prepare_failed = true;
                    runs[i] = unstarted_run('XX', 'Failed to prepare the run');
                }
            }
        };
        await Promise.all(Array.from({ length: workers }, run_next));
        if (error !== null) throw error;
        return runs;
    }

    async prime() {
        if (remaining_job_spaces < 1) {
            this.logger.info(`Awaiting job slot`);
            await new Promise(resolve => {
                job_queue.push(resolve);
            });
        }
        this.logger.info(`Priming job`);
        remaining_job_spaces--;
        this.logger.debug('Running isolate --init');
        const box = await this.#create_isolate_box();

        this.logger.debug(`Creating submission files in Isolate box`);
        const submission_dir = path.join(box.dir, 'submission');
        await fs.mkdir(submission_dir);
        for (const file of this.files) {
            const file_path = path.join(submission_dir, file.name);
            const rel = path.relative(submission_dir, file_path);

            if (rel.startsWith('..'))
                throw Error(
                    `File path "${file.name}" tries to escape parent directory: ${rel}`
                );

            const file_content = Buffer.from(file.content, file.encoding);

            await fs.mkdir(path.dirname(file_path), {
                recursive: true,
                mode: 0o700,
            });
            await fs.write_file(file_path, file_content);
        }

        this.state = job_states.PRIMED;

        this.logger.debug('Primed job');
        return box;
    }

    async safe_call(...args) {
        return with_running_box(() => this.#call_in_box(...args));
    }

    async #call_in_box(
        box,
        file,
        args,
        timeout,
        cpu_time,
        memory_limit,
        event_bus = null,
        stdin = this.stdin,
        output_limit = Infinity
    ) {
        let output_bytes = 0;
        let stdout = '';
        let stderr = '';
        let output = '';
        let memory = null;
        let code = null;
        let signal = null;
        let message = null;
        let status = null;
        let cpu_time_stat = null;
        let wall_time_stat = null;

        const proc = cp.spawn(
            ISOLATE_PATH,
            [
                '--run',
                `-b${box.id}`,
                `--meta=${box.metadata_file_path}`,
                '--cg',
                '-s',
                '-c',
                '/box/submission',
                '-e',
                `--dir=${this.runtime.pkgdir}`,
                `--dir=/etc:noexec`,
                `--processes=${this.runtime.max_process_count}`,
                `--open-files=${this.runtime.max_open_files}`,
                `--fsize=${Math.floor(this.runtime.max_file_size / 1000)}`,
                `--wall-time=${timeout / 1000}`,
                `--time=${cpu_time / 1000}`,
                `--extra-time=0`,
                ...(memory_limit >= 0
                    ? [`--cg-mem=${Math.floor(memory_limit / 1000)}`]
                    : []),
                ...(config.disable_networking ? [] : ['--share-net']),
                '--',
                '/bin/bash',
                path.join(this.runtime.pkgdir, file),
                ...args,
            ],
            {
                env: {
                    ...this.runtime.env_vars,
                    PISTON_LANGUAGE: this.runtime.language,
                },
                stdio: 'pipe',
            }
        );

        if (event_bus === null) {
            proc.stdin.write(stdin);
            proc.stdin.end();
            proc.stdin.destroy();
        } else {
            event_bus.on('stdin', data => {
                proc.stdin.write(data);
            });

            event_bus.on('kill', signal => {
                proc.kill(signal);
            });
        }

        // With a job output limit, bytes are counted after decoding, the same unit the job settles in.
        const decoders = {
            stdout: new StringDecoder('utf8'),
            stderr: new StringDecoder('utf8'),
        };
        let job_output_exceeded = false;
        const take_for_job = (stream, piece) => {
            if (job_output_exceeded) return;
            const bytes = Buffer.byteLength(piece);
            if (output_bytes + bytes > output_limit) {
                job_output_exceeded = true;
                message = 'Output limit across runs exceeded';
                status = 'OL';
                try {
                    process.kill(proc.pid, 'SIGABRT');
                } catch (e) {
                    this.logger.debug(
                        `Got error while SIGABRTing process ${proc}:`,
                        e
                    );
                }
                return;
            }
            output_bytes += bytes;
            if (stream === 'stdout') stdout += piece;
            else stderr += piece;
            output += piece;
        };

        proc.stderr.on('data', async data => {
            if (event_bus !== null) {
                event_bus.emit('stderr', data);
            } else if (
                stderr.length + data.length >
                this.runtime.output_max_size
            ) {
                message = 'stderr length exceeded';
                status = 'EL';
                this.logger.info(message);
                try {
                    process.kill(proc.pid, 'SIGABRT');
                } catch (e) {
                    // Could already be dead and just needs to be waited on
                    this.logger.debug(
                        `Got error while SIGABRTing process ${proc}:`,
                        e
                    );
                }
            } else if (output_limit !== Infinity) {
                take_for_job('stderr', decoders.stderr.write(data));
            } else {
                stderr += data;
                output += data;
            }
        });

        proc.stdout.on('data', async data => {
            if (event_bus !== null) {
                event_bus.emit('stdout', data);
            } else if (
                stdout.length + data.length >
                this.runtime.output_max_size
            ) {
                message = 'stdout length exceeded';
                status = 'OL';
                this.logger.info(message);
                try {
                    process.kill(proc.pid, 'SIGABRT');
                } catch (e) {
                    // Could already be dead and just needs to be waited on
                    this.logger.debug(
                        `Got error while SIGABRTing process ${proc}:`,
                        e
                    );
                }
            } else if (output_limit !== Infinity) {
                take_for_job('stdout', decoders.stdout.write(data));
            } else {
                stdout += data;
                output += data;
            }
        });

        const data = await new Promise((res, rej) => {
            proc.on('exit', (_, signal) => {
                res({
                    signal,
                });
            });

            proc.on('error', err => {
                rej({
                    error: err,
                });
            });
        });

        if (output_limit !== Infinity) {
            take_for_job('stdout', decoders.stdout.end());
            take_for_job('stderr', decoders.stderr.end());
        }

        try {
            const metadata_str = (
                await fs.read_file(box.metadata_file_path)
            ).toString();
            const metadata_lines = metadata_str.split('\n');
            for (const line of metadata_lines) {
                if (!line) continue;

                const [key, value] = line.split(':');
                if (key === undefined || value === undefined) {
                    throw new Error(
                        `Failed to parse metadata file, received: ${line}`
                    );
                }
                switch (key) {
                    case 'cg-mem':
                        memory = parse_int(value) * 1000;
                        break;
                    case 'exitcode':
                        code = parse_int(value);
                        break;
                    case 'exitsig':
                        signal = globals.SIGNALS[parse_int(value)] ?? null;
                        break;
                    case 'message':
                        message = message || value;
                        break;
                    case 'status':
                        status = status || value;
                        break;
                    case 'time':
                        cpu_time_stat = parse_float(value) * 1000;
                        break;
                    case 'time-wall':
                        wall_time_stat = parse_float(value) * 1000;
                        break;
                    default:
                        break;
                }
            }
        } catch (e) {
            throw new Error(
                `Error reading metadata file: ${box.metadata_file_path}\nError: ${e.message}\nIsolate run stdout: ${stdout}\nIsolate run stderr: ${stderr}`
            );
        }

        return {
            ...data,
            stdout,
            stderr,
            code,
            signal: ['TO', 'OL', 'EL'].includes(status) ? 'SIGKILL' : signal,
            output,
            memory,
            message,
            status,
            cpu_time: cpu_time_stat,
            wall_time: wall_time_stat,
        };
    }

    async execute(box, event_bus = null) {
        if (this.state !== job_states.PRIMED) {
            throw new Error(
                'Job must be in primed state, current state: ' +
                    this.state.toString()
            );
        }

        this.logger.info(`Executing job runtime=${this.runtime.toString()}`);

        const code_files =
            (this.runtime.language === 'file' && this.files) ||
            this.files.filter(file => file.encoding == 'utf8');

        this.logger.debug('Compiling');

        let compile;
        let compile_errored = false;
        const { emit_event_bus_result, emit_event_bus_stage } =
            event_bus === null
                ? {
                      emit_event_bus_result: () => {},
                      emit_event_bus_stage: () => {},
                  }
                : {
                      emit_event_bus_result: (stage, result) => {
                          const { error, code, signal } = result;
                          event_bus.emit('exit', stage, {
                              error,
                              code,
                              signal,
                          });
                      },
                      emit_event_bus_stage: stage => {
                          event_bus.emit('stage', stage);
                      },
                  };

        if (this.runtime.compiled) {
            this.logger.debug('Compiling');
            emit_event_bus_stage('compile');
            compile = await this.safe_call(
                box,
                'compile',
                code_files.map(x => x.name),
                this.timeouts.compile,
                this.cpu_times.compile,
                this.memory_limits.compile,
                event_bus
            );
            emit_event_bus_result('compile', compile);
            compile_errored = compile.code !== 0;
            if (!compile_errored && !this.stdins) {
                const old_box_dir = box.dir;
                box = await this.#create_isolate_box();
                await fs.rename(
                    path.join(old_box_dir, 'submission'),
                    path.join(box.dir, 'submission')
                );
            }
        }

        let run;
        let runs = [];
        if (!compile_errored && this.stdins) {
            this.logger.debug('Running');
            runs = await this.#run_stdins(box, [
                code_files[0].name,
                ...this.args,
            ]);
        } else if (!compile_errored) {
            this.logger.debug('Running');
            emit_event_bus_stage('run');
            run = await this.safe_call(
                box,
                'run',
                [code_files[0].name, ...this.args],
                this.timeouts.run,
                this.cpu_times.run,
                this.memory_limits.run,
                event_bus
            );
            emit_event_bus_result('run', run);
        }

        this.state = job_states.EXECUTED;

        return {
            compile,
            ...(this.stdins ? { runs } : { run }),
            language: this.runtime.language,
            version: this.runtime.version.raw,
        };
    }

    async cleanup() {
        this.logger.info(`Cleaning up job`);

        remaining_job_spaces++;
        if (job_queue.length > 0) {
            job_queue.shift()();
        }
        await Promise.all(this.#dirty_boxes.map(box => this.#cleanup_box(box)));
    }

    async #cleanup_box(box) {
        this.#dirty_boxes = this.#dirty_boxes.filter(b => b !== box);
        try {
            await fs.rm(box.metadata_file_path);
        } catch (e) {
            this.logger.error(
                `Failed to remove the metadata directory of box #${box.id}. Error: ${e.message}`
            );
        }
        await box_ids.release(box.id);
    }
}

module.exports = {
    Job,
    box_ids,
    clean_all_boxes: () => box_ids.clean_all(),
};
