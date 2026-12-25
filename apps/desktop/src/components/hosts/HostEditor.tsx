import { useEffect, useRef, useState } from "react";
import { getProtocolRuntimeStatus } from "../../lib/api";
import { isTauriRuntime } from "../../lib/backend-runtime";
import { formatHostAddress } from "../../lib/utils";
import {
  emptyHostFormValues,
  formatHostProtocol,
  hostSupportsCredentialPrompt,
  hostSupportsJumpHosts,
  hostSupportsLiveTransport,
  hostSupportsSftp,
  hostSupportsTrustedKeys,
  hostToFormValues,
  protocolDefaultPort,
  protocolRequiresUsername,
  type HostRecord,
  type HostFormValues,
} from "../../types/host";
import {
  type ConnectionSecretRecord,
  useConnectionSecretsStore,
} from "../../store/connection-secrets-store";
import {
  groupSettingsFor,
  useGroupSettingsStore,
} from "../../store/group-settings-store";
import { collectHostGroups, useHostsStore } from "../../store/hosts-store";
import { useIdentitiesStore } from "../../store/identities-store";
import type { IdentityRecord } from "../../types/identity";
import { Modal } from "../common/Modal";
import { errorMessageFromUnknown } from "../../lib/error-message";

interface HostEditorProps {
  open: boolean;
  host?: HostRecord;
  /** Pre-filled values for a new host opened from another flow (quick connect). */
  initialValues?: Partial<HostFormValues>;
  /** Require a usable SSH sign-in method and key path before saving. */
  requireCredentials?: boolean;
  /** Keep the dialog open and prevent duplicate submits while a save is in flight. */
  busy?: boolean;
  onClose: () => void;
  onSave: (values: HostFormValues) => void;
}

const fieldClassName =
  "mt-2 w-full rounded-2xl border border-slate-700 bg-slate-950/70 px-4 py-3 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20";

/**
 * Validate the port field.
 *
 * The field holds a TCP port for ssh/mosh/telnet and a baud rate for serial,
 * so the accepted range differs: a serial line runs at 115200, which would be
 * rejected by the 1-65535 port range. A local shell has no network port at
 * all and never renders the field.
 */
function validatePortOrBaudRate(
  value: string,
  protocol: HostFormValues["protocol"]
): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return protocol === "serial" ? "A baud rate is required." : "A port is required.";
  }
  if (!/^\d+$/.test(trimmed)) {
    return "Enter a number.";
  }
  const parsed = Number(trimmed);
  if (protocol === "serial") {
    return parsed > 0 ? null : "Enter a baud rate above 0.";
  }
  return parsed >= 1 && parsed <= 65535 ? null : "Enter a port between 1 and 65535.";
}

interface RuntimeStatusMessage {
  available: boolean;
  installHint?: string;
  message: string;
}

interface HostEditorContentProps extends HostEditorProps {
  formId: string;
  hosts: HostRecord[];
  identities: IdentityRecord[];
  runtimeSecrets?: ConnectionSecretRecord;
  hydrateHostSecrets: (hostId: string) => Promise<ConnectionSecretRecord | undefined>;
}

function buildHostEditorValues(
  host?: HostRecord,
  runtimeSecrets?: Pick<ConnectionSecretRecord, "password" | "passphrase">,
  initialValues?: Partial<HostFormValues>
) {
  if (!host) {
    return { ...emptyHostFormValues, ...initialValues };
  }

  return {
    ...hostToFormValues(host),
    password: runtimeSecrets?.password ?? "",
    passphrase: runtimeSecrets?.passphrase ?? "",
    ...initialValues,
  };
}

