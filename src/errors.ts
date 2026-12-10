export class ICOSError extends Error {
  status: number;
  code: string;

  constructor(message = "", code?: string, status = 400) {
    super(message || code || "error");
    this.code = code ?? "error";
    this.status = status;
  }
}

export class ValidationError extends ICOSError {
  constructor(message = "", code = "validation_error") {
    super(message, code, 422);
  }
}

export class AuthError extends ICOSError {
  constructor(message = "", code = "unauthorized") {
    super(message, code, 401);
  }
}

export class Forbidden extends ICOSError {
  constructor(message = "", code = "forbidden") {
    super(message, code, 403);
  }
}

export class NotFound extends ICOSError {
  constructor(message = "", code = "not_found") {
    super(message, code, 404);
  }
}

export class Conflict extends ICOSError {
  constructor(message = "", code = "conflict") {
    super(message, code, 409);
  }
}

export class RateLimited extends ICOSError {
  constructor(message = "", code = "rate_limited") {
    super(message, code, 429);
  }
}
