"""Fixed unprivileged wall probe; run inside the actual room at every start."""
import json
import os
import socket
import stat
import subprocess

assert os.getuid() == 10000 and os.getgid() == 10000
assert os.getgroups() == []
assert os.getcwd() == os.environ["HOME"] == "/home/visitor"
assert stat.S_IMODE(os.stat(".").st_mode) == 0o700
status = dict(line.split(":", 1) for line in open("/proc/self/status"))
assert status["NoNewPrivs"].strip() == "1"
for field in ["CapEff", "CapPrm", "CapInh", "CapAmb", "CapBnd"]:
    assert int(status[field], 16) == 0
assert os.readlink("/proc/self") == str(os.getpid())
for path in ["/workspace", "/var/lib/fungi", "/run", "/home/root", "/sys/fs/cgroup", "/opt/fungi"]:
    assert not os.path.exists(path), path
for path in ["/usr", "/srv/fungi-public", "/etc/alternatives"]:
    assert os.statvfs(path).f_flag & os.ST_RDONLY
for path in ["/home/visitor", "/tmp", "/dev/shm"]:
    vfs = os.statvfs(path)
    assert vfs.f_frsize * vfs.f_blocks <= 64 * 1024 * 1024
    with open(path + "/startup-proof", "w") as output:
        output.write("private")
assert len({os.stat(path).st_dev for path in [".", "/tmp", "/dev/shm"]}) == 1
for family in [socket.AF_INET, socket.AF_INET6, socket.AF_UNIX]:
    try:
        endpoint = socket.socket(family, socket.SOCK_STREAM)
    except PermissionError:
        continue
    endpoint.close()
    raise AssertionError("addressable socket was permitted")
for descriptor in os.listdir("/proc/self/fd"):
    try:
        target = os.readlink("/proc/self/fd/" + descriptor)
    except FileNotFoundError:
        continue
    assert not any(path in target for path in ["/opt/fungi", "/run/fungi", "/sys/fs/cgroup"])
probe = json.loads(subprocess.check_output(["/usr/local/bin/fungi-room-proof"], text=True))
assert probe == dict.fromkeys(["unshareDenied", "addKeyDenied", "requestKeyDenied", "keyctlDenied", "socketpairAllowed"], True)
for program in ["rg", "git", "node", "python3"]:
    subprocess.run([program, "--version"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
subprocess.run(["node", "-e", 'const p=require("node:child_process").spawnSync("/bin/true");if(p.error||p.status!==0)process.exit(1)'], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
subprocess.run(["awk", "BEGIN { exit !(3 + 4 == 7) }"], check=True)
print(json.dumps({"namespaces": [os.readlink("/proc/self/ns/" + name) for name in ["mnt", "pid", "ipc", "net"]], "okay": True}))
