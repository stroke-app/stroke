/** An error the person may read, with the HTTP status it goes out as. Throw one from a plugin to refuse a call. */
export class StudioError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'StudioError'
    this.status = status
  }
}

/** An error of the app's own code, from `auth` or a plugin. It goes to the framework: what it says is not for the person at the page. */
export class AppError extends Error {
  constructor(error: unknown) {
    super('An error in the app', { cause: error })
  }
}
