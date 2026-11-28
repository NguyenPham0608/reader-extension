/** An error the page is told about: an HTTP status, a code it knows, and words for the reader. */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}
