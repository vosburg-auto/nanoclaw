# Credentials & External Services

Your HTTP requests go through the OneCLI proxy, which injects real credentials automatically. Just call any API directly (Gmail, GitHub, Slack, etc.) — the proxy adds auth before it reaches the service.

Use any method: curl, Python, a CLI tool, whatever fits. If a tool checks for credentials locally, pass any placeholder value — the proxy replaces it with real credentials at request time.

If a call fails, look at the `error` code in the response. Only for `no_service`, `app_not_connected` or `service_needs_reconnect`, show the user the link in `url` or `connect_url` as a bare URL on its own line (no angle brackets, no markdown link syntax) so they can click to connect — you MUST show it. For any other gateway error, or a `401`/`403` from the service itself, run `/onecli-gateway` first: some mean a person has to allow the service for you, and a link in a service's own error is not a OneCLI link. Never ask the user for API keys or tokens.
