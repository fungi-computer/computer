# @fungi.computer/computer

## 0.34.4

### Patch Changes

- @fungi.computer/agar@0.69.4
  - @fungi.computer/knapsack@0.7.15
  - @fungi.computer/computer-contract@0.9.6
  - @fungi.computer/cordyceps@0.6.16

## 0.34.3

### Patch Changes

- Changes since 0.34.2:

  - fix(hub): explain failed Computer reads and Retry
  - fix(computer): keep owner controls available during saves
  - fix(computer): release stopped-runtime slots despite hung saves
  - fix(computer): preserve busy starts and in-flight saves
  - fix(computer): end unanswered Starts through the current owners
  - fix(computer): fence late probes and keep answering usage monotone
  - fix(computer): checkpoint host-confirmed restart and answering usage
  - fix(computer): end frozen guest waits and cancel waiting starts

- Updated dependencies
  - @fungi.computer/cordyceps@0.6.15

## 0.34.2

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.69.3
  - @fungi.computer/cairn@0.1.4
  - @fungi.computer/knapsack@0.7.14
  - @fungi.computer/computer-contract@0.9.5
  - @fungi.computer/cordyceps@0.6.14
  - @fungi.computer/watchdog@0.6.1
  - @fungi.computer/seam@0.3.4

## 0.34.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/seam@0.3.3
  - @fungi.computer/knapsack@0.7.13
  - @fungi.computer/computer-contract@0.9.4
  - @fungi.computer/cordyceps@0.6.13

## 0.34.0

### Minor Changes

- Changes since 0.33.4:

  - feat(computer): include ffmpeg and ffprobe in hosted images
  - fix(computer): pin SSH defaults to the image and preserve whitespace
  - fix(computer): preserve public image environment in SSH sessions

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.69.2
  - @fungi.computer/watchdog@0.6.0
  - @fungi.computer/knapsack@0.7.12
  - @fungi.computer/seam@0.3.2
  - @fungi.computer/computer-contract@0.9.3
  - @fungi.computer/cordyceps@0.6.12

## 0.33.4

### Patch Changes

- Changes since 0.33.3:

  - fix(computer): revert start-memory admission after staging queue stall

## 0.33.3

### Patch Changes

- Changes since 0.33.2:

  - fix(computer): bound pending boot memory without double counting
  - fix(computer): weigh queued boots by full memory size
  - fix(computer): checkpoint memory start admission

## 0.33.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.69.1
  - @fungi.computer/knapsack@0.7.11
  - @fungi.computer/computer-contract@0.9.2
  - @fungi.computer/cordyceps@0.6.11

## 0.33.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.69.0
  - @fungi.computer/knapsack@0.7.10
  - @fungi.computer/computer-contract@0.9.1
  - @fungi.computer/cordyceps@0.6.10

## 0.33.0

### Minor Changes

- Changes since 0.32.8:

  - fix(memory): refuse multiply linked shared-note files
  - feat(discord): share owner-authorized notes across channels

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.9.0
  - @fungi.computer/cordyceps@0.6.9

## 0.32.8

### Patch Changes

- Changes since 0.32.7:

  - fix(hub): stream clones with bounded live-authority checks

## 0.32.7

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.68.1
  - @fungi.computer/knapsack@0.7.9
  - @fungi.computer/computer-contract@0.8.8
  - @fungi.computer/cordyceps@0.6.8

## 0.32.6

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.68.0
  - @fungi.computer/knapsack@0.7.8
  - @fungi.computer/computer-contract@0.8.7
  - @fungi.computer/cordyceps@0.6.7

## 0.32.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.67.1
  - @fungi.computer/knapsack@0.7.7
  - @fungi.computer/computer-contract@0.8.6
  - @fungi.computer/cordyceps@0.6.6

## 0.32.4

### Patch Changes

- Changes since 0.32.3:

  - fix(computer): leave egress request framing to the HTTP client
  - fix(computer): preserve encoded egress request bodies

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.67.0
  - @fungi.computer/watchdog@0.5.3
  - @fungi.computer/knapsack@0.7.6
  - @fungi.computer/computer-contract@0.8.5
  - @fungi.computer/seam@0.3.1
  - @fungi.computer/cordyceps@0.6.5

## 0.32.3

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.66.0
  - @fungi.computer/computer-contract@0.8.4
  - @fungi.computer/knapsack@0.7.5
  - @fungi.computer/cordyceps@0.6.4

## 0.32.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.65.0
  - @fungi.computer/knapsack@0.7.4
  - @fungi.computer/computer-contract@0.8.3
  - @fungi.computer/cordyceps@0.6.3

## 0.32.1

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.64.1
  - @fungi.computer/cordyceps@0.6.2
  - @fungi.computer/knapsack@0.7.3
  - @fungi.computer/computer-contract@0.8.2

## 0.32.0

### Minor Changes

- Changes since 0.31.0:

  - fix(computer): keep optional public data off release and start gates
  - feat(computer): deliver bounded read-only public sources
  - fix(hub): restore granted Git in ordinary Agent commands

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.64.0
  - @fungi.computer/cordyceps@0.6.1
  - @fungi.computer/knapsack@0.7.2
  - @fungi.computer/computer-contract@0.8.1

## 0.31.0

### Minor Changes

- Changes since 0.30.7:

  - fix(computer): report guest failures through typed outcomes
  - fix(computer): scope room mounts to their root supervisor
  - fix(inkcap): stream saved-file downloads through the browser
  - fix(computer): fence queued cleanup from a reused room slot
  - fix(computer): keep guest rooms in memory and isolate failures
  - feat(computer): start the guest supervisor through real init
  - fix(computer): make the packaged wall probe traversable
  - feat(guest-room): checkpoint transport and lifecycle adapters
  - fix(computer): bound and recover root conversation records
  - fix(computer): contain denied and failed command starts
  - fix(computer): stack namespace walls and deny shared keys
  - feat(computer): checkpoint the red root supervisor

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.63.0
  - @fungi.computer/computer-contract@0.8.0
  - @fungi.computer/cordyceps@0.6.0
  - @fungi.computer/knapsack@0.7.1

## 0.30.7

### Patch Changes

- Updated dependencies
  - @fungi.computer/knapsack@0.7.0
  - @fungi.computer/computer-contract@0.7.26

## 0.30.6

### Patch Changes

- @fungi.computer/agar@0.62.1
  - @fungi.computer/knapsack@0.6.32
  - @fungi.computer/computer-contract@0.7.25

## 0.30.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.62.0
  - @fungi.computer/knapsack@0.6.31
  - @fungi.computer/computer-contract@0.7.24

## 0.30.4

### Patch Changes

- Changes since 0.30.3:

  - fix(prints): close refused reads, never reuse an ended pull, and offer Retry
    on a saved picture
  - fix(sites): say what happened when files go or time runs out mid-publish
  - fix(sites): refuse a publication whose files moved or may be unsaved
  - fix(prints): keep saved copies out of saveable reads and limit only the
    Computer's answer
  - fix(prints): end reads in time and leave ordinary reads as they were
  - fix(prints): let only showing reads take an early saved copy

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.61.2
  - @fungi.computer/computer-contract@0.7.23
  - @fungi.computer/seam@0.3.0
  - @fungi.computer/knapsack@0.6.30

