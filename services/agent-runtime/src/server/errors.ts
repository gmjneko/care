export class RuntimeAppError extends Error {
    public readonly statusCode: number
    public readonly code: string

    constructor(statusCode: number, code: string, message: string) {
        super(message)
        this.name = new.target.name
        this.statusCode = statusCode
        this.code = code
    }
}

export class InvalidInputError extends RuntimeAppError {
    constructor(message: string, code = 'invalid_input') {
        super(400, code, message)
    }
}

export class UnauthorizedError extends RuntimeAppError {
    constructor(message = 'Unauthorized') {
        super(401, 'unauthorized', message)
    }
}

export class NotFoundError extends RuntimeAppError {
    constructor(message: string, code = 'not_found') {
        super(404, code, message)
    }
}

export class StateConflictError extends RuntimeAppError {
    constructor(message: string, code = 'state_conflict') {
        super(409, code, message)
    }
}
