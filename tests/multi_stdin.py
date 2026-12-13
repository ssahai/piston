"""
Description
    One execute request can carry several stdins. Piston compiles once, then runs
    the program once per stdin and returns `runs` in the same order.

    Each run starts from the post-compile files, so a file one run writes must not
    be visible to the next run. Run limits apply to each run on its own.

    A request may carry at most PISTON_MAX_STDINS stdins of at most
    PISTON_STDINS_MAX_SIZE bytes combined. Once the runs of one job have printed
    PISTON_RUNS_OUTPUT_MAX_SIZE bytes, the remaining runs are skipped with status OL.

    Run against a live Piston that has python and gcc installed and the default limits:
        PISTON_URL=http://127.0.0.1:2000 python3 multi_stdin.py
    It prints one line per check and exits non-zero if any check fails.

    BOX_WRAP=1 adds a slow check: one long run keeps its isolate box while 70
    jobs of 16 stdins cycle through more than 999 box ids. The long run sleeps
    BOX_WRAP_SLEEP seconds (default 180), so Piston needs PISTON_RUN_TIMEOUT of at
    least (BOX_WRAP_SLEEP + 20) * 1000, and the requests must finish within the sleep.
"""
import concurrent.futures
import json
import os
import sys
import time
import urllib.error
import urllib.request

URL = os.environ.get('PISTON_URL', 'http://127.0.0.1:2000') + '/api/v2/execute'
PYTHON = ('python', os.environ.get('PYTHON_VERSION', '3.12.0'))
CPP = ('c++', os.environ.get('GCC_VERSION', '10.2.0'))

ECHO_PY = 'print(input())'
ECHO_CPP = '#include <iostream>\nint main(){std::string s; std::cin >> s; std::cout << s << std::endl;}'

LEAK_PY = '''
import os
paths = ["leak.txt", "/box/leak.txt", "/tmp/leak.txt"]
print(",".join(p for p in paths if os.path.exists(p)) or "clean")
for p in paths:
    try:
        open(p, "w").write("x")
    except OSError:
        pass
'''
LEAK_CPP = '''#include <cstdio>
#include <iostream>
#include <unistd.h>
int main(){
    const char* paths[] = {"leak.txt", "/box/leak.txt", "/tmp/leak.txt"};
    bool clean = true;
    for (auto p : paths) if (access(p, F_OK) == 0) { std::cout << p << " "; clean = false; }
    if (clean) std::cout << "clean";
    std::cout << std::endl;
    for (auto p : paths) { FILE* f = fopen(p, "w"); if (f) { fputs("x", f); fclose(f); } }
}'''

MAX_STDINS = int(os.environ.get('MAX_STDINS', 64))
STDINS_MAX_SIZE = int(os.environ.get('STDINS_MAX_SIZE', 5000000))
RUNS_OUTPUT_MAX_SIZE = int(os.environ.get('RUNS_OUTPUT_MAX_SIZE', 2000000))

LOUD_PY = '''
import sys
sys.stdout.write("o" * 190000)
sys.stderr.write("e" * 190000)
'''

LONG_PY = '''
import os, time
open("mine.txt", "w").write("x")
time.sleep(50)
print("intact" if os.path.exists("mine.txt") else "box was reset")
'''

SPIN_PY = '''
if input() == "spin":
    while True:
        pass
print("ok")
'''


def execute(lang, content, filename, **body):
    data = {
        'language': lang[0],
        'version': lang[1],
        'files': [{'name': filename, 'content': content}],
        **body,
    }
    req = urllib.request.Request(
        URL, json.dumps(data).encode(), {'content-type': 'application/json'}
    )
    try:
        with urllib.request.urlopen(req) as resp:
            return resp.status, json.load(resp)
    except urllib.error.HTTPError as e:
        body = e.read()
        return e.code, json.loads(body) if body else {}


failures = []


def check(name, ok, detail=''):
    print(f"{'PASS' if ok else 'FAIL'} {name}" + ('' if ok else f': {detail}'))
    if not ok:
        failures.append(name)


inputs = [str(i) for i in range(8)]
for lang, content, filename in [
    (PYTHON, ECHO_PY, 'main.py'),
    (CPP, ECHO_CPP, 'main.cpp'),
]:
    status, res = execute(lang, content, filename, stdins=inputs)
    outs = [r['stdout'].strip() for r in res.get('runs', [])]
    check(
        f'{lang[0]}: one run per stdin, in order',
        status == 200 and outs == inputs and 'run' not in res,
        res,
    )

    status, res = execute(lang, content, filename, stdin='solo')
    check(
        f'{lang[0]}: a single stdin returns run and no runs',
        status == 200
        and res['run']['stdout'].strip() == 'solo'
        and 'runs' not in res,
        res,
    )

