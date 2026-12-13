# Isolated Transport Topologies

**Status:** spike complete (S6); transport follow-up is S7
**Date:** 2026-12-12
**Issue:** [#131](https://github.com/atypica-uk/foundry/issues/131)
**Related:** FUP-22, [runtime guide](../guide/runtime.md#isolated-executor)

## 1. Problem

Isolated mode reaches the agent server, control server and proxy through Unix
sockets that the containers create on a bind-mounted IPC directory. The host
creates the directory, mounts it into the containers, and then connects to
`server.sock`, `control.sock` and `proxy.sock` on the host side.

That requires two things at once:

1. the Docker/Podman **daemon** must see the IPC directory at the same path as
   the host; and
2. the **host** must see the socket files the containers create there.

A local Linux daemon satisfies both. A daemon on another filesystem may satisfy
neither. This spike records which topologies work, which fail, and why, and
proposes the transport for the failing cases.

## 2. Method

The transport is probed directly with
[`scripts/isolated-topology-spike.sh`](../../../scripts/isolated-topology-spike.sh):

- create a host temporary directory;
- run the public isolated image with that directory bind-mounted at `/ipc`;
- start a Node Unix-socket listener at `/ipc/test.sock`;
- check whether the host can see `test.sock`;
- treat a daemon error `bind source path does not exist` as the expected
  `hidden` result.

The manual [`Topology spike`](../../../.github/workflows/topology-spike.yml)
workflow runs the probe against:

- the runner's local Linux daemon, expecting `visible`;
- a `docker:27-dind` sidecar reached over the published `localhost:2375`,
  expecting `hidden`.

Evidence: [run 48997046758](https://github.com/atypica-uk/foundry/actions/runs/48997046758).

## 3. Findings

| Topology | Result | Why |
|---|---|---|
| Local Linux Docker/Podman daemon on the same filesystem | **Supported** | Host and daemon see the same path; `RESULT: visible`. |
| Same-container privileged DinD (host process and daemon share a filesystem) | **Expected supported** | Same mount namespace; not exercised in the probe workflow. |
| Sibling DinD with a shared IPC volume at the same path | **Supported with `runtime.ipcRoot`** | Implemented as S7; the host and daemon see the same volume, including all four sockets. |
| Sibling DinD without a shared volume | **Not supported** | The daemon rejects the bind mount: `invalid mount config for type "bind": bind source path does not exist`; container start fails. |
| Remote `DOCKER_HOST` without a shared path | **Not supported** | Same bind-source failure; the host path does not exist on the daemon. |
| Remote daemon with a network filesystem | **Not expected** | Unix sockets are not portable over network filesystems; not tested. |
| Docker Desktop / Podman VM | **Not supported** | The bind path exists inside the VM, but container-created sockets are not forwarded back to the host; readiness fails (FUP-22). |
| macOS host capture (embedded/client) | **Supported** | Capture uses container stdout, not sockets. |

The probe produced:

- local daemon: `RESULT: visible`;
- DinD sidecar: `RESULT: hidden`, with the Docker daemon rejecting the bind
  source before the container started.

The failure is **fail-closed**: for a daemon that cannot see the path, the agent
container never starts, so there is no partial trust domain. For a VM-backed
runtime where the path is shared but socket files are not forwarded, startup
fails later at proxy/control readiness. Both surface `RUNTIME_BOOT_FAILED`.

The current public `IsolatedRuntimeOptions` has no IPC-root or shared-volume
option; `ContainerSetOptions.ipcRoots` is a test seam. The runtime guide's
previous "local or remote" wording was therefore too broad.

## 4. Decision

- Document **local Linux daemon** as supported, and same-container privileged
  DinD as expected supported.
- Document sibling DinD without a shared volume, remote `DOCKER_HOST` without a
  shared path, and Docker Desktop/Podman VMs as unsupported; they fail closed.
- Track the transport work as **S7** rather than expanding this spike.

## 5. Follow-up transport (S7/S8)

### 5.1 Interim: shared IPC root (implemented as S7)

Expose `runtime.ipcRoot` so the IPC directory can be created on a path visible
to both the host process and the daemon. Document a shared-volume topology for
sibling DinD, for example a pod/CI job where the host process and the DinD
sidecar mount the same volume at the same path.

This is a small change and covers deployments that can arrange a shared volume.
It does not help a remote daemon without a shared filesystem, or Docker
Desktop/Podman VMs.

Implemented as `runtime.ipcRoot`: an absolute, existing, writable directory
outside the workspace. The host creates a `foundry-ipc-*` subdirectory under
it; all four sockets (server, control, proxy and broker) are on the shared
volume. A sibling DinD sidecar with a shared volume now works. The exec relay
remains S8.

### 5.2 Recommended: exec-based socket relay (S8)

Add a small relay to the image:

```text
node /opt/foundry/relay.js <unix-socket-path>
```

It bridges stdin/stdout to the Unix socket. The host reaches `server.sock` and
`control.sock` with `docker exec -i <container> node /opt/foundry/relay.js ...`
over the Docker API, instead of connecting to a host-visible socket. Proxy
readiness can use an exec probe, or be reported through the control/agent
connection. The existing `FOUNDRY/1` HMAC handshake, server password and control
token stay unchanged.

Properties:

- works with sibling DinD and remote daemons because the Docker API carries the
  stream and no shared filesystem is required;
- works with VM-backed Docker Desktop/Podman runtimes, removing the Linux-only
  transport limitation (subject to the rest of the executor's platform needs);
- keeps the local Unix-socket path for local daemons, selected by a topology
  probe (try `stat` on the socket, fall back to exec);
- no TCP port is published.

Trade-offs: long-lived exec streams, stdio framing/cancellation, some
performance overhead, a relay entrypoint in the image, and readiness must no
longer rely on host-side `stat`.

### 5.3 Rejected: publish a loopback TCP port

Publishing a TCP port with the existing HMAC handshake only works where the host
can reach the daemon host's port. For a remote daemon that is a different
network boundary, and the agent container is `--network none`. It adds network
exposure for a narrower benefit than the exec relay. Do not take this path
unless a relay over the Docker API proves unworkable.

## 6. Security

- The IPC directory contains the sockets plus `proxy.env` with provider keys;
  only `sockets/` is mounted into the containers. A shared IPC volume must stay
  inside the same host/user trust boundary; do not put it on a multi-tenant
  volume.
- A shared volume or a remote Docker API is already trusted infrastructure. The
  transport must not widen that trust or expose the sockets to other containers.
- The exec relay runs inside the agent/proxy trust domain and uses the Docker
  API, which is already the boundary. The `FOUNDRY/1` handshake and per-instance
  tokens remain mandatory; never log tokens.

## 7. Acceptance

- The runtime guide documents the supported and unsupported topologies and links
  here.
- The topology probe and manual workflow reproduce the boundary.
- S7 delivered the shared `ipcRoot`; S8 tracks the exec relay.
- The full gated isolated suite continues to run on a local Linux daemon; the
  DinD/remote suite is enabled when the S8 transport lands.

## 8. Reproduction

```sh
# Local daemon: expect visible
./scripts/isolated-topology-spike.sh

# A daemon that cannot see the host path: expect hidden
DOCKER_HOST=tcp://host:2375 SPIKE_EXPECT=hidden \
  ./scripts/isolated-topology-spike.sh

# The manual two-topology workflow
gh workflow run topology-spike.yml --ref main
```

## 9. Implementation update (2026-12-12)

`runtime.ipcRoot` shipped. It accepts an absolute, existing, writable directory
outside the workspace; the host creates a `foundry-ipc-*` subdirectory under
it. A host process and a DinD sidecar that share the volume at the same path
see all four sockets, including the broker. S7 is Done; S8 tracks the exec
relay for remote `DOCKER_HOST` and VM-backed runtimes.