## 0.30.3

### Patch Changes

- Changes since 0.30.2:

  - fix(computer): keep the unsaved-file note for a command someone reads
  - fix(sites): refuse to publish after a Computer ended without saving
  - fix(shed): say only what is true about a file that cannot be saved
  - fix(shed): say when a file cannot be saved, before it is lost
  - fix(sites): keep publication's proof out of the public Computer contract
  - fix(sites): repair reviewed faults in current-file publication checks
  - fix(sites): require current source files before publication

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.61.1
  - @fungi.computer/computer-contract@0.7.22
  - @fungi.computer/cordyceps@0.5.8
  - @fungi.computer/knapsack@0.6.29

## 0.30.2

### Patch Changes

- Changes since 0.30.1:

  - fix(computer): keep a folder's own edit when both sides change a file at
    once

## 0.30.1

### Patch Changes

- @fungi.computer/knapsack@0.6.28
  - @fungi.computer/computer-contract@0.7.21

## 0.30.0

### Minor Changes

- Changes since 0.29.19:

  - fix(computer): wait for a pull that still moves before a create, and give up
    a quiet one
  - fix(computer): keep an arrived upload droppable and uncount it as it is read
  - fix(computer): wait for a hosted runtime that walks its folder after a
    command
  - fix(computer): give up a guest pull that never finishes before a create
  - fix(chat): name the upload holder types and settle the reload test's lint
  - fix(computer): drop the slowest upload of the largest holder when memory is
    full
  - fix(computer): keep the size limit behind the wait promised to an apply
  - fix(chat): hide only file lines that name a real Computer
  - fix(computer): bound the memory arriving uploads hold in one isolate
  - fix(computer): begin no idle pass before a held guest reading can be judged
  - fix(computer): allow for vmd's sample lag and stop deferring an idle stop
    for ever
  - fix(computer): keep a Computer up when work begins during its idle save
  - fix(computer): hold commands, save twice and bill no save when a long save
    ends a runtime
  - fix(computer): tell the compiler what a background stop ended
  - fix(computer): run a stop's save beside the alarm that asked for it
  - fix(computer): type the folder restore
  - fix(computer): keep writes made here when a pull follows an unanswered push
  - fix(computer): keep a forced stop saving and end every sync that goes quiet
  - fix(computer): receive a sent file before taking the file lane
  - fix(computer): never lose a write made while a computer is restoring
  - fix(computer): let the timer alone end a save that nothing moved
  - fix(computer): drop a read's restore wait once its sync ends
  - fix(computer): keep a large workspace readable while its computer wakes
  - feat(chat): attach ordinary files and save them on the Agent's Computer

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.61.0
  - @fungi.computer/computer-contract@0.7.20
  - @fungi.computer/knapsack@0.6.27

## 0.29.19

### Patch Changes

- Changes since 0.29.18:

  - fix: keep the send refusal true for a blocked address
  - fix: tell agents why a computer request was refused and how to read links
  - fix(computer): keep no part of a pass in a process log line cut near its
    limit
  - fix(hub): bound what parallel Workflow pushes hold
  - fix(hub): close the gaps in Workflow pushes to Bonsai

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.60.0
  - @fungi.computer/knapsack@0.6.26
  - @fungi.computer/computer-contract@0.7.19

## 0.29.18

### Patch Changes

- Changes since 0.29.17:

  - fix(computer): say a removed service's copy may still run, with a closed
    reason
  - fix(computer): answer a service removal whose stop failed

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.59.5
  - @fungi.computer/computer-contract@0.7.18
  - @fungi.computer/knapsack@0.6.25

## 0.29.17

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.59.4
  - @fungi.computer/knapsack@0.6.24
  - @fungi.computer/computer-contract@0.7.17

## 0.29.16

### Patch Changes

- @fungi.computer/agar@0.59.3
  - @fungi.computer/knapsack@0.6.23
  - @fungi.computer/computer-contract@0.7.16

## 0.29.15

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.59.2
  - @fungi.computer/knapsack@0.6.22
  - @fungi.computer/computer-contract@0.7.15

## 0.29.14

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.59.1
  - @fungi.computer/knapsack@0.6.21
  - @fungi.computer/seam@0.2.37
  - @fungi.computer/computer-contract@0.7.14

## 0.29.13

### Patch Changes

- @fungi.computer/seam@0.2.36

## 0.29.12

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.59.0
  - @fungi.computer/knapsack@0.6.20
  - @fungi.computer/computer-contract@0.7.13

## 0.29.11

### Patch Changes

- Changes since 0.29.10:

  - fix(computer): accept the host key line a vm host really sends

## 0.29.10

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.58.0
  - @fungi.computer/knapsack@0.6.19
  - @fungi.computer/computer-contract@0.7.12

## 0.29.9

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.5.2
  - @fungi.computer/agar@0.57.2
  - @fungi.computer/seam@0.2.35
  - @fungi.computer/knapsack@0.6.18
  - @fungi.computer/computer-contract@0.7.11

## 0.29.8

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.57.1
  - @fungi.computer/knapsack@0.6.17
  - @fungi.computer/computer-contract@0.7.10

## 0.29.7

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.57.0
  - @fungi.computer/knapsack@0.6.16
  - @fungi.computer/computer-contract@0.7.9

## 0.29.6

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.56.0
  - @fungi.computer/knapsack@0.6.15
  - @fungi.computer/computer-contract@0.7.8

## 0.29.5

### Patch Changes

- Changes since 0.29.4:

  - fix(computer): clone a public repository by the address people copy
  - fix(computer): clone a public repository by the address people copy
  - fix(hub): show the credit that is enough to start a Computer that owes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.55.0
  - @fungi.computer/knapsack@0.6.14
  - @fungi.computer/computer-contract@0.7.7

## 0.29.4

### Patch Changes

- @fungi.computer/agar@0.54.2
  - @fungi.computer/knapsack@0.6.13
  - @fungi.computer/computer-contract@0.7.6

## 0.29.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.54.1
  - @fungi.computer/knapsack@0.6.12
  - @fungi.computer/computer-contract@0.7.5

## 0.29.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.54.0
  - @fungi.computer/knapsack@0.6.11
  - @fungi.computer/computer-contract@0.7.4

## 0.29.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.53.0
  - @fungi.computer/knapsack@0.6.10
  - @fungi.computer/computer-contract@0.7.3

## 0.29.0

### Minor Changes

