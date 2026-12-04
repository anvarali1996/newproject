// IDs we create with randomUUID(). Checking the real shape (not just 36 hex
// characters or dashes) keeps junk like "----...----" from reaching a ::uuid
// cast, where Postgres would turn a bad request into a 500.
// No Node-only imports: the page imports this too.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID.test(value);
}
