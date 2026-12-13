// An id is reserved until its box has been cleaned up, so a live box is never re-initialised.
// An id whose cleanup keeps failing is quarantined and only freed once a later cleanup succeeds.
function create_box_ids({
    max,
    cleanup,
    logger,
    retry_delays = [100, 500, 2000],
}) {
    let last_id = 0;
    const in_use = new Set();
    const quarantined = new Set();

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    const find_free = () => {
        for (let tries = 0; tries < max; tries++) {
            last_id = (last_id + 1) % max;
            if (!in_use.has(last_id)) {
                in_use.add(last_id);
                return last_id;
            }
        }
        return null;
    };

    // One retry at a time, and each id is claimed before its cleanup, so a released id is never cleaned again.
    let retry_in_flight = null;
    const retry_each_quarantined = async () => {
        for (const id of [...quarantined]) {
            if (!quarantined.delete(id)) continue;
            try {
                await cleanup(id);
            } catch (e) {
                quarantined.add(id);
                logger.debug(
                    `Box #${id} is still failing cleanup: ${e.message}`
                );
                continue;
            }
            in_use.delete(id);
            logger.info(`Released quarantined box #${id}`);
        }
    };
    const retry_quarantined = () => {
        if (!retry_in_flight) {
            retry_in_flight = retry_each_quarantined().finally(() => {
                retry_in_flight = null;
            });
        }
        return retry_in_flight;
    };

    const allocate = async () => {
        let id = find_free();
        if (id === null && quarantined.size > 0) {
            await retry_quarantined();
            id = find_free();
        }
        if (id === null) {
            throw new Error(
                `No free isolate box id: ${
                    in_use.size - quarantined.size
                } in use, ${quarantined.size} quarantined`
            );
        }
        return id;
    };

    const release = async id => {
        let last_error;
        for (const delay of [0, ...retry_delays]) {
            await sleep(delay);
            try {
                await cleanup(id);
                in_use.delete(id);
                return true;
            } catch (e) {
                last_error = e;
            }
        }
        quarantined.add(id);
        logger.warn(
            `Quarantined box #${id} after ${
                retry_delays.length + 1
            } failed cleanups: ${last_error.message}`
        );
        return false;
    };

    // Boxes outlive a crash of this process, so every id is cleaned before the first job.
    const clean_all = async (parallel = 16) => {
        let next_id = 0;
        await Promise.all(
            Array.from({ length: parallel }, async () => {
                while (next_id < max) {
                    const id = next_id++;
                    in_use.add(id);
                    await release(id);
                }
            })
        );
    };

    return {
        allocate,
        clean_all,
        release,
        retry_quarantined,
        in_use_count: () => in_use.size,
        quarantined_count: () => quarantined.size,
    };
}

module.exports = { create_box_ids };
