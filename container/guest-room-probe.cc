// Run only as the conversation user. Invalid key arguments cannot create a key
// or invoke a request-key helper even if a filter is missing. EPERM, rather
// than the kernel's EFAULT/EOPNOTSUPP, proves interception before validation.
#include <cerrno>
#include <cstdio>
#include <sched.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

int main() {
  errno = 0;
  const bool unshare_denied = syscall(SYS_unshare, CLONE_NEWUSER) == -1 && errno == EPERM;
  errno = 0;
  const bool add_denied = syscall(SYS_add_key, nullptr, nullptr, nullptr, 0, 0) == -1 && errno == EPERM;
  errno = 0;
  const bool request_denied = syscall(SYS_request_key, nullptr, nullptr, nullptr, 0) == -1 && errno == EPERM;
  errno = 0;
  const bool keyctl_denied = syscall(SYS_keyctl, 99999, 0, 0, 0, 0) == -1 && errno == EPERM;
  int pair[2];
  const bool pair_allowed = socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) == 0;
  if (pair_allowed) { close(pair[0]); close(pair[1]); }
  std::printf("{\"unshareDenied\":%s,\"addKeyDenied\":%s,\"requestKeyDenied\":%s,\"keyctlDenied\":%s,\"socketpairAllowed\":%s}\n",
      unshare_denied ? "true" : "false", add_denied ? "true" : "false",
      request_denied ? "true" : "false", keyctl_denied ? "true" : "false",
      pair_allowed ? "true" : "false");
  return unshare_denied && add_denied && request_denied && keyctl_denied && pair_allowed ? 0 : 1;
}
