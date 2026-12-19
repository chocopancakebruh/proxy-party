// agy 1.6.1 cuts a single user request at 192,000 UTF-8 bytes. The CLI adds
// this opening tag before our text. Its trailing metadata follows the text.
const REQUEST_LIMIT = 192000;
const OPENING_BYTES = Buffer.byteLength('<USER_REQUEST>\n');
const SINGLE_PREFIX = 'Continue this conversation with exactly the next assistant reply.\n\n';
// Only after splitting, leave space for part labels and CLI metadata too.
const PART_BYTES = 190000;

function encodeMessage(message) {
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded) <= PART_BYTES) return [encoded];

  // One message can exceed an entire turn. Keep each fragment valid JSON
  // and count escaped characters without splitting a Unicode code point.
  const { role, content } = message;
  const capacity = PART_BYTES - Buffer.byteLength(JSON.stringify({ role, content: '', continuation: true }));
  const parts = [];
  let start = 0, offset = 0, used = 0;
  const emit = () => {
    parts.push(JSON.stringify({ role, content: content.slice(start, offset), ...(start ? { continuation: true } : {}) }));
    start = offset;
    used = 0;
  };
  for (const char of content) {
    const bytes = char >= ' ' && char <= '~' && char !== '"' && char !== '\\'
      ? 1 : Buffer.byteLength(JSON.stringify(char)) - 2;
    if (used + bytes > capacity) emit();
    used += bytes;
    offset += char.length;
  }
  emit();
  return parts;
}

function buildAntigravityPrompts(messages) {
  const single = SINGLE_PREFIX + JSON.stringify({ messages });
  if (OPENING_BYTES + Buffer.byteLength(single) <= REQUEST_LIMIT) return [single];

  // Pack backwards to keep the newest dialogue together in the final turn.
  // Send all groups in chronological order, preserving the original roles.
  const groups = [];
  let group = [], size = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const encoded of encodeMessage(messages[i]).reverse()) {
      const bytes = Buffer.byteLength(encoded);
      if (size + 1 + bytes > PART_BYTES && group.length) {
        groups.push(group.reverse().join(','));
        group = [];
        size = 0;
      }
      size += bytes + (group.length ? 1 : 0);
      group.push(encoded);
    }
  }
  groups.push(group.reverse().join(','));
  return groups.reverse().map((entries, index) => {
    const part = index + 1;
    const instruction = part < groups.length
      ? 'Retain this history as context. Do not continue the conversation yet. Reply only with READY.'
      : 'This is the final part. Combine all parts in order, ignore the READY acknowledgments, and respond only to the end of the complete conversation with the next assistant reply.';
    return `Transcript part ${part} of ${groups.length}. ${instruction}\n\n{"messages":[${entries}]}`;
  });
}

module.exports = { buildAntigravityPrompts };