- Changes since 0.28.0:

  - fix(hub): tell us about a VM left behind after a delete has failed once
  - fix(oyster): close an open terminal when its owner loses access
  - fix(computer): count a command that just ended as work while a terminal is
    open
  - feat(hub): let paying teams go first when the server is full
  - fix(hub): finish every Computer delete and say why one is stuck
  - fix(hub): keep a computer running while its usage is unrecorded
  - fix(computer): start the memory stop reason as the rest of its sentence
  - fix(computer): say a kill at the VM's own limit is our fault
  - fix(hub): stop waiting on a silent service and say which one
  - fix(computer): say Computers are unavailable on a host that cannot run them
  - fix(computer): say whose memory limit ended a Computer and alert on the
    kills
  - fix(computer): cap the VMs' memory on the box and name an out-of-memory kill
  - fix(computer): write nothing when an alarm finds no pending copy
  - fix(computer-vm): give a running computer the renewed https certificate
  - fix(hub): name an unread credit balance and an unreachable computer server
  - fix(computer): read the pending copy with optional chaining
  - fix(computer): let a Computer be deleted when a host it once used is gone
  - fix(computer): let neither the runtime watch nor the copy retry starve the
    other
  - fix(computer): wake a failed file copy's retry with the object's alarm
  - fix(mycelium): keep failure words and keys out of operator logs
  - fix(computer): retry a failed file copy and say when it cannot be done
  - fix(computer): write the paused start's answer type out in the open
  - fix(computer): keep each App's shell its own and say how to free a full
    Computer
  - fix(computer): finish or undo a delete that meets a start
  - fix(computer): say a job kept running only when one is
  - fix(computer): keep a shell and its job until the Computer stops
  - fix(computer): send a start let through a pause down the ordinary path
  - fix(computer): say that Computers are paused when a Restart is refused
  - fix(computer): keep Computers and the waiting line through a pause on starts
  - fix(computer): log whose files were left unsaved
  - fix(hub): keep a start in line while the server has no disk room for it
  - fix(computer): let a running Computer save and stop while starts are paused
  - fix(computer): let go and rust downloads through the network gate
  - fix(computer): fix the README entrypoint list and link

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.52.0
  - @fungi.computer/cairn@0.1.3
  - @fungi.computer/computer-contract@0.7.2
  - @fungi.computer/cordyceps@0.5.7
  - @fungi.computer/knapsack@0.6.9
  - @fungi.computer/seam@0.2.34
  - @fungi.computer/watchdog@0.5.1

## 0.28.0

### Minor Changes

- Changes since 0.27.0:

  - fix(deps): update undici, the MCP server, Wrangler, semver and smol-toml
  - fix(hub): end a deleted team's computers without saving them
  - feat(hub): say why an attached folder is not being saved
  - fix(hub): save a suspended team's computers before they end

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.51.0
  - @fungi.computer/knapsack@0.6.8
  - @fungi.computer/watchdog@0.5.0
  - @fungi.computer/seam@0.2.33
  - @fungi.computer/computer-contract@0.7.1

## 0.27.0

### Minor Changes

- Changes since 0.26.8:

  - fix(computer): count only the running Computer's own usage as unpaid
  - fix(computer): notice a Computer whose files cannot be saved
  - fix(oyster): say at start when a host has no machine for its computers
  - fix(computer): shrink a large picture for the agent instead of refusing it
  - fix(computer): say that a full disk may keep files from being saved
  - fix(computer): end a silent connection when its machine dials again
  - fix(hub): show an Agent's new files in Inkcap without Refresh
  - fix(computer): save an attached folder while no command runs
  - fix(computer): stop restarting a Computer after 23 hours
  - fix(computer): let a paid computer run past 24 hours
  - fix(computer): never refuse a command for the operation record's size
  - fix(computer): keep open files and list what only the disk misses
  - feat(hub): let credit decide how many Computers run
  - fix(exec): let waiting App and Agent code hold a ticket, not its bytes
  - fix(computer): forget an unanswered stop once the computer saves or runs
  - fix(computer): claim a lost host only for a virtual machine
  - fix(computer): never bill the hours a VM host was down
  - fix(computer): never call a vanished runtime saved
  - fix(computer): accept a repeated save whose reply was lost
  - fix(sites): publish a build folder .gitignore hides and name a refused file
  - fix(computer): save edited text files up to 4 MB
  - fix(computer): say that a stopped Computer crashed before it is started
  - fix(hub): end a shared print with its file and spend invites at sign-up
  - fix(computer): end an old question about lost files once all is saved
  - fix(computer): ask before every file an owner's stop would lose
  - fix(computer): never report a failed save as saved
  - fix(computer): keep the given-up reason private to its module
  - fix(computer): check that a Computer can be saved before an update stops any
  - fix(computer): name the files a stop or restart would lose
  - fix(computer): run waiting planned stops one at a time
  - fix(computer): save a Computer's files before every planned stop
  - fix(computer): isolate timed-out saves from shared sync
  - fix(computer): cancel timed-out workspace synchronization

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.50.0
  - @fungi.computer/computer-contract@0.7.0
  - @fungi.computer/cordyceps@0.5.6
  - @fungi.computer/knapsack@0.6.7
  - @fungi.computer/watchdog@0.4.5
  - @fungi.computer/seam@0.2.32

## 0.26.8

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.49.6
  - @fungi.computer/knapsack@0.6.6
  - @fungi.computer/computer-contract@0.6.71

## 0.26.7

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/cordyceps@0.5.5
  - @fungi.computer/watchdog@0.4.4
  - @fungi.computer/agar@0.49.5
  - @fungi.computer/seam@0.2.31
  - @fungi.computer/knapsack@0.6.5
  - @fungi.computer/computer-contract@0.6.70

## 0.26.6

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.49.4
  - @fungi.computer/knapsack@0.6.4
  - @fungi.computer/seam@0.2.30
  - @fungi.computer/computer-contract@0.6.69

## 0.26.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.49.3
  - @fungi.computer/knapsack@0.6.3
  - @fungi.computer/seam@0.2.29
  - @fungi.computer/computer-contract@0.6.68

## 0.26.4

### Patch Changes

- Changes since 0.26.3:

  - fix(computer): say when a read returned the last saved copy
  - fix(computer): read saved files while the runtime cannot be asked
  - fix(apps): recover computer setup and failed window opens
  - fix(hub): carry computer runtime facts into apps

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.49.2
  - @fungi.computer/knapsack@0.6.2
  - @fungi.computer/computer-contract@0.6.67

## 0.26.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.49.1
  - @fungi.computer/knapsack@0.6.1
  - @fungi.computer/seam@0.2.28
  - @fungi.computer/computer-contract@0.6.66

## 0.26.2

### Patch Changes

- Changes since 0.26.1:

  - fix(computer): save a bumped computer the way stop does
  - fix(computer): save files before a bump stops a computer

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.49.0
  - @fungi.computer/knapsack@0.6.0
  - @fungi.computer/computer-contract@0.6.65

## 0.26.1

### Patch Changes

- Changes since 0.26.0:

  - fix(computer): require confirmed restart to discard startup writes
  - fix(computer): record safe stops and retain sdk failure causes
  - fix(computer): describe plain recovery states in the generated api
  - fix(computer): keep recovery details optional in the published api
  - fix(computer): honor the reviewed crash recovery lifecycle
  - fix(computer): keep recovery facts host neutral
  - fix(computer): restore wake after an exited runtime

