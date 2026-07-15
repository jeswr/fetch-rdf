/**
 * Typed error class for everything `@jeswr/fetch-rdf` throws.
 *
 * Carries optional context — HTTP status, final URL, and the response
 * `Content-Type` we attempted to parse — so callers can distinguish
 * "transport failed" from "server returned 404" from "we can't parse this
 * media type" without string-matching the message.
 *
 * @packageDocumentation
 */
/**
 * Single error type for fetch + parse failures.
 *
 * The deliberate decision is one error class with discriminator fields,
 * rather than a hierarchy. Solid clients almost always branch on
 * `status` or "did parsing fail", and a flat shape keeps the public
 * surface small. If callers need finer granularity later we can add
 * subclasses without breaking the existing import.
 */
export class RdfFetchError extends Error {
    /** The original cause, if any (e.g. a network error or parser exception). */
    cause;
    /** HTTP status code from a non-2xx response, if applicable. */
    status;
    /** The final request URL (after redirects), if known. */
    url;
    /** Raw `Content-Type` header from the response, if known. */
    contentType;
    constructor(message, options = {}) {
        super(message);
        this.name = 'RdfFetchError';
        if (options.cause !== undefined)
            this.cause = options.cause;
        if (options.status !== undefined)
            this.status = options.status;
        if (options.url !== undefined)
            this.url = options.url;
        if (options.contentType !== undefined)
            this.contentType = options.contentType;
    }
}
//# sourceMappingURL=errors.js.map