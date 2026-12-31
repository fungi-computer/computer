// Stack with the maintained workspace and namespace filters. Deny addressable
// sockets and persistent UID keyrings; anonymous socketpair remains local.
#include <seccomp.h>
#include <initializer_list>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <cerrno>

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ALLOW);
  if (filter == nullptr) return 1;
  int result = 0;
  for (int syscall : {SCMP_SYS(socket), SCMP_SYS(io_uring_setup), SCMP_SYS(io_uring_enter), SCMP_SYS(io_uring_register), SCMP_SYS(add_key), SCMP_SYS(request_key), SCMP_SYS(keyctl)}) {
    if (seccomp_rule_add_exact(filter, SCMP_ACT_ERRNO(EPERM), syscall, 0) < 0) result = 1;
  }
  int fd = result == 0 ? open(argv[1], O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0444) : -1;
  if (fd < 0 || seccomp_export_bpf(filter, fd) < 0) result = 1;
  if (fd >= 0) close(fd);
  seccomp_release(filter);
  return result;
}
