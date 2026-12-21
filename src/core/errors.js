/** An error caused by bad client input; the HTTP layer answers it with 400. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
    this.statusCode = 400;
  }
}

/** Something only admins (ADMIN_ROLE) may do; the HTTP layer answers it with 403. */
export class AdminOnlyError extends UserError {
  constructor(message = 'Only FleetSound admins can do that.') {
    super(message);
    this.statusCode = 403;
  }
}
