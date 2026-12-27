"""Behaviour in a real terminal on macOS and Linux: python3 test/terminal.py <node> <dist/cli.js>

Each program runs once directly and once under ranyet, in a pseudo terminal, and must act the same.
"""
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time

NODE, CLI = sys.argv[1], os.path.abspath(sys.argv[2])
failures = []
CLOSE = object()
for name in [n for n in os.environ if n.startswith("GITHUB_")]:
    del os.environ[name]  # of the job that runs these checks


def repo(files):
    folder = tempfile.mkdtemp(prefix="ld-term-")
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.com"]
    subprocess.run(git + ["init", "-q"], cwd=folder, check=True)
    subprocess.run(git + ["commit", "-q", "--allow-empty", "-m", "x"], cwd=folder, check=True)
    for name, text in files.items():
        with open(os.path.join(folder, name), "w") as out:
            out.write(text)
    return folder


def session(folder, command, actions=(), wrap=True, limit=25):
    """Runs a command in its own terminal. Actions are (text to wait for, bytes to type or function to call)."""
    home = os.path.join(folder, ".home")
    os.makedirs(home, exist_ok=True)
    full = [NODE, CLI, "--no-browser"] + command if wrap else command
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(folder)
        os.environ["HOME"] = home
        os.execvp(full[0], full)
    output, waiting, end = b"", list(actions), time.time() + limit
    status, closed = None, False
    while time.time() < end:
        if closed:
            time.sleep(0.05)
        elif select.select([fd], [], [], 0.05)[0]:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            output += data
        if waiting and waiting[0][0].encode() in output:
            time.sleep(0.2)
            action = waiting.pop(0)[1]
            if action is CLOSE:
                closed = True
                os.close(fd)
            elif callable(action):
                action(pid, fd)
            else:
                os.write(fd, action)
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
            break
    else:
        os.kill(pid, signal.SIGKILL)
        # On macOS a program ends only after somebody has read the rest of what it wrote.
        while not os.waitpid(pid, os.WNOHANG)[0]:
            if not closed and select.select([fd], [], [], 0.05)[0]:
                try:
                    output += os.read(fd, 65536)
                except OSError:
                    pass
            time.sleep(0.01)
    try:
        while not closed and select.select([fd], [], [], 0.2)[0]:
            data = os.read(fd, 65536)
            if not data:  # the end on macOS, where Linux raises an error
                break
            output += data
    except OSError:
        pass
    if not closed:
        os.close(fd)
    exit_code = None if status is None else os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
    return output.decode("utf-8", "replace").replace("\r\n", "\n"), exit_code


def running(folder):
    """Processes that still work in this folder."""
    folder, found = os.path.realpath(folder), []
    if not os.path.isdir("/proc"):  # macOS
        rows = subprocess.run(["lsof", "-a", "-d", "cwd", "-F", "pn"], capture_output=True, text=True).stdout.split("\n")
        for row in rows:
            if row.startswith("p"):
                pid = row[1:]
            elif row.startswith("n") and os.path.realpath(row[1:]) == folder:
                found.append(pid)
        return found
    for pid in os.listdir("/proc"):
        try:
            if pid.isdigit() and os.path.realpath("/proc/%s/cwd" % pid) == folder:
                found.append(pid)
        except OSError:
            pass
    return found


def check(name, ok, detail=""):
    print(("ok    " if ok else "FAIL  ") + name + ("" if ok else "\n      " + str(detail)[:1500]), flush=True)
    if not ok:
        failures.append(name)


