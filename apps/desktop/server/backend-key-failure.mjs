// The typed failures the browser backend's key routes answer with.
//
// The native shell answers a key problem with a typed refusal the renderer
// turns into a sentence (apps/desktop/src/lib/backend-failure-messages.ts).
// The browser backend threw plain Errors, and respondError rebuilds every
// message it does not recognise as "Internal server error." — so in browser
// mode the Keys page showed the same sentence for "the key already exists",
// "the path is wrong" and "ssh-keygen failed", and the user could not tell
// what to change.
//
// The reasons are the ones the native shell uses, so both modes answer the
// same failure the same way and the renderer needs no second sentence table.

/**
 * The reasons a key operation can be refused with.
 *
 * They are the reasons apps/desktop/src/lib/backend-failure-messages.ts
 * already knows how to turn into a sentence; a reason outside this set would
 * reach the renderer as an unknown failure.
 */
export const KEY_OPERATION_FAILURE_REASONS = Object.freeze([
  "path-required",
  "key-body-required",
  "path-already-exists",
  "parent-directory-unavailable",
  "private-key-unreadable",
  "private-key-write-failed",
  "ssh-keygen-failed",
  "invalid-key-metadata",
  "unsupported-key-type",
  "worker-failed",
]);

/**
 * The HTTP status each reason answers with.
 *
 * A refused request is 400, a path that is already taken is 409, a path that
 * is not there is 404, and a failure of the operation itself is 500. The
 * status comes from the reason rather than from the error, so the client
 * cannot be steered by an error's own fields.
 */
const STATUS_BY_REASON = Object.freeze({
  "path-required": 400,
  "key-body-required": 400,
  "path-already-exists": 409,
  "parent-directory-unavailable": 500,
  "private-key-unreadable": 404,
  "private-key-write-failed": 500,
  "ssh-keygen-failed": 500,
  "invalid-key-metadata": 500,
  "unsupported-key-type": 400,
  "worker-failed": 500,
});

/**
 * The sentence a reason is reported with.
 *
 * The text is fixed; only the path the caller asked about is added, and the
 * caller already knows that path. Nothing else about the machine is
 * disclosed: no library wording, no stack, no other file names.
 */
export function keyFailureMessage(reason, path, operation) {
  // The path is named when the caller gave one. A request without a path has
  // no path to name, and a sentence that says "at undefined" is worse than
  // one that leaves it out.
  switch (reason) {
    case "path-required":
      return "A private key path is required.";
    case "key-body-required":
      return "A key body is required.";
    case "unsupported-key-type":
      return "Choose an ED25519, ECDSA, or RSA key type.";
    case "path-already-exists":
      return path ? `A key already exists at ${path}.` : "A key already exists.";
    case "parent-directory-unavailable":
      return path
        ? `Could not create the parent directory for ${path}.`
        : "Could not create the parent directory.";
    case "private-key-unreadable":
      return path
        ? `Could not read the private key at ${path}.`
        : "Could not read the private key.";
    case "private-key-write-failed":
      return path
        ? `Could not write the private key at ${path}.`
        : "Could not write the private key.";
    case "ssh-keygen-failed":
      if (!path) {
        return "ssh-keygen could not complete the private-key operation.";
      }
      return operation === "generate"
        ? `ssh-keygen could not generate a private key at ${path}.`
        : `ssh-keygen could not inspect the private key at ${path}.`;
    case "invalid-key-metadata":
      return path
        ? `ssh-keygen returned invalid metadata for ${path}.`
        : "ssh-keygen returned invalid metadata.";
    default:
      return path
        ? `The private-key operation failed for ${path}.`
        : "The private-key operation failed.";
  }
}

/**
 * A key operation the backend refused, with the reason the renderer needs.
 *
 * It is typed because the refusal is relayed: the message is fixed text the
 * backend chose, so it says what the user has to change instead of
 * "Internal server error.".
 */
export class KeyOperationFailure extends Error {
  constructor(reason, { path, operation, message } = {}) {
    super(message ?? keyFailureMessage(reason, path, operation));
    this.name = "KeyOperationFailure";
    this.reason = KEY_OPERATION_FAILURE_REASONS.includes(reason) ? reason : "worker-failed";
    if (typeof path === "string") {
      this.path = path;
    }
    if (typeof operation === "string") {
      this.operation = operation;
    }
    this.statusCode = STATUS_BY_REASON[this.reason] ?? 500;
  }
}

/**
 * The failure as it goes on the wire.
 *
 * Only the reason, the path the caller named and the operation are put on
 * the wire — the same shape the native shell sends, so the renderer can turn
 * it into a sentence instead of parsing text.
 */
export function projectKeyOperationFailure(error) {
  const projected = { reason: error.reason };
  if (typeof error.path === "string") {
    projected.path = error.path;
  }
  if (typeof error.operation === "string") {
    projected.operation = error.operation;
  }
  return projected;
}

/**
 * The failure a raw error becomes.
 *
 * A failure the backend already typed is kept. An error from the
 * filesystem is read from its own code — the code is Node's, so the wording
 * never has to be read — and anything else becomes "worker-failed", which
 * says the operation failed without repeating the library's text.
 */
export function classifyKeyFailure(error, { operation, path } = {}) {
  if (error instanceof KeyOperationFailure) {
    return error;
  }

  // The code is Node's own, so the wording never has to be read. An error
  // that wraps another one (writeNewPrivateFile keeps the original as its
  // cause) is read through that cause.
  const code = error?.code ?? error?.cause?.code;
  if (code === "EEXIST") {
    return new KeyOperationFailure("path-already-exists", { path, operation });
  }
  if (code === "ENOENT") {
    return new KeyOperationFailure("private-key-unreadable", { path, operation });
  }
  if (code === "EACCES" || code === "EPERM") {
    return new KeyOperationFailure(
      operation === "inspect" ? "private-key-unreadable" : "private-key-write-failed",
      { path, operation }
    );
  }
  return new KeyOperationFailure("worker-failed", { path, operation });
}
