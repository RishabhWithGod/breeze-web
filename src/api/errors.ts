// Errors from the data layer. `field` names the form input the message belongs to.
export class ApiError extends Error {
  constructor(message: string, public field?: string, public status?: number) { super(message); }
}
