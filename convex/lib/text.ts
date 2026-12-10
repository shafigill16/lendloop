// Text that comes in from n8n (why an email failed, which workflow and node a run failed in) as the
// app keeps it. It is text from outside, so it is cleaned before it is stored: an address that is in
// it is hidden, it is cut to a length the app keeps, and it is made fit to be a Convex string.

// How much of a text is kept, in characters.
const MAX_TEXT = 500;

// How much of a text is searched for addresses. The pattern below takes time that grows with the
// square of the length of a run with no space in it, so only the start of a long text is searched.
// It is well past what is kept, so nothing that is kept is left out of the search.
const SCAN_LIMIT = 2000;

// Something that reads like an address: some characters, an @, and some more. The n8n workflows hide
// addresses with this same pattern before they send text to the app, and a test holds the two to
// the same text (it reads this line, and the Code nodes in the workflow files). Keep it on one line.
const EMAIL_LIKE = /[^\s<>()[\]\\,;:"'`]+@[^\s<>()[\]\\,;:"'`]+/g;

// Half of a character that is written as two code units, with no other half beside it. A cut can
// leave one at the end of a text, and Convex refuses a string with one in it, which would turn a
// good report into an error that n8n retries and gives up on. The first alternative is a whole
// pair, which is left as it is.
const LONE_SURROGATE = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g;

// The text with an address in it hidden as [email], trimmed, cut to 500 characters, and with any
// half of a character replaced by U+FFFD. The order matters. The search is cut short first so that
// it stays quick. Addresses are hidden before the cut, so that no piece of one that straddles the
// cut is left behind. The halves are dealt with last, since both cuts can make them.
export function cleanText(value: string): string {
  const hidden = value.slice(0, SCAN_LIMIT).replace(EMAIL_LIKE, "[email]");
  return hidden
    .trim()
    .slice(0, MAX_TEXT)
    .replace(LONE_SURROGATE, (unit) => (unit.length === 2 ? unit : "�"));
}