- Updated dependencies
  - @fungi.computer/agar@0.48.1

## 0.26.0

### Minor Changes

- Changes since 0.25.26:

  - fix(computer): make checkpoint cleanup explicit
  - fix(computer): bound restart saves and hold guest writes
  - fix(computer): require flush proof only for teardown saves
  - fix(computer)!: require a verified save before container teardown
  - fix(computer): save workspace before owner restart

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.48.0
  - @fungi.computer/cordyceps@0.5.4
  - @fungi.computer/knapsack@0.5.1
  - @fungi.computer/computer-contract@0.6.64

## 0.25.26

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.47.0
  - @fungi.computer/knapsack@0.5.0
  - @fungi.computer/computer-contract@0.6.63

## 0.25.25

### Patch Changes

- @fungi.computer/agar@0.46.9
  - @fungi.computer/knapsack@0.4.82
  - @fungi.computer/computer-contract@0.6.62

## 0.25.24

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.46.8

## 0.25.23

### Patch Changes

- Updated dependencies
  - @fungi.computer/knapsack@0.4.81
  - @fungi.computer/computer-contract@0.6.61
  - @fungi.computer/agar@0.46.7

## 0.25.22

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.46.6

## 0.25.21

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.46.5

## 0.25.20

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.46.4
  - @fungi.computer/watchdog@0.4.3
  - @fungi.computer/seam@0.2.27
  - @fungi.computer/knapsack@0.4.79
  - @fungi.computer/computer-contract@0.6.59

## 0.25.19

### Patch Changes

- Changes since 0.25.18:

  - fix(tooling): pack each package once for every stranger proof

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.46.3
  - @fungi.computer/cairn@0.1.2
  - @fungi.computer/computer-contract@0.6.58
  - @fungi.computer/cordyceps@0.5.3
  - @fungi.computer/knapsack@0.4.78
  - @fungi.computer/seam@0.2.26
  - @fungi.computer/watchdog@0.4.2

## 0.25.18

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.46.2

## 0.25.17

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.4.1
  - @fungi.computer/agar@0.46.1
  - @fungi.computer/seam@0.2.25
  - @fungi.computer/knapsack@0.4.77
  - @fungi.computer/computer-contract@0.6.57

## 0.25.16

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.46.0

## 0.25.15

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.45.15
  - @fungi.computer/watchdog@0.4.0
  - @fungi.computer/seam@0.2.24
  - @fungi.computer/knapsack@0.4.76
  - @fungi.computer/computer-contract@0.6.56

## 0.25.14

### Patch Changes

- @fungi.computer/knapsack@0.4.75
  - @fungi.computer/computer-contract@0.6.55

## 0.25.13

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.14

## 0.25.12

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.13

## 0.25.11

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.12

## 0.25.10

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.45.11
  - @fungi.computer/watchdog@0.2.9
  - @fungi.computer/seam@0.2.23
  - @fungi.computer/knapsack@0.4.74
  - @fungi.computer/computer-contract@0.6.54

## 0.25.9

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.10

## 0.25.8

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.45.9
  - @fungi.computer/watchdog@0.2.8
  - @fungi.computer/seam@0.2.22
  - @fungi.computer/knapsack@0.4.73
  - @fungi.computer/computer-contract@0.6.53

## 0.25.7

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.8

## 0.25.6

### Patch Changes

- Changes since 0.25.5:

  - fix(repository): separate self-signals and guard indirect process launches
  - fix(repository): route process signals through validated owners
  - fix(repository): require checked targets for shell signals

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.45.7
  - @fungi.computer/cordyceps@0.5.2

## 0.25.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.6

## 0.25.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.5

## 0.25.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.7
  - @fungi.computer/seam@0.2.21
  - @fungi.computer/agar@0.45.4
  - @fungi.computer/knapsack@0.4.72
  - @fungi.computer/computer-contract@0.6.52

## 0.25.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.6
  - @fungi.computer/seam@0.2.20
  - @fungi.computer/agar@0.45.3
  - @fungi.computer/knapsack@0.4.71
  - @fungi.computer/computer-contract@0.6.51

## 0.25.1

### Patch Changes

- @fungi.computer/knapsack@0.4.70
  - @fungi.computer/computer-contract@0.6.50

## 0.25.0

### Minor Changes

- Changes since 0.24.48:

  - fix(repository): mark stranger required for braid, computer and veil
  - feat(repository): prove the seven remaining public packages with the
    stranger pack check
  - fix(computer): bound and recover unresolved slot attempts
  - fix(repository): hash the process group helper for six test tasks and brace
    helper test arrows
  - fix(computer): release both possible slot tokens after a lost reply
  - fix(computer): retain open meter tokens until slot confirmation
  - fix(computer): persist slot identity before calling the Team
  - fix(repository): close the group-kill rule's bypasses and pin its owners by
    exact path
  - fix(computer): fence Team slot releases by reservation
  - fix(repository): let the owned session signal and the Computer test kill by
    integer pid
  - fix(computer): retain the team slot and require a stalled runtime for
    restart
  - fix(packages): list the packed files that drifted from the stranger
    inventories
  - fix(hub): let owners restart unresponsive computers
  - fix(computer): verify refused health updates and keep the process schema
    stable
  - fix(computer): preserve running guests and process history across upgrades
  - fix(computer): delete, sync and save without losing linked or newer files
  - fix(computer): name why a save was refused
  - fix(computer): retry cold launches and preserve restart identity
  - fix(repository): signal process groups in packages and apps only through
    guarded helpers
  - fix(computer): delete folders whole and create files without replacing
  - fix(oyster): serve git changes through shared computer owner

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.45.2
  - @fungi.computer/computer-contract@0.6.49
  - @fungi.computer/cordyceps@0.5.1
  - @fungi.computer/knapsack@0.4.69
  - @fungi.computer/seam@0.2.19
  - @fungi.computer/watchdog@0.2.5

## 0.24.48

### Patch Changes

- Changes since 0.24.47:

  - fix(computer): let a second services command outwait a slow stop

- @fungi.computer/knapsack@0.4.68
  - @fungi.computer/computer-contract@0.6.48

## 0.24.47

### Patch Changes

- Changes since 0.24.46:

  - fix(computer): give a stopped service ten seconds and end its logger
  - fix(computer): stop a service whatever its command does with a stop

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.45.1
  - @fungi.computer/computer-contract@0.6.47

## 0.24.46

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.45.0
  - @fungi.computer/knapsack@0.4.67
  - @fungi.computer/computer-contract@0.6.46

## 0.24.45

### Patch Changes

- Changes since 0.24.44:

  - fix(computer): let a stop proceed when the host cannot report guest activity
  - fix(computer): bill guest work on every stop and exit path
  - fix(computer): bill the time guest work keeps a VM awake

- Updated dependencies
  - @fungi.computer/agar@0.44.4

## 0.24.44

### Patch Changes

- Changes since 0.24.43:

  - fix(computer): count guest CPU work, not guest network bytes, as VM activity