SERVER = """const s = require('http').createServer().listen(0, () => console.log('ready'))
process.on('SIGINT', () => { console.log('graceful SIGINT'); s.close(() => process.exit(5)) })
process.on('SIGTERM', () => { console.log('got SIGTERM'); process.exit(6) })
"""
folder = repo({
    "srv.cjs": SERVER, "stubborn.cjs": "process.on('SIGINT', () => console.log('no'))\nsetInterval(() => {}, 1000)\nconsole.log('ready')\n",
    "tty.cjs": "console.log(process.stdout.isTTY, process.stdin.isTTY, process.stdout.columns > 0, process.env.FORCE_COLOR)\n",
    "clean.py": "import time\ntry:\n    print('ready', flush=True)\n    time.sleep(20)\nexcept KeyboardInterrupt:\n    print('interrupted')\nfinally:\n    print('cleaned')\n",
    "ask.py": "name = input('name? ')\nopen('/dev/tty', 'w').write('hello ' + name + '\\n')\n",
    "bg.sh": "sleep 15 &\necho started\n",
    "kill.sh": "kill -9 $$\n",
})

plain, code = session(folder, [NODE, "srv.cjs"], [("ready", b"\x03")], wrap=False)
out, wrapped = session(folder, [NODE, "srv.cjs"], [("ready", b"\x03")])
check("Ctrl+C reaches the program once, at once, and its exit code is kept", out.count("graceful SIGINT") == 1 and not re.search(r"^(\^C)?got SIGTERM", out, re.M) and wrapped == code == 5, (code, wrapped, out))
check("the summary still appears after Ctrl+C", "changed lines" in out, out)

out, _ = session(folder, ["python3", "clean.py"], [("ready", b"\x03")])
check("Python cleans up after Ctrl+C", "interrupted" in out and "cleaned" in out, out)

begin = time.time()
out, _ = session(folder, [NODE, "stubborn.cjs"], [("ready", b"\x03"), ("no", b"\x03"), ("no\r\n^Cno", b"\x03")])
time.sleep(0.5)
check("three quick Ctrl+C stop a program that ignores them, and nothing stays behind", time.time() - begin < 12 and not running(folder), (time.time() - begin, running(folder), out))

plain, _ = session(folder, [NODE, "tty.cjs"], wrap=False)
out, _ = session(folder, [NODE, "tty.cjs"])
check("the program sees the same terminal", plain.strip() in out, (plain, out))

out, _ = session(folder, ["python3", "ask.py"], [("name?", b"Asha\n")])
check("prompts and /dev/tty work", "hello Asha" in out, out)

begin = time.time()
out, code = session(folder, ["bash", "bg.sh"])
check("a background process does not hold ranyet up", code == 0 and time.time() - begin < 8, (code, time.time() - begin))
subprocess.run(["pkill", "-f", "^sleep 15$"])

_, code = session(folder, ["bash", "kill.sh"])
check("a killed command returns 128 + signal", code == 137, code)

_, code = session(folder, [NODE, "srv.cjs"], [("ready", lambda pid, fd: os.kill(pid, signal.SIGTERM))])
time.sleep(0.5)
check("SIGTERM is passed on", code == 6 and not running(folder), (code, running(folder)))

session(folder, [NODE, "srv.cjs"], [("ready", CLOSE)], limit=6)
time.sleep(4)
check("closing the terminal stops the server", not running(folder), running(folder))

pipe = subprocess.run("%s %s --no-browser %s -e \"setInterval(() => console.log('x'), 50); setTimeout(() => process.exit(), 1500)\" 2>/dev/null | head -1" % (NODE, CLI, NODE), shell=True, cwd=folder, capture_output=True, text=True, timeout=30, env=dict(os.environ, HOME=os.path.join(folder, ".home")))
check("output that is cut off early causes no error", pipe.stdout == "x\n", (pipe.stdout, pipe.stderr))

mode = os.stat(os.path.join(folder, ".home", ".ranyet", "reports")).st_mode & 0o777
files = [os.stat(os.path.join(folder, ".home", ".ranyet", "reports", f)).st_mode & 0o777 for f in os.listdir(os.path.join(folder, ".home", ".ranyet", "reports"))]
check("only the user can read reports", mode == 0o700 and all(f == 0o600 for f in files), (oct(mode), [oct(f) for f in files]))

shutil.rmtree(folder, ignore_errors=True)
print("%d failed" % len(failures))
sys.exit(1 if failures else 0)