function HostEditorContent({
  formId,
  hosts,
  identities,
  open,
  host,
  initialValues,
  requireCredentials,
  busy,
  runtimeSecrets,
  hydrateHostSecrets,
  onClose,
  onSave,
}: HostEditorContentProps) {
  const [values, setValues] = useState<HostFormValues>(() =>
    buildHostEditorValues(host, runtimeSecrets, initialValues)
  );
  // #689: a field's error waits until the person has interacted with it or
  // tried to submit. Errors on three untouched fields read as a broken form.
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const markTouched = (field: string) =>
    setTouchedFields((current) =>
      current[field] ? current : { ...current, [field]: true }
    );
  const showsError = (field: string) => submitAttempted || Boolean(touchedFields[field]);
  // Density: the everyday connection fields stay in the open form; trust,
  // jump host, agent forwarding, grouping, tags, identity label, SFTP
  // root, environment, notes and Favorites sit behind a disclosure so the
  // modal fits a laptop viewport (#464 tracks a collapsed-state signal
  // for set trust/jump values). Collapsing only hides the section —
  // `values` keeps everything that was typed.
  const [showAdvanced, setShowAdvanced] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const nativeSecretStorage = isTauriRuntime();
  const [runtimeStatusMessage, setRuntimeStatusMessage] = useState<{
    protocol: HostFormValues["protocol"];
    status: RuntimeStatusMessage;
  } | null>(null);
  const supportsCredentials = hostSupportsCredentialPrompt(values.protocol);
  const supportsJumpHosts = hostSupportsJumpHosts(values.protocol);
  const supportsTrustedKeys = hostSupportsTrustedKeys(values.protocol);

  // #464: trust, jump-host and favorite state all render behind this
  // disclosure, so a collapsed editor hides them entirely. Naming the ones
  // in effect keeps that state legible without expanding. Only these three
  // are named: group, tags, identity label, SFTP root, agent forwarding,
  // environment and notes also live here but are not summarised, so the
  // label names what is set rather than giving a count that reads as a
  // total. The default trust policy is named too: it is real state even on
  // a fresh Add Host form.
  const advancedSetLabels = [
    supportsTrustedKeys && values.hostKeyPolicy === "requireTrusted" ? "trusted key required" : null,
    supportsJumpHosts && values.jumpHostId !== "" ? "jump host" : null,
    values.favorite ? "favorite" : null,
  ].filter((label): label is string => label !== null);
  const supportsSftp = hostSupportsSftp(values.protocol);
  const supportsNetworkFields = values.protocol !== "localShell";
  const requiresUsername = protocolRequiresUsername(values.protocol);
  // The group's settings are defaults for the hosts in it: a host that
  // leaves the user name or the SFTP root empty takes the group's, so the
  // form must not insist on a value the group already supplies.
  const groupSettings = useGroupSettingsStore((state) => state.groupSettings);
  const groupDefaults = groupSettingsFor(groupSettings, values.group.trim());
  const groupUsername = groupDefaults?.username?.trim() ?? "";
  const groupSftpRoot = groupDefaults?.sftpRoot?.trim() ?? "";
  const hostnameLabel = values.protocol === "serial" ? "Device path" : "Hostname";
  const hostnamePlaceholder =
    values.protocol === "serial" ? "/dev/cu.usbserial-1410" : "bastion.acme.internal";
  const portLabel =
    values.protocol === "serial" ? "Baud rate" : values.protocol === "telnet" ? "Port" : "Port";
  const portPlaceholder = String(protocolDefaultPort(values.protocol));
  const infoMessage =
    values.protocol === "localShell"
      ? "Local shell runs the current macOS login shell through the native bridge. No host trust, network credentials, jump host, or SFTP metadata is required for this entry."
      : values.protocol === "telnet"
        ? "Telnet sessions launch through the native bridge and keep only network location metadata in inventory."
        : values.protocol === "serial"
          ? "Serial sessions treat the device path as the host and the port field as the baud rate."
          : values.protocol === "mosh"
            ? "Mosh sessions launch through the native bridge and can reuse local SSH credentials when you store them here."
            : null;

  // Form validation.
  //
  // The submit button used to be disabled with no explanation anywhere, so a
  // user who left a required field blank saw a greyed-out button and no clue
  // what was missing or which field was at fault. Each field now carries its
  // own message, marked with aria-invalid, and the footer states how many
  // fields still need attention.
  const labelError = values.label.trim() ? null : "A label is required.";
  const hostnameError =
    supportsNetworkFields && !values.hostname.trim()
      ? values.protocol === "serial"
        ? "A device path is required."
        : "A hostname is required."
      : null;
  const usernameError =
    requiresUsername && !values.username.trim() && !groupUsername
      ? "A username is required."
      : null;
  const portError = supportsNetworkFields
    ? validatePortOrBaudRate(values.port, values.protocol)
    : null;
  const credentialError =
    requireCredentials && supportsCredentials
      ? values.authMethod === "none"
        ? "Choose how to sign in: Password or Private key."
        : values.authMethod === "privateKey" && !values.privateKeyPath.trim()
          ? "Add the private key path for this host."
          : null
      : null;
  const validationErrors = [
    labelError,
    hostnameError,
    usernameError,
    portError,
    credentialError,
  ].filter((message): message is string => message !== null);

  const isInvalid =
    !values.label.trim() ||
    (supportsNetworkFields && !values.hostname.trim()) ||
    (requiresUsername && !values.username.trim() && !groupUsername) ||
    portError !== null ||
    credentialError !== null;
  // #689: only a field the person touched, or the whole form after a submit,
  // shows its error. The required marker on each field is visible from the
  // start, so the rules are known before anything is typed.
  const shownLabelError = showsError("label") ? labelError : null;
  const shownHostnameError = showsError("hostname") ? hostnameError : null;
  const shownUsernameError = showsError("username") ? usernameError : null;
  const shownPortError = showsError("port") ? portError : null;
  const shownCredentialError = showsError("credentials") ? credentialError : null;
  const jumpHostOptions = hosts.filter(
    (candidate) => candidate.id !== host?.id && candidate.protocol === "ssh"
  );

  useEffect(() => {
    if (!open || !host) {
      return;
    }

    let cancelled = false;

    void hydrateHostSecrets(host.id).then((record) => {
      if (!record || cancelled) {
        return;
      }

      setValues((current) => ({
        ...current,
        passphrase: current.passphrase || record.passphrase,
        password: current.password || record.password,
      }));
    });

    return () => {
      cancelled = true;
    };
  }, [host, hydrateHostSecrets, open]);

  useEffect(() => {
    if (!open) {
      return;
    }

    let cancelled = false;
    const protocol = values.protocol;

    void getProtocolRuntimeStatus(protocol)
      .then((status) => {
        if (cancelled) {
          return;
        }

        setRuntimeStatusMessage({
          protocol,
          status: {
            available: status.available,
            installHint: status.installHint,
            message: status.message,
          },
        });
      })
      .catch((error) => {
        if (cancelled) {
          return;
        }

        setRuntimeStatusMessage({
          protocol,
          status: {
            available: false,
            message: errorMessageFromUnknown(
              error,
              "Unable to determine protocol runtime availability."
            ),
          },
        });
      });

    return () => {
      cancelled = true;
    };
  }, [open, values.protocol]);

  const visibleRuntimeStatusMessage =
    runtimeStatusMessage?.protocol === values.protocol ? runtimeStatusMessage.status : null;

  return (
    <Modal
      open={open}
      title={host ? `Edit ${host.label}` : "Add Host"}
      description="Tune connection defaults, trust policy, and local-first metadata in one dense form."
      onClose={() => {
        if (!busy) {
          onClose();
        }
      }}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-3">
          {submitAttempted && validationErrors.length > 0 ? (
            <p className="mr-auto text-xs text-amber-200">
              {validationErrors.length === 1
                ? "One field still needs attention."
                : `${validationErrors.length} fields still need attention.`}
            </p>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-2xl border border-slate-700 px-4 py-2 text-sm text-slate-300 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            disabled={busy}
            className="rounded-2xl bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
          >
            {host ? "Save changes" : "Create host"}
          </button>
        </div>
      }
    >
      <form
        id={formId}
        ref={formRef}
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitAttempted(true);

          if (isInvalid) {
            // Reveal every error, then move keyboard focus to the first
            // offending field once the marked fields have rendered.
            requestAnimationFrame(() => {
              formRef.current
                ?.querySelector<HTMLElement>('[aria-invalid="true"]')
                ?.focus();
            });
            return;
          }

          onSave(values);
        }}
      >
      <div className="grid gap-5 md:grid-cols-2">
        <div className="block">
          <label className="block">
            <span className="text-sm text-slate-300">
              <span>Label</span><span aria-hidden="true" className="ml-0.5 text-rose-300">*</span>
              <span className="sr-only"> (required)</span>
            </span>
            <input
              autoFocus
              value={values.label}
              onChange={(event) => {
                setValues((current) => ({ ...current, label: event.target.value }));
                markTouched("label");
              }}
              onBlur={() => markTouched("label")}
              className={fieldClassName}
              placeholder="Production Gateway"
              aria-invalid={shownLabelError ? true : undefined}
              aria-describedby={shownLabelError ? `${formId}-label-error` : undefined}
            />
          </label>
          {shownLabelError ? (
            <p id={`${formId}-label-error`} role="alert" className="mt-1 text-xs text-rose-200">
              {shownLabelError}
            </p>
          ) : null}
        </div>
        <label className="block">
          <span className="text-sm text-slate-300">Protocol</span>
          <select
            value={values.protocol}
            onChange={(event) => {
              const protocol = event.target.value as HostFormValues["protocol"];
              setValues((current) => ({
                ...current,
                protocol,
                hostname: protocol === "localShell" ? "localhost" : current.hostname,
                username:
                  protocol === "localShell"
                    ? current.username || "local"
                    : protocolRequiresUsername(protocol)
                      ? current.username
                      : "",
                port: String(protocolDefaultPort(protocol)),
                authMethod: hostSupportsCredentialPrompt(protocol) ? current.authMethod : "none",
                privateKeyPath: hostSupportsCredentialPrompt(protocol) ? current.privateKeyPath : "",
                password: hostSupportsCredentialPrompt(protocol) ? current.password : "",
                passphrase: hostSupportsCredentialPrompt(protocol) ? current.passphrase : "",
                hostKeyPolicy: hostSupportsTrustedKeys(protocol) ? current.hostKeyPolicy : "allowUnknown",
                jumpHostId: hostSupportsJumpHosts(protocol) ? current.jumpHostId : "",
                agentForwarding: hostSupportsCredentialPrompt(protocol) ? current.agentForwarding : false,
                keyLabel: hostSupportsCredentialPrompt(protocol) ? current.keyLabel : "",
                // An empty root is left empty: it means "the group's root".
                sftpRoot: hostSupportsSftp(protocol) ? current.sftpRoot : "",
              }));
            }}
            className={fieldClassName}
          >
            <option value="ssh">SSH</option>
            <option value="localShell">Local shell</option>
            <option value="mosh">Mosh</option>
            <option value="telnet">Telnet</option>
            <option value="serial">Serial</option>
          </select>
        </label>
        {supportsNetworkFields ? null : (
          <div className="md:col-span-2 rounded-2xl border border-emerald-400/20 bg-emerald-400/5 px-4 py-3 text-sm leading-6 text-emerald-100">
            {infoMessage}
          </div>
        )}
        {supportsNetworkFields ? (
        <div className="block">
          <label className="block">
            <span className="text-sm text-slate-300">
              <span>{hostnameLabel}</span><span aria-hidden="true" className="ml-0.5 text-rose-300">*</span>
              <span className="sr-only"> (required)</span>
            </span>
            <input
              value={values.hostname}
              onChange={(event) => {
                setValues((current) => ({ ...current, hostname: event.target.value }));
                markTouched("hostname");
              }}
              onBlur={() => markTouched("hostname")}
              className={fieldClassName}
              placeholder={hostnamePlaceholder}
              aria-invalid={shownHostnameError ? true : undefined}
              aria-describedby={shownHostnameError ? `${formId}-hostname-error` : undefined}
            />
          </label>
          {shownHostnameError ? (
            <p id={`${formId}-hostname-error`} role="alert" className="mt-1 text-xs text-rose-200">
              {shownHostnameError}
            </p>
          ) : null}
        </div>
        ) : null}
        {supportsNetworkFields && requiresUsername ? (
        <div className="block">
          <label className="block">
            <span className="text-sm text-slate-300">
              <span>Username</span><span aria-hidden="true" className="ml-0.5 text-rose-300">*</span>
              <span className="sr-only"> (required unless the group supplies one)</span>
            </span>
            <input
              autoComplete="username"
              value={values.username}
              onChange={(event) => {
                setValues((current) => ({ ...current, username: event.target.value }));
                markTouched("username");
              }}
              onBlur={() => markTouched("username")}
              className={fieldClassName}
              placeholder={groupUsername ? `inherited from the group: ${groupUsername}` : "ops"}
              aria-invalid={shownUsernameError ? true : undefined}
              aria-describedby={shownUsernameError ? `${formId}-username-error` : undefined}
            />
          </label>
          {shownUsernameError ? (
            <p id={`${formId}-username-error`} role="alert" className="mt-1 text-xs text-rose-200">
              {shownUsernameError}
            </p>
          ) : null}
        </div>
        ) : !supportsNetworkFields ? (
          <label className="block">
            <span className="text-sm text-slate-300">Shell label</span>
            <input
              autoComplete="username"
              value={values.username}
              onChange={(event) => setValues((current) => ({ ...current, username: event.target.value }))}
              className={fieldClassName}
            placeholder="local"
          />
        </label>
        ) : (
          <div className="rounded-2xl border border-slate-800 bg-slate-950/50 px-4 py-3 text-sm text-slate-300">
            {formatHostProtocol(values.protocol)} sessions connect without a stored username.
          </div>
        )}
        {supportsNetworkFields ? (
        <div className="block">
          <label className="block">
            <span className="text-sm text-slate-300">
              <span>{portLabel}</span><span aria-hidden="true" className="ml-0.5 text-rose-300">*</span>
              <span className="sr-only"> (required)</span>
            </span>
            <input
              value={values.port}
              onChange={(event) => {
                setValues((current) => ({ ...current, port: event.target.value }));
                markTouched("port");
              }}
              onBlur={() => markTouched("port")}
              className={fieldClassName}
              placeholder={portPlaceholder}
              aria-invalid={shownPortError ? true : undefined}
              aria-describedby={shownPortError ? `${formId}-port-error` : undefined}
            />
          </label>
          {shownPortError ? (
            <p id={`${formId}-port-error`} role="alert" className="mt-1 text-xs text-rose-200">
              {shownPortError}
            </p>
          ) : null}
        </div>
        ) : null}
        {supportsCredentials ? (
        <label className="block md:col-span-2">
          <span className="text-sm text-slate-300">
            Reusable identity
            <span className="ml-2 text-xs text-slate-500">
              Optional — pre-fills username, auth method, and key path. Manage in Settings → Reusable identities.
            </span>
          </span>
          <select
            value={values.identityId}
            onChange={(event) => {
              const identityId = event.target.value;
              if (!identityId) {
                // User cleared the selection. Drop the binding but leave
                // the credential fields where they are — clearing them
                // would surprise users who only wanted to detach.
                setValues((current) => ({ ...current, identityId: "" }));
                return;
              }
              const identity = identities.find((entry) => entry.id === identityId);
              if (!identity) {
                setValues((current) => ({ ...current, identityId: "" }));
                return;
              }
              // Populate the per-host credential fields from the identity.
              // The runtime prefers the identity's fields when the host is
              // bound to one, and falls back to these per-host fields when it
              // is not — so they stay populated either way.
              setValues((current) => ({
                ...current,
                identityId: identity.id,
                username: identity.username || current.username,
                authMethod: identity.authMethod,
                privateKeyPath:
                  identity.authMethod === "privateKey"
                    ? identity.privateKeyPath || current.privateKeyPath
                    : "",
                keyLabel:
                  identity.authMethod === "privateKey"
                    ? identity.label || current.keyLabel
                    : current.keyLabel,
              }));
            }}
            className={fieldClassName}
          >
            <option value="">No bound identity</option>
            {identities.map((identity) => (
              <option key={identity.id} value={identity.id}>
                {identity.label}
                {identity.username ? ` · ${identity.username}` : ""}
              </option>
            ))}
          </select>
        </label>
        ) : null}
        {supportsCredentials ? (
        <div className="block">
          <label className="block">
            <span className="text-sm text-slate-300">
              <span>Auth method</span>{requireCredentials ? (
                <>
                  <span aria-hidden="true" className="ml-0.5 text-rose-300">*</span>
                  <span className="sr-only"> (required)</span>
                </>
              ) : null}
            </span>
            <select
              value={values.authMethod}
              onChange={(event) => {
                setValues((current) => ({
                  ...current,
                  authMethod: event.target.value as HostFormValues["authMethod"],
                }));
                markTouched("credentials");
              }}
              onBlur={() => markTouched("credentials")}
              aria-invalid={shownCredentialError ? true : undefined}
              aria-describedby={shownCredentialError ? `${formId}-credentials-error` : undefined}
              className={fieldClassName}
            >
              <option value="none">None / manual later</option>
              <option value="password">Password</option>
              <option value="privateKey">Private key path</option>
            </select>
          </label>
          {shownCredentialError ? (
            <p id={`${formId}-credentials-error`} role="alert" className="mt-1 text-xs text-rose-200">
              {shownCredentialError}
            </p>
          ) : null}
        </div>
        ) : (
          <div className="rounded-2xl border border-slate-800 bg-slate-950/50 px-4 py-3 text-sm text-slate-300">
            {formatHostProtocol(values.protocol)} entries do not store runtime credentials in host
            inventory.
          </div>
        )}
        {supportsCredentials ? (
        <label className="block">
          <span className="text-sm text-slate-300">Private key path</span>
          <input
            value={values.privateKeyPath}
            onChange={(event) => {
              setValues((current) => ({ ...current, privateKeyPath: event.target.value }));
              markTouched("credentials");
            }}
            onBlur={() => markTouched("credentials")}
            className={fieldClassName}
            placeholder="~/.ssh/id_ed25519"
          />
        </label>
        ) : null}
        {supportsCredentials ? (
        <label className="block">
          <span className="text-sm text-slate-300">Password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={values.password}
            onChange={(event) =>
              setValues((current) => ({ ...current, password: event.target.value }))
            }
            className={fieldClassName}
            placeholder={
              nativeSecretStorage
                ? "Stored in macOS Keychain in the native shell"
                : "Kept in memory only in the browser demo"
            }
          />
        </label>
        ) : null}
        {supportsCredentials ? (
        <label className="block">
          <span className="text-sm text-slate-300">Key passphrase</span>
          <input
            type="password"
            autoComplete="current-password"
            value={values.passphrase}
            onChange={(event) =>
              setValues((current) => ({ ...current, passphrase: event.target.value }))
            }
            className={fieldClassName}
            placeholder="Optional"
          />
        </label>
        ) : null}
      </div>
      <div className="mt-5 rounded-2xl border border-amber-400/20 bg-amber-400/5 px-4 py-3 text-sm leading-6 text-amber-100">
        {!supportsCredentials
          ? values.protocol === "localShell"
            ? "Protocol metadata stays in the local inventory, while the local shell runtime stays native-only and avoids stored host secrets altogether."
            : values.protocol === "telnet" || values.protocol === "serial"
              ? `${formatHostProtocol(values.protocol)} sessions stay native and do not persist transport credentials in inventory.`
              : `${formatHostProtocol(values.protocol)} sessions can reuse local SSH defaults even when no runtime secret is stored in inventory.`
          : nativeSecretStorage
          ? "Passwords and passphrases stay outside the host inventory and persist through macOS Keychain in the native shell."
          : "Passwords and passphrases stay in memory only in the browser demo and are not exported with host metadata."}
      </div>
      {visibleRuntimeStatusMessage ? (
        <div
          className={`mt-4 rounded-2xl border px-4 py-3 text-sm leading-6 ${
            visibleRuntimeStatusMessage.available
              ? "border-emerald-400/20 bg-emerald-400/5 text-emerald-100"
              : "border-rose-400/30 bg-rose-400/10 text-rose-100"
          }`}
        >
          {visibleRuntimeStatusMessage.message}
          {visibleRuntimeStatusMessage.installHint ? (
            <p className="mt-2 text-xs text-rose-100/80">{visibleRuntimeStatusMessage.installHint}</p>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setShowAdvanced((current) => !current)}
        aria-expanded={showAdvanced}
        aria-controls="host-editor-advanced"
        className="mt-5 flex w-full items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-950/50 px-4 py-3 text-sm text-slate-300 transition hover:border-slate-600 hover:text-white"
      >
        <span>
          {showAdvanced ? "Hide advanced settings" : "Show advanced settings"}
          {!showAdvanced && advancedSetLabels.length > 0 ? `: ${advancedSetLabels.join(", ")}` : ""}
        </span>
        <span aria-hidden="true" className="text-xs text-slate-500">
          {showAdvanced ? "▴" : "▾"}
        </span>
      </button>
      <div id="host-editor-advanced" className={showAdvanced ? undefined : "hidden"}>
      <div className="mt-5 grid gap-5 md:grid-cols-2">
        {supportsTrustedKeys ? (
        <label className="block">
          <span className="text-sm text-slate-300">Host key trust</span>
          <select
            value={values.hostKeyPolicy}
            onChange={(event) =>
              setValues((current) => ({
                ...current,
                hostKeyPolicy: event.target.value as HostFormValues["hostKeyPolicy"],
              }))
            }
            className={fieldClassName}
          >
            <option value="allowUnknown">Allow unknown key</option>
            <option value="requireTrusted">Require trusted key</option>
          </select>
        </label>
        ) : null}
        {supportsJumpHosts ? (
        <label className="block">
          <span className="text-sm text-slate-300">Jump host</span>
          <select
            value={values.jumpHostId}
            onChange={(event) =>
              setValues((current) => ({ ...current, jumpHostId: event.target.value }))
            }
            className={fieldClassName}
          >
            <option value="">Direct connection</option>
            {jumpHostOptions.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.label} · {formatHostAddress(candidate)}
              </option>
            ))}
          </select>
        </label>
        ) : null}
        {supportsCredentials ? (
        <label className="flex items-center gap-3 rounded-2xl border border-slate-800 bg-slate-950/50 px-4 py-3 text-sm text-slate-300">
          <input
            type="checkbox"
            checked={values.agentForwarding}
            onChange={(event) =>
              setValues((current) => ({ ...current, agentForwarding: event.target.checked }))
            }
            className="h-4 w-4 accent-emerald-400"
          />
          Forward local SSH agent to this host
        </label>
        ) : null}
        <label className="block">
          <span className="text-sm text-slate-300">Group</span>
          <input
            value={values.group}
            onChange={(event) => {
              const group = event.target.value;
              setValues((current) => {
                const groupSftpRoot = groupSettingsFor(groupSettings, group.trim())?.sftpRoot?.trim();
                // The form starts with the default SFTP root, and a group
                // that supplies one takes it over — so a NEW host inherits
                // instead of carrying a root it never chose. An existing
                // host keeps its own value: a root it was given is not the
                // form's default, and only the host itself may change it.
                const sftpRoot =
                  !host && groupSftpRoot && current.sftpRoot === "/home"
                    ? ""
                    : current.sftpRoot;
                return { ...current, group, sftpRoot };
              });
            }}
            list={`${formId}-groups`}
            className={fieldClassName}
            placeholder="Acme / Production"
          />
          <datalist id={`${formId}-groups`}>
            {collectHostGroups(hosts).map((group) => (
              <option key={group} value={group} />
            ))}
          </datalist>
        </label>
        <label className="block">
          <span className="text-sm text-slate-300">Tags</span>
          <input
            value={values.tags}
            onChange={(event) => setValues((current) => ({ ...current, tags: event.target.value }))}
            className={fieldClassName}
            placeholder="prod, bastion, postgres"
          />
        </label>
        {supportsCredentials ? (
        <label className="block">
          <span className="text-sm text-slate-300">Identity label</span>
          <input
            value={values.keyLabel}
            onChange={(event) => setValues((current) => ({ ...current, keyLabel: event.target.value }))}
            className={fieldClassName}
            placeholder="MacBook Pro ED25519"
          />
        </label>
        ) : null}
        {supportsSftp ? (
        <label className="block">
          <span className="text-sm text-slate-300">SFTP root</span>
          <input
            value={values.sftpRoot}
            onChange={(event) => setValues((current) => ({ ...current, sftpRoot: event.target.value }))}
            className={fieldClassName}
            placeholder={groupSftpRoot ? `inherited from the group: ${groupSftpRoot}` : "/srv"}
          />
        </label>
        ) : null}
        <label className="block">
          <span className="text-sm text-slate-300">Session environment</span>
          <textarea
            value={values.environment}
            onChange={(event) =>
              setValues((current) => ({ ...current, environment: event.target.value }))
            }
            className={`${fieldClassName} min-h-28 resize-y font-mono text-[12px] leading-5`}
            placeholder={"APP_ENV=production\nRAILS_LOG_TO_STDOUT=1"}
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="text-sm text-slate-300">Notes</span>
          <textarea
            value={values.note}
            onChange={(event) => setValues((current) => ({ ...current, note: event.target.value }))}
            className={`${fieldClassName} min-h-28 resize-y`}
            placeholder="Operational context, bastion rules, or environment hints."
          />
        </label>
      </div>
      {supportsTrustedKeys ? (
      <div className="mt-4 rounded-2xl border border-slate-800 bg-slate-950/60 px-4 py-3 text-sm leading-6 text-slate-300">
        Require trusted key blocks SSH, SFTP, and snippet execution until the host key is scanned
        and trusted in the Keys workspace.
      </div>
      ) : null}
      {supportsJumpHosts ? (
      <div className="mt-4 rounded-2xl border border-slate-800 bg-slate-950/60 px-4 py-3 text-sm leading-6 text-slate-300">
        Jump hosts are one-hop only for now. If the selected bastion needs a password or key
        passphrase, the runtime prompt will ask for its secrets before connecting onward.
      </div>
      ) : null}
      <div className="mt-4 rounded-2xl border border-slate-800 bg-slate-950/60 px-4 py-3 text-sm leading-6 text-slate-300">
        Session environment uses one <span className="font-mono text-[12px]">KEY=VALUE</span> pair
        per line and is supported for SSH and local shell sessions only. Remove environment
        settings before opening Mosh, Telnet, or serial sessions. Agent forwarding reuses the current <span className="font-mono text-[12px]">$SSH_AUTH_SOCK</span> only
        when it exists locally. {hostSupportsLiveTransport(values.protocol)
          ? `${formatHostProtocol(values.protocol)} sessions can be opened natively from this inventory entry.`
          : "This protocol is inventory-only in the current build."}
      </div>
      <label className="mt-5 flex items-center gap-3 rounded-2xl border border-slate-800 bg-slate-950/50 px-4 py-3 text-sm text-slate-300">
        <input
          type="checkbox"
          checked={values.favorite}
          onChange={(event) => setValues((current) => ({ ...current, favorite: event.target.checked }))}
          className="h-4 w-4 accent-emerald-400"
        />
        Pin this host to Favorites
      </label>
      </div>
      </form>
    </Modal>
  );
}

export function HostEditor({
  open,
  host,
  initialValues,
  requireCredentials,
  busy,
  onClose,
  onSave,
}: HostEditorProps) {
  const hosts = useHostsStore((state) => state.hosts);
  const identities = useIdentitiesStore((state) => state.identities);
  const runtimeSecrets = useConnectionSecretsStore((state) =>
    host ? state.secretsByHostId[host.id] : undefined
  );
  const hydrateHostSecrets = useConnectionSecretsStore((state) => state.hydrateHostSecrets);
  const formId = host ? `host-editor-${host.id}` : "host-editor-new";

  return (
    <HostEditorContent
      key={`${formId}-${open ? "open" : "closed"}`}
      formId={formId}
      hosts={hosts}
      identities={identities}
      open={open}
      host={host}
      initialValues={initialValues}
      requireCredentials={requireCredentials}
      busy={busy}
      runtimeSecrets={runtimeSecrets}
      hydrateHostSecrets={hydrateHostSecrets}
      onClose={onClose}
      onSave={onSave}
    />
  );
}
