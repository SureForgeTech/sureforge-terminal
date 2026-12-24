import type { BackendHostConnection } from "./api";
import { hostSupportsJumpHosts, hostSupportsTrustedKeys, type HostRecord } from "../types/host";
import { getHostConnectionSecrets } from "../store/connection-secrets-store";
import { useHostsStore } from "../store/hosts-store";
import {
  applyGroupSettings,
  groupSettingsFor,
  useGroupSettingsStore,
} from "../store/group-settings-store";
import { useIdentitiesStore } from "../store/identities-store";
import { resolveIdentityForHost } from "./host-identity-resolver";
import { sandboxProtocol } from "./sandbox-targets";
import type { KnownHostRecord } from "../types/known-host";

/**
 * The host fields a connection is built from.
 *
 * The group is part of it: a group's settings are defaults for the hosts in
 * it, so a caller that builds a connection from a subset of a host's fields
 * has to say which group the host is in, or the group's settings are
 * silently ignored.
 */
type BackendConnectionHost = Pick<
  HostRecord,
  | "agentForwarding"
  | "authMethod"
  | "environment"
  | "group"
  | "hostKeyPolicy"
  | "id"
  | "hostname"
  | "identityId"
  | "label"
  | "port"
  | "privateKeyPath"
  | "jumpHostId"
  | "sftpRoot"
  | "protocol"
  | "sandboxConversation"
  | "username"
>;

export function findKnownHostMatch(
  knownHosts: KnownHostRecord[],
  host: Pick<HostRecord, "hostname" | "port">
) {
  // Host names are case-insensitive. The same spelling comes first, so a host
  // approved under two spellings keeps the key approved for its own.
  const hostname = host.hostname.toLowerCase();
  const matches = knownHosts.filter(
    (knownHost) => knownHost.port === host.port && knownHost.hostname.toLowerCase() === hostname
  );
  return matches.find((knownHost) => knownHost.hostname === host.hostname) ?? matches[0];
}

function resolveConnectionProfile(host: BackendConnectionHost) {
  const groupSettings = groupSettingsFor(useGroupSettingsStore.getState().groupSettings, host.group);
  const effectiveHost = applyGroupSettings(host, groupSettings);
  const identity = resolveIdentityForHost(host, useIdentitiesStore.getState().identities);
  return {
    effectiveHost,
    identity,
    username: identity?.username?.trim() || effectiveHost.username,
  };
}

export function resolveConnectionUsername(host: BackendConnectionHost) {
  return resolveConnectionProfile(host).username;
}

function buildBackendConnectionRecursive(
  host: BackendConnectionHost,
  knownHosts: KnownHostRecord[],
  chainHostIds = new Set<string>()
): BackendHostConnection {
  const sandbox = sandboxProtocol(host.id);
  if (sandbox) {
    return {
      agentForwarding: false,
      authMethod: "none",
      hostname: "",
      password: "",
      passphrase: "",
      port: 0,
      privateKeyPath: "",
      protocol: sandbox,
      ...(host.sandboxConversation
        ? {
            sandboxConversation: {
              sessionId: host.sandboxConversation.sessionId,
              directory: host.sandboxConversation.directory,
            },
          }
        : {}),
      username: "",
    };
  }

  if (chainHostIds.has(host.id)) {
    throw new Error(`Jump host cycle detected for ${host.label}.`);
  }

  const knownHost = findKnownHostMatch(knownHosts, host);
  const secrets = getHostConnectionSecrets(host.id);

  // A group's settings are defaults: the host keeps what it sets itself, and
  // takes the group's for what it does not. Nothing is overwritten, so a host
  // that needs its own bastion still has one.
  const { effectiveHost, identity, username } = resolveConnectionProfile(host);

  if (hostSupportsTrustedKeys(host.protocol) && host.hostKeyPolicy === "requireTrusted" && !knownHost) {
    throw new Error(
      `Trusted host key required for ${host.label}. Scan and trust ${host.hostname}:${host.port} in Keys before connecting.`
    );
  }

  // P2-DM1 batch 3: prefer identity-supplied credential fields when the host
  // is bound to a reusable identity. Falls back to the per-host fields when
  // there is no identity (transitional). The host-record fields stay
  // populated by the editor so a partially-migrated workspace keeps working.
  const effectiveAuthMethod = identity?.authMethod ?? host.authMethod;
  const effectivePrivateKeyPath = identity
    ? identity.authMethod === "privateKey"
      ? identity.privateKeyPath || host.privateKeyPath
      : "" // identity is bound but does not use a key — clear the path
    : host.privateKeyPath;

  let jumpHost: BackendHostConnection | undefined;
  if (hostSupportsJumpHosts(host.protocol) && effectiveHost.jumpHostId) {
    const resolvedJumpHost = useHostsStore
      .getState()
      .hosts.find((candidate) => candidate.id === effectiveHost.jumpHostId);
    if (!resolvedJumpHost) {
      throw new Error(`Jump host is missing for ${host.label}.`);
    }

    jumpHost = buildBackendConnectionRecursive(
      resolvedJumpHost,
      knownHosts,
      new Set([...chainHostIds, host.id])
    );
  }

  return {
    agentForwarding: host.agentForwarding,
    authMethod: effectiveAuthMethod,
    environment: effectiveHost.environment,
    hostKeyPolicy: host.hostKeyPolicy,
    hostname: host.hostname,
    jumpHost,
    knownHostAlgorithm: knownHost?.algorithm,
    knownHostPublicKey: knownHost?.publicKey,
    password: secrets.password,
    passphrase: secrets.passphrase,
    port: host.port,
    privateKeyPath: effectivePrivateKeyPath,
    protocol: host.protocol,
    sftpRoot: host.protocol === "ssh" ? effectiveHost.sftpRoot : undefined,
    username,
  };
}

export function buildBackendConnectionFromKnownHost(
  host: BackendConnectionHost,
  knownHost?: Pick<KnownHostRecord, "algorithm" | "publicKey">
): BackendHostConnection {
  const knownHosts = knownHost
    ? [
        {
          algorithm: knownHost.algorithm,
          fingerprint: "",
          hostname: host.hostname,
          id: `${host.hostname}:${host.port}:known`,
          port: host.port,
          publicKey: knownHost.publicKey,
          trustedAt: "",
          updatedAt: "",
        } satisfies KnownHostRecord,
      ]
    : [];

  return buildBackendConnectionRecursive(host, knownHosts);
}

export function buildBackendConnection(host: BackendConnectionHost, knownHosts: KnownHostRecord[]) {
  return buildBackendConnectionRecursive(host, knownHosts);
}
