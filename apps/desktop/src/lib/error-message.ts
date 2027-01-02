/**
 * One way to turn a caught value into text a person can read.
 *
 * Commands migrated to the typed `IpcError` (#203, #485) reject with a plain
 * `{ code, message }` object, which is neither an `Error` nor a string. The
 * old pattern (an `instanceof Error` check falling back to `String(error)`) turns
 * that into "[object Object]". Every caller that shows or logs an error goes
 * through this instead.
 */
import { isSshErrorCategory, type SshErrorCategory } from "./ssh-error-classifier";

/** Shown when a failure carries no usable text, so an error is never blank. */
export const UNKNOWN_ERROR_MESSAGE = "The action failed, and no reason was given.";

export function errorMessageFromUnknown(
  error: unknown,
  fallback: string = UNKNOWN_ERROR_MESSAGE
): string {
  let message = "";
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  } else if (typeof error === "object" && error !== null && "message" in error) {
    const value = (error as { message: unknown }).message;
    message = typeof value === "string" ? value : "";
  } else if (typeof error === "number" || typeof error === "boolean") {
    message = String(error);
  }
  // A blank message would hide an error banner that renders only when its
  // text is non-empty, and "[object Object]" tells nobody anything.
  return message.trim() ? message : fallback;
}

/**
 * The Node backend answers a failed request with `{"error": "..."}`. Show the
 * message, not the JSON. A body that is not that shape is shown as it is, and
 * an empty body or empty message falls back to the status code.
 */
export function backendErrorMessageFromBody(body: string, status: number): string {
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { error?: unknown }).error === "string"
      ) {
        const message = (parsed as { error: string }).error;
        return message.trim() ? message : `Backend request failed: ${status}`;
      }
    } catch {
      // Not JSON: keep the raw text.
    }
    return body;
  }
  return `Backend request failed: ${status}`;
}

/**
 * The failure code a backend body carries, when it carries one.
 *
 * A failed connection answers with the category beside the message — the same
 * typed `{ code, message }` shape the native shell sends (see
 * src-tauri/src/ipc_error.rs). The classifier reads the code first, so a
 * refused sign-in stays a refused sign-in and is not retried; reading the
 * message alone would classify it as unknown, and an unknown failure is
 * retried.
 *
 * Only a category this app knows is returned: anything else is ignored, so a
 * body cannot steer the retry policy with a code of its own.
 */
/**
 * The reasons a key failure may carry.
 *
 * They are the ones apps/desktop/src/lib/backend-failure-messages.ts turns into
 * a sentence, so a reason outside this set is ignored rather than shown as an
 * unknown failure.
 */
const KEY_FAILURE_REASONS = new Set([
  "path-required",
  "key-body-required",
  "path-must-be-absolute",
  "path-outside-allowed-roots",
  "parent-directory-unavailable",
  "path-already-exists",
  "private-key-unreadable",
  "private-key-write-failed",
  "unsupported-key-type",
  "passphrase-contains-newline",
  "ssh-keygen-unavailable",
  "ssh-keygen-failed",
  "invalid-key-metadata",
  "worker-failed",
]);

/**
 * The typed key failure a backend body carries, when it carries one.
 *
 * The browser backend answers a key problem with the reason the renderer needs
 * (`path-already-exists` and the rest) beside the message, the same shape the
 * native shell sends. Without the reason every key problem reads as
 * "Internal server error."; with it the renderer says "A key already exists
 * at <path>." — and the user can tell the failures apart.
 *
 * Only a reason this app knows is returned, so a body cannot steer the
 * renderer with a reason of its own.
 */
export interface BackendKeyFailure {
  reason: string;
  path?: string;
  operation?: string;
}

export function backendKeyFailureFromBody(body: string): BackendKeyFailure | undefined {
  if (!body) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || !("reason" in parsed)) {
      return undefined;
    }
    const reason = (parsed as { reason: unknown }).reason;
    if (typeof reason !== "string" || !KEY_FAILURE_REASONS.has(reason)) {
      return undefined;
    }
    const failure: BackendKeyFailure = { reason };
    const path = (parsed as { path?: unknown }).path;
    if (typeof path === "string") {
      failure.path = path;
    }
    const operation = (parsed as { operation?: unknown }).operation;
    if (typeof operation === "string") {
      failure.operation = operation;
    }
    return failure;
  } catch {
    // Not JSON: there is no failure to read.
  }
  return undefined;
}

export function backendErrorCodeFromBody(body: string): SshErrorCategory | undefined {
  if (!body) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "code" in parsed) {
      const code = (parsed as { code: unknown }).code;
      if (isSshErrorCategory(code)) {
        return code;
      }
    }
  } catch {
    // Not JSON: there is no code.
  }
  return undefined;
}
