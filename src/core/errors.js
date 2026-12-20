/** An error caused by bad client input; the HTTP layer answers it with 400. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
    this.statusCode = 400;
  }
}