- Updated dependencies
  - @fungi.computer/watchdog@0.2.4
  - @fungi.computer/knapsack@0.4.66
  - @fungi.computer/agar@0.44.3
  - @fungi.computer/computer-contract@0.6.45
  - @fungi.computer/seam@0.2.18

## 0.24.43

### Patch Changes

- @fungi.computer/knapsack@0.4.65
  - @fungi.computer/computer-contract@0.6.44

## 0.24.42

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.44.2

## 0.24.41

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.3
  - @fungi.computer/agar@0.44.1
  - @fungi.computer/seam@0.2.17
  - @fungi.computer/knapsack@0.4.64
  - @fungi.computer/computer-contract@0.6.43

## 0.24.40

### Patch Changes

- Changes since 0.24.39:

  - fix(media): refuse invalid compositions before retention
  - fix(watchdog): share durable alarm ownership

- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.44.0
  - @fungi.computer/watchdog@0.2.2
  - @fungi.computer/knapsack@0.4.63
  - @fungi.computer/seam@0.2.16
  - @fungi.computer/computer-contract@0.6.42

## 0.24.39

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.43.8

## 0.24.38

### Patch Changes

- @fungi.computer/agar@0.43.7
  - @fungi.computer/knapsack@0.4.62
  - @fungi.computer/computer-contract@0.6.41

## 0.24.37

### Patch Changes

- Changes since 0.24.36:

  - fix(tooling): align nightly proofs with current behavior

## 0.24.36

### Patch Changes

- @fungi.computer/agar@0.43.6
  - @fungi.computer/knapsack@0.4.61
  - @fungi.computer/computer-contract@0.6.40

## 0.24.35

### Patch Changes

- Changes since 0.24.34:

  - fix(computer): isolate caller replay and explain terminal refusals

- Updated dependencies
  - @fungi.computer/agar@0.43.5

## 0.24.34

### Patch Changes

- @fungi.computer/agar@0.43.4

## 0.24.33

### Patch Changes

- @fungi.computer/agar@0.43.3

## 0.24.32

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.43.2

## 0.24.31

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.43.1
  - @fungi.computer/seam@0.2.15

## 0.24.30

### Patch Changes

- Changes since 0.24.29:

  - fix(apps): admit native fork pushes and activate selected forks

## 0.24.29

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.43.0
  - @fungi.computer/knapsack@0.4.60
  - @fungi.computer/computer-contract@0.6.39

## 0.24.28

### Patch Changes

- @fungi.computer/agar@0.42.1
  - @fungi.computer/knapsack@0.4.59
  - @fungi.computer/computer-contract@0.6.38

## 0.24.27

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.42.0

## 0.24.26

### Patch Changes

- Changes since 0.24.25:

  - fix(hub): explain computer and team failures and tidy settings on phones

## 0.24.25

### Patch Changes

- @fungi.computer/agar@0.41.3
  - @fungi.computer/knapsack@0.4.58
  - @fungi.computer/computer-contract@0.6.37

## 0.24.24

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.41.2

## 0.24.23

### Patch Changes

- @fungi.computer/agar@0.41.1
  - @fungi.computer/knapsack@0.4.57
  - @fungi.computer/computer-contract@0.6.36

## 0.24.22

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.41.0

## 0.24.21

### Patch Changes

- @fungi.computer/knapsack@0.4.56
  - @fungi.computer/computer-contract@0.6.35

## 0.24.20

### Patch Changes

- Changes since 0.24.19:

  - fix(computer): copy the forage dependency seed with explicit modes

## 0.24.19

### Patch Changes

- Changes since 0.24.18:

  - fix(computer): keep a running VM's idle watch armed across restarts and
    failed passes

## 0.24.18

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.40.5

## 0.24.17

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.1
  - @fungi.computer/seam@0.2.14
  - @fungi.computer/agar@0.40.4
  - @fungi.computer/knapsack@0.4.55
  - @fungi.computer/computer-contract@0.6.34

## 0.24.16

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.40.3

## 0.24.15

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.40.2
  - @fungi.computer/knapsack@0.4.54
  - @fungi.computer/computer-contract@0.6.33

## 0.24.14

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.40.1

## 0.24.13

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.40.0
  - @fungi.computer/knapsack@0.4.53
  - @fungi.computer/computer-contract@0.6.32

## 0.24.12

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.6.31

## 0.24.11

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.39.0

## 0.24.10

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.38.4

## 0.24.9

### Patch Changes

- @fungi.computer/knapsack@0.4.52
  - @fungi.computer/computer-contract@0.6.30

## 0.24.8

### Patch Changes

- @fungi.computer/agar@0.38.3

## 0.24.7

### Patch Changes

- @fungi.computer/agar@0.38.2
  - @fungi.computer/knapsack@0.4.51
  - @fungi.computer/computer-contract@0.6.29

## 0.24.6

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.38.1

## 0.24.5

### Patch Changes

- Changes since 0.24.4:

  - fix(hub): decide Stop's unavailable answer from a status, and tighten the
    terminal save test
  - fix(computer): braces on the terminal save callback
  - fix(hub): keep service stop's 503 and drop the unreachable stop_exhausted
  - fix(computer): save a rebuilt terminal with the ledger's runtime identity
  - fix(computer): bound saves before enforcement stops
  - fix(computer): save terminal edits on close and before stops
  - fix(computer): align stop contracts with integration

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/agar@0.38.0
  - @fungi.computer/cordyceps@0.5.0
  - @fungi.computer/watchdog@0.2.0
  - @fungi.computer/seam@0.2.13
  - @fungi.computer/knapsack@0.4.50
  - @fungi.computer/computer-contract@0.6.28

## 0.24.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.9
  - @fungi.computer/seam@0.2.12
  - @fungi.computer/agar@0.37.1
  - @fungi.computer/knapsack@0.4.49
  - @fungi.computer/computer-contract@0.6.27

## 0.24.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.6.26

## 0.24.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.37.0

## 0.24.1

### Patch Changes

- Changes since 0.24.0:

  - fix(shed): gate New Computer as its own App permission

- Updated dependencies
  - @fungi.computer/agar@0.36.0
  - @fungi.computer/knapsack@0.4.48
  - @fungi.computer/computer-contract@0.6.25

## 0.24.0

### Minor Changes

- Changes since 0.23.0:

  - feat(shed): read Computer facts and usage through both hosts

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.35.0

## 0.23.0

### Minor Changes

- Changes since 0.22.3:

  - feat(computer): report runtime stops through durable lifecycle jobs

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.8
  - @fungi.computer/seam@0.2.11
  - @fungi.computer/agar@0.34.2
  - @fungi.computer/knapsack@0.4.47
  - @fungi.computer/computer-contract@0.6.24

## 0.22.3

### Patch Changes

- @fungi.computer/agar@0.34.1

## 0.22.2

### Patch Changes

- @fungi.computer/seam@0.2.10

## 0.22.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.34.0

## 0.22.0

### Minor Changes

- Changes since 0.21.0:

  - fix(computer): preserve ordinary sleep in the public json contract
  - fix(computer): preserve json stop causes through queued starts
  - feat(computer): stop the largest scratch writer under pool pressure

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.33.0
  - @fungi.computer/knapsack@0.4.46
  - @fungi.computer/computer-contract@0.6.23

