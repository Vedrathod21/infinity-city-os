"""Typed errors. Each carries an HTTP status so the API layer stays thin."""


class ICOSError(Exception):
    status = 400
    code = "error"

    def __init__(self, message: str = "", code: str | None = None):
        super().__init__(message or self.code)
        if code:
            self.code = code
        self.message = message or self.code


class ValidationError(ICOSError):
    status = 422
    code = "validation_error"


class AuthError(ICOSError):
    status = 401
    code = "unauthorized"


class Forbidden(ICOSError):
    status = 403
    code = "forbidden"


class NotFound(ICOSError):
    status = 404
    code = "not_found"


class Conflict(ICOSError):
    status = 409
    code = "conflict"


class RateLimited(ICOSError):
    status = 429
    code = "rate_limited"
