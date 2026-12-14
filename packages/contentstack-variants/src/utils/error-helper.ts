/**
 * Formats the errors into a single string.
 * Nested objects and arrays are flattened, so a message never reads "[object Object]".
 * @param errors - The errors to be formatted.
 * @returns The formatted errors as a string.
 */
export function formatErrors(errors: any): string {
  const errorMessages: string[] = [];

  for (const errorKey in errors) {
    const errorValue = errors[errorKey];
    if (Array.isArray(errorValue)) {
      errorMessages.push(...errorValue.map((error: any) => formatError(errorKey, error)));
    } else {
      errorMessages.push(formatError(errorKey, errorValue));
    }
  }

  return errorMessages.join(' ');
}

function flatten(value: any): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(flatten).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, inner]) => {
        const text = flatten(inner);
        return typeof inner === 'object' && inner !== null ? `${key}: ${text}` : text;
      })
      .filter(Boolean)
      .join('; ');
  }
  return String(value);
}

function formatError(errorKey: string, error: any): string {
  return `${errorKey}: ${flatten(error)}`;
}

/**
 * Error thrown for a failed Personalize API call. It keeps the HTTP status and the API error code,
 * and its message is always readable text.
 * `includes()` and `toString()` keep older callers working that treated the thrown value as a string.
 */
export class PersonalizeAPIError extends Error {
  public readonly status: number;
  public readonly errorCode?: string;
  public readonly data?: any;

  constructor(message: string, status: number, errorCode?: string, data?: any) {
    super(message);
    this.name = 'PersonalizeAPIError';
    this.status = status;
    this.errorCode = errorCode;
    this.data = data;
  }

  includes(text: string): boolean {
    return this.message.includes(text) || (this.errorCode ?? '').includes(text);
  }

  toString(): string {
    return this.message;
  }
}

export function toPersonalizeAPIError(status: number, data: any): PersonalizeAPIError {
  let message: string;
  if (data?.errors) {
    message = formatErrors(data.errors);
  } else if (typeof data === 'string') {
    message = data;
  } else {
    const raw = data?.error ?? data?.error_message ?? data?.message;
    message = typeof raw === 'string' ? raw : flatten(raw ?? data);
  }
  const errorCode = data?.errorCode ?? data?.error_code ?? data?.code;
  if (!message) message = `Request failed with status ${status}`;
  // Keep the API error code in the message: callers (and support) match on it.
  if (errorCode && !message.includes(String(errorCode))) message = `${message} (${errorCode})`;
  return new PersonalizeAPIError(message, status, errorCode ? String(errorCode) : undefined, data);
}