## 0.21.0

### Minor Changes

- Changes since 0.20.4:

  - fix(computer): bind vault references to the executing team key
  - fix(computer): stop validation at the initial file count limit
  - fix(computer): validate setup admission from its durable fence
  - feat(computer): initialize environment files and setup on creation

## 0.20.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.32.0
  - @fungi.computer/knapsack@0.4.45
  - @fungi.computer/computer-contract@0.6.22

## 0.20.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/agar@0.31.3

## 0.20.2

### Patch Changes

- @fungi.computer/agar@0.31.2
  - @fungi.computer/knapsack@0.4.44
  - @fungi.computer/computer-contract@0.6.21

## 0.20.1

### Patch Changes

- @fungi.computer/agar@0.31.1
  - @fungi.computer/knapsack@0.4.43
  - @fungi.computer/computer-contract@0.6.20

## 0.20.0

### Minor Changes

- Changes since 0.19.3:

  - feat(oyster): issue private preview tickets to computer keys

## 0.19.3

### Patch Changes

- Changes since 0.19.2:

  - fix(computers): own the idle-sleep window in agar so Tourtois needs no
    Computer dependency
  - fix(computers): say the idle sleep window from its one constant everywhere

- Updated dependencies
  - @fungi.computer/agar@0.31.0
  - @fungi.computer/knapsack@0.4.42
  - @fungi.computer/computer-contract@0.6.19

## 0.19.2

### Patch Changes

- @fungi.computer/knapsack@0.4.41
  - @fungi.computer/computer-contract@0.6.18

## 0.19.1

### Patch Changes

- @fungi.computer/knapsack@0.4.40
  - @fungi.computer/computer-contract@0.6.17

## 0.19.0

### Minor Changes

- Changes since 0.18.17:

  - fix(computer): give the terminal its own response hook instead of an option
  - fix(computer): drop an unused parameter from the base response hook
  - fix(computer): keep the platform backstop at an hour and count only terminal
    sockets as attached
  - fix(computer): count open terminals, trust no stale process rows and shout
    when saves keep failing
  - feat(computer): save files and stop an idle Computer after ten minutes

## 0.18.17

### Patch Changes

- @fungi.computer/knapsack@0.4.39
  - @fungi.computer/computer-contract@0.6.16

## 0.18.16

### Patch Changes

- @fungi.computer/knapsack@0.4.38
  - @fungi.computer/computer-contract@0.6.15

## 0.18.15

### Patch Changes

- @fungi.computer/knapsack@0.4.37
  - @fungi.computer/computer-contract@0.6.14

## 0.18.14

### Patch Changes

- @fungi.computer/knapsack@0.4.36
  - @fungi.computer/computer-contract@0.6.13

## 0.18.13

### Patch Changes

- @fungi.computer/knapsack@0.4.35
  - @fungi.computer/computer-contract@0.6.12

## 0.18.12

### Patch Changes

- @fungi.computer/knapsack@0.4.34
  - @fungi.computer/computer-contract@0.6.11

## 0.18.11

### Patch Changes

- Changes since 0.18.10:

  - fix(files): treat a non-executable patch engine as a platform failure
  - fix(files): say patch creates files and report a missing patch engine

- Updated dependencies
- Updated dependencies
  - @fungi.computer/computer-contract@0.6.10
  - @fungi.computer/knapsack@0.4.33

## 0.18.10

### Patch Changes

- @fungi.computer/knapsack@0.4.32
  - @fungi.computer/computer-contract@0.6.9

## 0.18.9

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/cairn@0.1.1
  - @fungi.computer/knapsack@0.4.31
  - @fungi.computer/computer-contract@0.6.8
  - @fungi.computer/watchdog@0.1.7
  - @fungi.computer/seam@0.2.9

## 0.18.8

### Patch Changes

- @fungi.computer/knapsack@0.4.30
  - @fungi.computer/computer-contract@0.6.7

## 0.18.7

### Patch Changes

- @fungi.computer/knapsack@0.4.29
  - @fungi.computer/computer-contract@0.6.6

## 0.18.6

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.6
  - @fungi.computer/seam@0.2.8
  - @fungi.computer/knapsack@0.4.28
  - @fungi.computer/computer-contract@0.6.5

## 0.18.5

### Patch Changes

- Changes since 0.18.4:

  - fix(oyster): keep setup file writes on apply_patch and name a failed patch's
    last line

## 0.18.4

### Patch Changes

- Changes since 0.18.3:

  - fix(computer): type the transport stage and bound the cause walk
  - fix(computer): name the connect stage when a hosted Computer fails to wake

- Updated dependencies
  - @fungi.computer/computer-contract@0.6.4
  - @fungi.computer/knapsack@0.4.27

## 0.18.3

### Patch Changes

- Changes since 0.18.2:

  - fix(computer): never echo a hosted runtime error and say a restarted command
    may have run
  - fix(computer): keep an unknown command's cause on replay and prove bounds on
    a VM
  - fix(computer): report why a command result is lost, not a bare unknown

- Updated dependencies
  - @fungi.computer/computer-contract@0.6.3

## 0.18.2

### Patch Changes

- @fungi.computer/knapsack@0.4.26
  - @fungi.computer/computer-contract@0.6.2

## 0.18.1

### Patch Changes

- Changes since 0.18.0:

  - fix(hub): name a Computer that stopped while starting

- @fungi.computer/knapsack@0.4.25
  - @fungi.computer/computer-contract@0.6.1

## 0.18.0

### Minor Changes

- Changes since 0.17.0:

  - feat(computer): a preview waits up to 20 s for a declared service to open
    its port
  - fix(hub): lead a failed service change with the service and its plain cause
  - feat(hub): list and manage a Computer's services on its card

## 0.17.0

### Minor Changes

- Changes since 0.16.6:

  - feat(hub): serve the declared-service tools on hosted Computers
  - feat(computer): let an Agent declare services that survive sleep
  - feat(computer): slim image with pinned fungi-tools installs
  - fix(computer): use pinned codex launcher and record release claim
  - feat(computer): preinstall languages and coding agent tools
  - fix(computer): merge current integration and retain procps
  - fix(computer): reconcile preinstalled tools with integration

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/computer-contract@0.6.0
  - @fungi.computer/watchdog@0.1.5
  - @fungi.computer/seam@0.2.7
  - @fungi.computer/knapsack@0.4.24

## 0.16.6

### Patch Changes

- Changes since 0.16.5:

  - fix(computer): end a port preview session when its viewer loses access

- Updated dependencies
  - @fungi.computer/computer-contract@0.5.11

## 0.16.5

### Patch Changes

- @fungi.computer/knapsack@0.4.23
  - @fungi.computer/computer-contract@0.5.10

## 0.16.4

### Patch Changes

- Changes since 0.16.3:

  - perf(computer): import the shell backend without the in-shell commands

