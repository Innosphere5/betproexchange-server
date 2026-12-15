'use strict';

/**
 * Safely normalizes MongoDB URIs whose username/password contain unescaped
 * reserved characters such as `@`, `:`, `/`, `?`, `#`, `[`, `]`, or whitespace,
 * which otherwise fail with "Invalid connection string".
 */
function sanitizeMongoUri(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') return rawUri;
  let trimmed = rawUri.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  while (/^MONGO_URI\s*=\s*/i.test(trimmed)) {
    trimmed = trimmed.replace(/^MONGO_URI\s*=\s*/i, '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  const match = trimmed.match(/^(mongodb(?:\+srv)?:\/\/)(.+)$/i);
  if (!match) return trimmed;

  const [, scheme, rest] = match;
  const authHostMatch = rest.match(
    /^(.+)@([A-Za-z0-9.-]+(?::\d+)?(?:,[A-Za-z0-9.-]+(?::\d+)?)*)((?:[/?].*)?)$/
  );
  if (!authHostMatch) return trimmed;

  const [, userInfo, hosts, tail] = authHostMatch;
  const firstColon = userInfo.indexOf(':');
  if (firstColon === -1) return trimmed;

  const user = userInfo.slice(0, firstColon);
  const pass = userInfo.slice(firstColon + 1);

  const encodeSegment = (segment) =>
    segment.replace(/%(?![0-9A-Fa-f]{2})|[:/@?#\[\]\s]/g, (ch) =>
      ch === '%' ? '%25' : encodeURIComponent(ch)
    );

  return `${scheme}${encodeSegment(user)}:${encodeSegment(pass)}@${hosts}${tail}`;
}

module.exports = { sanitizeMongoUri };
