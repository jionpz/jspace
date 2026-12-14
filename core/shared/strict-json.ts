// JSON.parse accepts repeated keys (last wins), e.g. a second "items": []
// silently erasing decisions. Scan *valid* JSON only, decoding escaped keys.
function hasRepeatedKey(json: string): boolean {
  const objects: Set<string>[] = [];
  for (const [token, quoted, colon] of json.matchAll(/("(?:\\.|[^"\\])*")\s*(:?)|[{}]/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (colon) {
      const keys = objects[objects.length - 1];
      const key = JSON.parse(quoted);
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** Parse JSON without silently replacing earlier members in an object. */
export function parseJsonWithoutDuplicateKeys(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (hasRepeatedKey(text)) throw new SyntaxError("duplicate JSON object key");
  return parsed;
}