for lang, content, filename in [
    (PYTHON, LEAK_PY, 'main.py'),
    (CPP, LEAK_CPP, 'main.cpp'),
]:
    status, res = execute(lang, content, filename, stdins=['', '', ''])
    outs = [r['stdout'].strip() for r in res.get('runs', [])]
    check(
        f'{lang[0]}: a file one run writes is not seen by the next',
        status == 200 and outs == ['clean'] * 3,
        outs or res,
    )

broken = 'int main( { return 0; }'
status, res = execute(CPP, broken, 'main.cpp', stdins=['1', '2'])
check(
    'c++: a compile failure returns the compile result and no runs',
    status == 200
    and res['compile']['code'] != 0
    and res.get('runs') == []
    and 'run' not in res,
    res,
)
status, res = execute(CPP, broken, 'main.cpp', stdin='1')
check(
    'c++: a single-stdin compile failure still copies compile into run',
    status == 200 and res['run'] == res['compile'] and res['compile']['code'] != 0,
    res,
)

status, res = execute(
    PYTHON, SPIN_PY, 'main.py', stdins=['spin', 'go'], run_cpu_time=1000
)
runs = res.get('runs', [])
check(
    'python: run limits apply to each run on its own',
    status == 200
    and len(runs) == 2
    and runs[0]['status'] == 'TO'
    and runs[1]['stdout'].strip() == 'ok',
    runs or res,
)

for name, body in [
    ('an empty stdins', {'stdins': []}),
    ('a non-string stdin in stdins', {'stdins': ['1', 2]}),
    ('both stdin and stdins', {'stdin': '1', 'stdins': ['1']}),
]:
    status, res = execute(PYTHON, ECHO_PY, 'main.py', **body)
    check(f'rejects {name}', status == 400, res)

for name, body in [
    (f'more than {MAX_STDINS} stdins', {'stdins': ['1'] * (MAX_STDINS + 1)}),
    (
        f'stdins over {STDINS_MAX_SIZE} bytes combined',
        {'stdins': ['x' * (STDINS_MAX_SIZE // 2 + 1)] * 2},
    ),
]:
    status, res = execute(PYTHON, ECHO_PY, 'main.py', **body)
    check(f'rejects {name}', status == 400, res)

status, res = execute(PYTHON, ECHO_PY, 'main.py', stdins=['1'] * MAX_STDINS)
check(f'accepts exactly {MAX_STDINS} stdins', status == 200, res)

status, res = execute(PYTHON, LOUD_PY, 'main.py', stdins=[''] * 40)
runs = res.get('runs', [])
printed = sum(len(r['stdout'].encode()) + len(r['stderr'].encode()) for r in runs)
check(
    f'the runs print at most {RUNS_OUTPUT_MAX_SIZE} bytes together, and the rest come back OL',
    status == 200
    and len(runs) == 40
    and printed <= RUNS_OUTPUT_MAX_SIZE
    and any(r['status'] == 'OL' for r in runs)
    and all(len(r['stdout']) == 190000 for r in runs if r['status'] != 'OL')
    and all('output' not in r for r in runs),
    [r['status'] for r in runs] or res,
)

if os.environ.get('BOX_WRAP') == '1':
    sleep = int(os.environ.get('BOX_WRAP_SLEEP', 180))
    jobs = 70
    inputs = [str(i) for i in range(16)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        long_run = pool.submit(
            execute,
            PYTHON,
            LONG_PY.replace('50', str(sleep)),
            'main.py',
            stdin='',
            run_timeout=(sleep + 20) * 1000,
        )
        time.sleep(2)
        start = time.time()
        echoes = list(
            pool.map(
                lambda _: execute(PYTHON, ECHO_PY, 'main.py', stdins=inputs),
                range(jobs),
            )
        )
        churn_seconds = time.time() - start
        long_status, long_res = long_run.result()
    bad = [
        (i, r)
        for i, r in enumerate(echoes)
        if r[0] != 200 or [run['stdout'].strip() for run in r[1]['runs']] != inputs
    ]
    print(
        f'     {jobs} jobs of {len(inputs)} stdins ({jobs * (len(inputs) + 1)} boxes) took {churn_seconds:.0f} s (the long run sleeps {sleep} s)'
    )
    check(
        'a long run keeps its box while box ids wrap around',
        long_status == 200
        and long_res['run']['stdout'].strip() == 'intact'
        and not bad,
        f'long run: {long_res.get("run", long_res)}; {len(bad)} bad jobs, first: {str(bad[:1])[:500]}',
    )

sys.exit(1 if failures else 0)
