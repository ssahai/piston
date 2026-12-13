"""
Description
    One execute request can carry several stdins. Piston compiles once, then runs
    the program once per stdin and returns `runs` in the same order.

    Each run starts from the post-compile files, so a file one run writes must not
    be visible to the next run. Run limits apply to each run on its own.

    Run against a live Piston that has python and gcc installed:
        PISTON_URL=http://127.0.0.1:2000 python3 multi_stdin.py
    It prints one line per check and exits non-zero if any check fails.
"""
import json
import os
import sys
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
        return e.code, json.load(e)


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

sys.exit(1 if failures else 0)