- Updated dependencies
  - @fungi.computer/knapsack@0.4.22
  - @fungi.computer/computer-contract@0.5.9

## 0.16.3

### Patch Changes

- Changes since 0.16.2:

  - fix(hub): say a low host disk plainly when a Computer start is refused

## 0.16.2

### Patch Changes

- Changes since 0.16.1:

  - fix(oyster): copy the root AGENTS.md after pulling the guest
  - fix(computer): resolve an agent's relative file paths from /workspace

## 0.16.1

### Patch Changes

- Changes since 0.16.0:

  - fix(computer): never read a port refusal header on an upgrade
  - fix(computer): show a stopped computer's preview as a plain-words page

## 0.16.0

### Minor Changes

- Changes since 0.15.2:

  - fix(hub): send a failed start's reason only to readers that decode it
  - fix(hub): keep the reason a start failed on the alarm path
  - feat(computer): export the on-box vm host refusal with its status

## 0.15.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/knapsack@0.4.21
  - @fungi.computer/computer-contract@0.5.8

## 0.15.1

### Patch Changes

- Changes since 0.15.0:

  - fix(hub): keep Home's instructions at /workspace/AGENTS.md so the Agent can
    edit them

## 0.15.0

### Minor Changes

- Changes since 0.14.8:

  - fix(computer): report an owner that cannot list an Agent's Vault grants
  - fix(computer): hand the Vault owner a GET with no body
  - feat(computer): give Agent commands Vault references and a vault egress lane

## 0.14.8

### Patch Changes

- Changes since 0.14.7:

  - perf(computer): load the shell module groups when a shell starts

## 0.14.7

### Patch Changes

- @fungi.computer/knapsack@0.4.20
  - @fungi.computer/computer-contract@0.5.7

## 0.14.6

### Patch Changes

- @fungi.computer/knapsack@0.4.19
  - @fungi.computer/computer-contract@0.5.6

## 0.14.5

### Patch Changes

- @fungi.computer/knapsack@0.4.18
  - @fungi.computer/computer-contract@0.5.5

## 0.14.4

### Patch Changes

- Changes since 0.14.3:

  - fix(computer): refuse same-site sibling Origin and Referer at the port gate

## 0.14.3

### Patch Changes

- @fungi.computer/knapsack@0.4.17
  - @fungi.computer/computer-contract@0.5.4

## 0.14.2

### Patch Changes

- @fungi.computer/knapsack@0.4.16
  - @fungi.computer/computer-contract@0.5.3

## 0.14.1

### Patch Changes

- @fungi.computer/knapsack@0.4.15
  - @fungi.computer/computer-contract@0.5.2

## 0.14.0

### Minor Changes

- Changes since 0.13.0:

  - fix(computer): install procps in the Computer image so Stop can end a
    session
  - fix: isolate Oyster previews and refuse sibling requests
  - fix(computer): preserve service tokens on admitted WebSocket upgrades
  - fix(oyster): open reusable preview links through owner admission
  - feat(oyster): admit private port previews through owner sessions
  - feat(computer): retain private port access tokens and sessions
  - fix(computer): align runtime named group with its numeric identity
  - feat(computer): add VM-only sudo and Docker image layer

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/cordyceps@0.4.3
  - @fungi.computer/watchdog@0.1.4
  - @fungi.computer/knapsack@0.4.14
  - @fungi.computer/computer-contract@0.5.1
  - @fungi.computer/seam@0.2.6

## 0.13.0

### Minor Changes

- Changes since 0.12.2:

  - feat(computer): add the files.remove operation for Media erase

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.5.0

## 0.12.2

### Patch Changes

- @fungi.computer/knapsack@0.4.13
  - @fungi.computer/computer-contract@0.4.1

## 0.12.1

### Patch Changes

- Changes since 0.12.0:

  - fix(computer): upgrade a Computer store from before Computer sizes

## 0.12.0

### Minor Changes

- Changes since 0.11.0:

  - feat(computers): per-plan running limit from the price book, 1 h idle sleep
  - feat(oyster): owner Stop for a standalone Computer
  - feat(computer): ten-minute commands and detached processes Agents can read,
    wait on and stop
  - feat(agents): an Agent's instructions are AGENTS.md on its Home Computer

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.4.0
  - @fungi.computer/knapsack@0.4.12

## 0.11.0

### Minor Changes

- Changes since 0.10.0:

  - feat(computer): weigh VM host admission by Computer size
  - feat(computer): small, default and large Computers with a published hourly
    price

### Patch Changes

- @fungi.computer/knapsack@0.4.11
  - @fungi.computer/computer-contract@0.3.1

## 0.10.0

### Minor Changes

- Changes since 0.9.0:

  - feat(computer): add the files.move operation

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.3.0
  - @fungi.computer/knapsack@0.4.10

## 0.9.0

### Minor Changes

- Changes since 0.8.8:

  - fix(computer): drop a replay table without a backend column instead of
    upgrading it
  - fix(computer): give each local backend its own dial-replay capacity share
  - feat(computer): say a command ended because the Computer went to sleep

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.2.0

## 0.8.8

### Patch Changes

- Changes since 0.8.7:

  - fix(hub): claim a Computer's name on every named call to it

## 0.8.7

### Patch Changes

- Changes since 0.8.6:

  - fix(oyster): learn a fleet Computer's name from its first verified grant

## 0.8.6

### Patch Changes

- Changes since 0.8.5:

  - fix(computer): learn a Computer's name from its first named call

## 0.8.5

### Patch Changes

- Changes since 0.8.4:

  - fix(hub): read a hosted Computer's name from storage, not the wake
  - fix(computer): keep a Computer's name when a redeploy wakes it by object id

## 0.8.4

### Patch Changes

- Changes since 0.8.3:

  - fix(computer): install global npm and pnpm tools into the persistent home

## 0.8.3

### Patch Changes

- Changes since 0.8.2:

  - fix(oyster): run trial Git storage in Wrangler's local simulator

## 0.8.2

### Patch Changes

- Changes since 0.8.1:

  - fix(oyster): run trial Computers in a workspace sandbox

## 0.8.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/cordyceps@0.4.2

## 0.8.0

### Minor Changes

- Changes since 0.7.0:

  - feat(computer): retain process output and serve the last lines

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.1.0
  - @fungi.computer/knapsack@0.4.9

## 0.7.0

### Minor Changes

- Changes since 0.6.3:

  - feat(hub): delete a Computer through the Team Computers door

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/cordyceps@0.4.1
  - @fungi.computer/watchdog@0.1.3
  - @fungi.computer/knapsack@0.4.8
  - @fungi.computer/computer-contract@0.0.13
  - @fungi.computer/seam@0.2.5

## 0.6.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.2
  - @fungi.computer/knapsack@0.4.7
  - @fungi.computer/computer-contract@0.0.12
  - @fungi.computer/seam@0.2.4

## 0.6.2

### Patch Changes

- Changes since 0.6.1:

  - fix(computer): prepare container images before native proof startup
  - fix(computer): wait for idle shutdown before dispatching commands

