/** The longest sender name the host's inbox accepts (`fromName`). */
const MAX_NAME = 80;

/**
 * A provider's name for a person, made safe to show to the human who approves a new sender: whitespace collapsed,
 * control and text-direction override characters removed, at most 80 characters without splitting a surrogate pair.
 * Undefined when nothing visible is left.
 */
export function cleanName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let name = value
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  if (name.length > MAX_NAME) {
    const last = name.charCodeAt(MAX_NAME - 1);
    const splitsPair = last >= 0xd800 && last <= 0xdbff;
    name = name.slice(0, splitsPair ? MAX_NAME - 1 : MAX_NAME).trimEnd();
  }
  return /[^\p{Cf}\p{M}\s]/u.test(name) ? name : undefined;
}

/** A Unipile user's display name, else their handle. */
export function userName(user: { display_name?: string; public_identifier?: string } | null | undefined): string | undefined {
  return cleanName(user?.display_name) ?? cleanName(user?.public_identifier);
}
