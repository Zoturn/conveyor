# Trust boundaries and input

- Every value from outside the process (HTTP request, socket or network message, webhook, queue message, file, another service's response) is untrusted until the receiving side checks it. Client-side checks are only for UX.
- Check the format with a strict schema or an exact pattern / allow-list. Don't rely on lenient parsers that accept extra forms (numeric strings for enums, comma lists, partial matches).
- Check the scope: an id the caller sends must belong to the caller (own account, tenant, room, session). Server-side state, not the message, decides what the caller owns; record it at login or join so later handlers can check it.
- Reject unknown or invalid input with a logged reason, or fall back to a documented default. Never let it drop silently into another code path.
- A field that doesn't apply to a message variant is documented as such or set to an explicit "none" value, never left at a default that is also a valid value.
- Put the accept/reject decision in a pure function, with tests for valid input, another caller's scope, malformed input and empty input.