- Updated dependencies
  - @fungi.computer/watchdog@0.1.1
  - @fungi.computer/seam@0.2.3
  - @fungi.computer/knapsack@0.4.6
  - @fungi.computer/computer-contract@0.0.11

## 0.6.1

### Patch Changes

- Changes since 0.6.0:

  - fix(computer): make the unit tier hermetic and declare its Local native
    digests
  - fix(computer): partition on-box VM ingress replay history per VM

- Updated dependencies
  - @fungi.computer/seam@0.2.2

## 0.6.0

### Minor Changes

- Changes since 0.5.0:

  - feat(oyster): attach a local folder to a standalone Oyster Computer

### Patch Changes

- @fungi.computer/knapsack@0.4.5
  - @fungi.computer/seam@0.2.1
  - @fungi.computer/computer-contract@0.0.10

## 0.5.0

### Minor Changes

- Changes since 0.4.2:

  - fix(computer): decode native call results with the tool result schema
  - fix(computer): decode the operation envelope before proofs read an exit code
  - fix(hub): keep a queued Computer start until it runs or visibly fails
  - feat(computer): add the per-Computer Keep awake opt-in (HB-11)
  - feat(computer): sleep idle Computers and meter only to the last activity
    (HB-11)

### Patch Changes

- @fungi.computer/knapsack@0.4.4
  - @fungi.computer/computer-contract@0.0.9

## 0.4.2

### Patch Changes

- @fungi.computer/knapsack@0.4.3
  - @fungi.computer/computer-contract@0.0.8

## 0.4.1

### Patch Changes

- Changes since 0.4.0:

  - fix(hub): seed writable offline dependencies for native MCP proof

- @fungi.computer/knapsack@0.4.2
  - @fungi.computer/computer-contract@0.0.7

## 0.4.0

### Minor Changes

- Changes since 0.3.2:

  - feat(computer): stream tool output through Hub execution

### Patch Changes

- @fungi.computer/knapsack@0.4.1
  - @fungi.computer/computer-contract@0.0.6

## 0.3.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/knapsack@0.4.0
  - @fungi.computer/computer-contract@0.0.5

## 0.3.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/knapsack@0.3.1
  - @fungi.computer/computer-contract@0.0.4

## 0.3.0

### Minor Changes

- Changes since 0.2.2:

  - fix(computer): restore isolated replay-store subpath
  - fix(mesh): close relay custody review gaps
  - feat(oyster): retain offline machine-link posts
  - fix(oyster): keep Worker fleet declarations out of Node host types
  - feat(oyster): attach Agents to named Computers

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/cordyceps@0.4.0
  - @fungi.computer/knapsack@0.3.0
  - @fungi.computer/seam@0.2.0
  - @fungi.computer/computer-contract@0.0.3

## 0.2.2

### Patch Changes

- Changes since 0.2.1:

  - fix(cloudflare-computer): remove Node binary declaration globals

- Updated dependencies
  - @fungi.computer/knapsack@0.2.1
  - @fungi.computer/computer-contract@0.0.2

## 0.2.1

### Patch Changes

- Changes since 0.2.0:

  - fix(computer): read ignore rules without loading the ai-dependent tools
    entry

- Updated dependencies
  - @fungi.computer/cordyceps@0.3.1

## 0.2.0

### Minor Changes

- Changes since 0.1.0:

  - feat(stranger): typecheck each public entry in its own environment
  - fix(stranger): align the Oyster closure inventories and local dependencies
  - fix: cover Computer and Oyster packed dependency closures
  - test(computer): declare carriage observer ID arrays
  - fix(computer): keep execution lifecycle types internal
  - test(computer): verify exact retained execution identities
  - test(computer): check public context on current lifecycle rows
  - test(computer): prove scoped retention through real process owner
  - test(computer): witness exited authority before original post-pull
  - fix(computer): resolve exec replay before Workspace acquisition
  - test(computer): deny cold exec replay after actual dispatch
  - test(computer): reconcile cold processes from actual native evidence
  - test(computer): keep lost native dispatch replies closed on replay
  - test(computer): retain native authority when SIGTERM is ignored
  - fix(computer): preserve host hook causes and durable closure state
  - test(computer): use precise native proof gate and encoding types
  - test(computer): cancel pending SDK receipt with real SIGTERM
  - test(computer): cancel held host opens without native dispatch
  - test(computer): inspect only application-owned execution SQL
  - feat(computer): bind native liveness and host process carriage
  - test(computer): witness native exit before host closure
  - test(computer): carry byte stdin into the same native invocation
  - test(computer): inspect public execution cargo and SQLite secrecy
  - test(computer): replay native processes without reissuing carriage
  - test(computer): close cold exec without probing or redispatch
  - test(computer): close authority only on proven native exit
  - test(computer): fence refused starts before host closure
  - feat(computer): carry host cargo into admitted native exec
  - test(computer): require native proof before execution renewal
  - test(computer): checkpoint host-only native carriage red
  - test(computer): decode the process proof with the contract's own schemas
  - fix(stranger): register Computer and complete Puffball closure
  - feat(mesh)!: preserve caller-owned intents across Local reconnects
  - fix(mesh): intake durable Seam replay admission and its Computer consumer
  - feat(oyster): compose per-Computer Internet access controls
  - feat(hub): retire and expire temporary build Computers
  - fix(computer): bound on-box VM control requests
  - fix(computer): require hosted execution for App builds
  - fix(files): share visibility for search roots and entries
  - refactor(files): split search tools and align hosted ignore visibility
  - fix(packages): align split-package test consumers
  - refactor(computer)!: move the operation contract into computer-contract
  - refactor(shed): own the light-shell command router
  - feat(oyster): add owner fleet inventory and start controls
  - refactor(computer): share hosted fleet start orchestration
  - feat(local): shrink Files images in-process before they reach the model
  - fix(computer): make files-patch output truncation explicit
  - fix(files): one image path through the execute collector, exact signatures,
    fixed windows
  - feat(files): one find tool replaces list, glob and grep
  - feat(files): read png/jpeg/gif/webp as image parts, refuse over 3 MiB
  - fix(exec): unmistakable truncation marker, bonsai checks pin, description
    facts
  - fix(files): search real repos past .git and gitignored trees
  - fix(exec): say when command output is cut at the stream cap
  - feat(oyster): public release 0.2.0

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/cairn@0.1.0
  - @fungi.computer/computer-contract@0.0.1
  - @fungi.computer/cordyceps@0.3.0
  - @fungi.computer/knapsack@0.2.0
  - @fungi.computer/seam@0.1.0
  - @fungi.computer/watchdog@0.1.0

## 0.1.0

### Minor Changes

- Changes since 0.0.1:

  - perf(computer): build schemas on first use, not at import
  - feat(oyster): public release 0.1.0

### Patch Changes

- Updated dependencies
  - @fungi.computer/knapsack@0.1.0

## 0.0.1

### Patch Changes

- Initial public release of @fungi.computer/computer.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/cordyceps@0.2.2
  - @fungi.computer/knapsack@0.0.2
  - @fungi.computer/seam@0.0.1
