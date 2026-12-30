/**
 * Last-resort handler for errors that escape the MCP request path outside the
 * per-tool try/catch (database initialization on a cold isolate, token lookups,
 * transport setup). Rethrowing surfaces to clients as a raw Cloudflare
 * "Error 1101" HTML page, so return a parseable 500 instead and keep the
 * details in the logs for `wrangler tail`.
 */
export function mcpUnexpectedErrorResponse(error: unknown): Response {
  console.error('[inkstone] MCP request failed:', error)
  return Response.json(
    {
      error: {
        code: 'internal',
        message: error instanceof Error ? error.message : 'Inkstone could not complete the request',
      },
    },
    { status: 500, headers: { 'Cache-Control': 'no-store' } },
  )
}
