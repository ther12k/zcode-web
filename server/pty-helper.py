#!/usr/bin/env python3
"""ZWUI-105 PTY allocator for the per-project web shell.

Node has no built-in PTY and the server is zero-dependency (no node-pty
native build). This tiny helper owns the pseudo-terminal:

  stdin  (fd 0, pipe)  -> PTY master   (keystrokes from the browser)
  stdout (fd 1, pipe)  <- PTY master   (terminal output to the browser)
  fd 3   (pipe)        <- JSON lines   ({"resize":[cols,rows]} / {"kill":sig})

The shell runs in its own session with the PTY slave as controlling
terminal, so job control, Ctrl-C/Z, tty(1), and full-screen programs
behave like a desktop terminal. Exit status mirrors the shell's
(128+signal when killed). EOF on stdin hangs the shell up.
"""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_winsize(fd, cols, rows):
    cols = max(2, min(500, int(cols)))
    rows = max(2, min(300, int(rows)))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    cwd = sys.argv[1]
    shell = sys.argv[2]
    cols, rows = int(sys.argv[3]), int(sys.argv[4])

    master, slave = pty.openpty()
    set_winsize(slave, cols, rows)

    pid = os.fork()
    if pid == 0:
        # child: new session, slave becomes controlling terminal + stdio
        try:
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            os.dup2(slave, 0)
            os.dup2(slave, 1)
            os.dup2(slave, 2)
            for fd in (master, slave, 3):
                try:
                    os.close(fd)
                except OSError:
                    pass
            os.chdir(cwd)
            # interactive shell; argv[0] basename so rc files load normally
            os.execvpe(shell, [os.path.basename(shell), "-i"], os.environ)
        except Exception as exc:  # exec/chdir failure: say so on the tty
            try:
                os.write(2, f"zcode-web shell: cannot start {shell}: {exc}\r\n".encode())
            finally:
                os._exit(127)

    os.close(slave)
    os.set_blocking(master, False)
    os.set_blocking(0, False)
    os.set_blocking(3, False)

    control_buf = b""
    stdin_open = True
    status = None

    def reap(block=False):
        nonlocal status
        if status is not None:
            return True
        try:
            wpid, st = os.waitpid(pid, 0 if block else os.WNOHANG)
        except ChildProcessError:
            status = 0
            return True
        if wpid == 0:
            return False
        if os.WIFEXITED(st):
            status = os.WEXITSTATUS(st)
        elif os.WIFSIGNALED(st):
            status = 128 + os.WTERMSIG(st)
        else:
            status = 1
        return True

    while True:
        if reap():
            # drain whatever output is left, then finish
            try:
                while True:
                    data = os.read(master, 65536)
                    if not data:
                        break
                    os.write(1, data)
            except OSError:
                pass
            break
        fds = [master, 3] + ([0] if stdin_open else [])
        try:
            ready, _, _ = select.select(fds, [], [], 0.25)
        except (OSError, select.error):
            continue
        for fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if fd == master:
                if data:
                    # stdout is a pipe to Node; write fully
                    view = memoryview(data)
                    while view:
                        n = os.write(1, view)
                        view = view[n:]
            elif fd == 0:
                if data:
                    view = memoryview(data)
                    while view:
                        try:
                            n = os.write(master, view)
                        except BlockingIOError:
                            select.select([], [master], [], 1)
                            continue
                        view = view[n:]
                else:
                    stdin_open = False
                    try:
                        os.killpg(pid, signal.SIGHUP)
                    except OSError:
                        pass
            elif fd == 3:
                if not data:
                    continue
                control_buf += data
                while b"\n" in control_buf:
                    line, control_buf = control_buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if "resize" in msg:
                        c, r = msg["resize"]
                        set_winsize(master, c, r)
                        try:
                            os.killpg(pid, signal.SIGWINCH)
                        except OSError:
                            pass
                    if "kill" in msg:
                        sig = int(msg["kill"]) or signal.SIGTERM
                        try:
                            os.killpg(pid, sig)
                        except OSError:
                            pass

    sys.exit(status if status is not None else 1)


if __name__ == "__main__":
    main()
