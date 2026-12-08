type ReadHeaderResult =
  | { present: false }
  | { present: true; valid: true; value: string }
  | { present: true; valid: false };

function readHeaderValue(value: unknown): ReadHeaderResult {
  if (value === undefined || value === null) {
    return { present: false };
  }

  if (typeof value !== "string" || value.includes(",")) {
    return { present: true, valid: false };
  }

  return { present: true, valid: true, value: value.trim() };
}

export function readUnambiguousHeader(
  request: any,
  headerName: string
): ReadHeaderResult {
  const normalizedName = headerName.toLowerCase();
  const rawHeaders = request?.rawHeaders;
  const representations: ReadHeaderResult[] = [];

  if (rawHeaders !== undefined && rawHeaders !== null) {
    if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) {
      return { present: true, valid: false };
    }

    const values: unknown[] = [];
    for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
      if (
        typeof rawHeaders[index] !== "string" ||
        typeof rawHeaders[index + 1] !== "string"
      ) {
        return { present: true, valid: false };
      }

      if (
        rawHeaders[index].toLowerCase() === normalizedName
      ) {
        values.push(rawHeaders[index + 1]);
      }
    }

    if (values.length > 1) {
      return { present: true, valid: false };
    }

    if (values.length === 1) {
      representations.push(readHeaderValue(values[0]));
    }
  }

  const headers = request?.headers;
  if (typeof headers?.get === "function") {
    representations.push(readHeaderValue(headers.get(normalizedName)));
  }

  if (headers && typeof headers === "object") {
    const matchingKeys = Object.keys(headers).filter(
      key => key.toLowerCase() === normalizedName
    );

    if (matchingKeys.length > 1) {
      return { present: true, valid: false };
    }

    if (matchingKeys.length === 1) {
      representations.push(
        readHeaderValue(headers[matchingKeys[0]])
      );
    }
  }

  if (typeof request?.get === "function") {
    representations.push(readHeaderValue(request.get(normalizedName)));
  }

  if (
    representations.some(
      representation =>
        representation.present && !representation.valid
    )
  ) {
    return { present: true, valid: false };
  }

  const values = representations.flatMap(representation =>
    representation.present && representation.valid
      ? [representation.value]
      : []
  );
  if (values.some(value => value !== values[0])) {
    return { present: true, valid: false };
  }

  return values.length === 0
    ? { present: false }
    : { present: true, valid: true, value: values[0] };
}

export function parseBearerToken(request: any): string | null {
  const header = readUnambiguousHeader(request, "authorization");

  if (!header.present || !header.valid) {
    return null;
  }

  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
    header.value.trim()
  );

  return match?.[1] ?? null;
}

