// #765: strict parser for `terminal-workspace://v1/...` app-control URLs.
//
// The URL is untrusted input. Nothing is shown or done until this parser has
// accepted the exact grammar from docs/design/app-control.md:
//
//   terminal-workspace://v1/open?target=<id>
//   terminal-workspace://v1/focus?tab=<id>
//   terminal-workspace://v1/notice?tab=<id>&text=<short reason>
//
// A malformed or unexpected URL rejects the whole request; there is no
// best-effort reading and no interpretation of a value as a command, path or
// shell word. Callers only ever receive typed values with a known verb.

export type AppControlRequest =
  | { kind: "open"; target: string }
  | { kind: "focus"; tab: string }
  | { kind: "notice"; tab: string; text: string };

export type AppControlParseErrorReason =
  | "invalid-url"
  | "url-too-long"
  | "unsupported-scheme"
  | "unsupported-version"
  | "unknown-verb"
  | "invalid-parameters"
  | "unknown-parameter"
  | "duplicate-parameter"
  | "missing-parameter"
  | "empty-value"
  | "value-too-long"
  | "invalid-id"
  | "invalid-text";

export type AppControlParseResult =
  | { ok: true; request: AppControlRequest }
  | { ok: false; reason: AppControlParseErrorReason };

export const APP_CONTROL_SCHEME = "terminal-workspace";
export const APP_CONTROL_VERSION = "v1";
export const APP_CONTROL_MAX_URL_LENGTH = 2048;
export const APP_CONTROL_MAX_ID_LENGTH = 128;
export const APP_CONTROL_MAX_NOTICE_LENGTH = 200;

const SCHEME_PREFIX = `${APP_CONTROL_SCHEME}://`;
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const PARAMETER_NAME_PATTERN = /^[a-z]+$/;
// C0/C1 controls, Unicode format characters (bidi overrides, zero-width
// joiners, BOM, ...), and line/paragraph separators are all refused in the
// notice text. Printable non-ASCII is allowed and escaped for display.
const FORBIDDEN_TEXT_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const VERB_PARAMETERS: Record<AppControlRequest["kind"], readonly string[]> = {
  open: ["target"],
  focus: ["tab"],
  notice: ["tab", "text"],
};

function reject(reason: AppControlParseErrorReason): AppControlParseResult {
  return { ok: false, reason };
}

function decodeQueryComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function validateId(value: string): AppControlParseErrorReason | null {
  if (value.length === 0) {
    return "empty-value";
  }
  if (value.length > APP_CONTROL_MAX_ID_LENGTH) {
    return "value-too-long";
  }
  if (!ID_PATTERN.test(value)) {
    return "invalid-id";
  }
  return null;
}

function validateNoticeText(value: string): { ok: true; text: string } | { ok: false; reason: AppControlParseErrorReason } {
  const normalized = value.normalize("NFC");
  if (normalized.length === 0 || normalized.trim().length === 0) {
    return { ok: false, reason: "empty-value" };
  }
  if (Array.from(normalized).length > APP_CONTROL_MAX_NOTICE_LENGTH) {
    return { ok: false, reason: "value-too-long" };
  }
  if (FORBIDDEN_TEXT_PATTERN.test(normalized)) {
    return { ok: false, reason: "invalid-text" };
  }
  return { ok: true, text: normalized };
}

export function parseAppControlUrl(raw: string): AppControlParseResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return reject("invalid-url");
  }
  if (raw.length > APP_CONTROL_MAX_URL_LENGTH) {
    return reject("url-too-long");
  }
  // Raw controls (including newlines) and line/paragraph separators are
  // never part of a legitimate URL; they can only split or reorder what the
  // person sees.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) {
    return reject("invalid-url");
  }
  if (raw.includes("#")) {
    return reject("invalid-url");
  }

  if (!raw.startsWith(SCHEME_PREFIX)) {
    if (raw.includes("://")) {
      return reject("unsupported-scheme");
    }
    return reject("invalid-url");
  }

  const afterScheme = raw.slice(SCHEME_PREFIX.length);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart < 0) {
    return reject("invalid-url");
  }

  const version = afterScheme.slice(0, pathStart);
  if (version.length === 0) {
    return reject("invalid-url");
  }
  if (version !== APP_CONTROL_VERSION) {
    return reject("unsupported-version");
  }

  const afterVersion = afterScheme.slice(pathStart + 1);
  const queryStart = afterVersion.indexOf("?");
  const verb = queryStart < 0 ? afterVersion : afterVersion.slice(0, queryStart);
  if (!Object.prototype.hasOwnProperty.call(VERB_PARAMETERS, verb)) {
    return reject("unknown-verb");
  }
  const kind = verb as AppControlRequest["kind"];
  const allowedParameters = VERB_PARAMETERS[kind];
  const query = queryStart < 0 ? "" : afterVersion.slice(queryStart + 1);
  if (queryStart >= 0 && query.length === 0) {
    return reject("missing-parameter");
  }

  const parameters = new Map<string, string>();
  if (query.length > 0) {
    for (const pair of query.split("&")) {
      if (pair.length === 0) {
        return reject("invalid-parameters");
      }
      const separator = pair.indexOf("=");
      if (separator <= 0) {
        return reject("invalid-parameters");
      }
      const rawName = pair.slice(0, separator);
      if (!PARAMETER_NAME_PATTERN.test(rawName)) {
        return reject("invalid-parameters");
      }
      const decodedName = decodeQueryComponent(rawName);
      if (decodedName === null) {
        return reject("invalid-parameters");
      }
      if (!allowedParameters.includes(decodedName)) {
        return reject("unknown-parameter");
      }
      if (parameters.has(decodedName)) {
        return reject("duplicate-parameter");
      }
      const decodedValue = decodeQueryComponent(pair.slice(separator + 1));
      if (decodedValue === null) {
        return reject("invalid-parameters");
      }
      parameters.set(decodedName, decodedValue);
    }
  }

  for (const required of allowedParameters) {
    if (!parameters.has(required)) {
      return reject("missing-parameter");
    }
  }

  if (kind === "open") {
    const target = parameters.get("target") ?? "";
    const failure = validateId(target);
    if (failure) {
      return reject(failure);
    }
    return { ok: true, request: { kind: "open", target } };
  }

  const tab = parameters.get("tab") ?? "";
  const tabFailure = validateId(tab);
  if (tabFailure) {
    return reject(tabFailure);
  }

  if (kind === "focus") {
    return { ok: true, request: { kind: "focus", tab } };
  }

  const textResult = validateNoticeText(parameters.get("text") ?? "");
  if (!textResult.ok) {
    return reject(textResult.reason);
  }
  return { ok: true, request: { kind: "notice", tab, text: textResult.text } };
}
